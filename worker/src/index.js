// Article Tutor — 무저장(Zero-DB) 초대제 Gemini API 프록시 (Cloudflare Workers)
// - 논문 본문·이미지·질문·응답은 저장하거나 로그에 남기지 않습니다.
// - Google ID 토큰(JWT)을 Google 공개키(JWKS)로 암호학적으로 검증합니다.
// - PAID_ONLY_EMAILS: 항상 GEMINI_PAID_KEY만 사용 (미발표 원고용, 무료 티어 학습 경로 차단)
// - ALLOWED_EMAILS: GEMINI_FREE_KEY 우선 시도 → 429 한도 초과 시에만 GEMINI_PAID_KEY로 자동 전환

const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const MAX_BODY_BYTES = 12 * 1024 * 1024; // 12 MB
const DEFAULT_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.6-flash',
  'gemini-4-hydrogen',
  'gemini-helium',
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash',
];

// Isolate 메모리 내 캐시 (DB 없음)
let jwksCache = { keys: new Map(), expiresAt: 0 };
const rpmWindow = new Map(); // email -> number[] (timestamps in ms)

const csvSet = v => new Set(String(v || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
const originSet = v => new Set(String(v || '').split(',').map(s => s.trim().replace(/\/+$/, '')).filter(Boolean));

function corsHeaders(origin) {
  const h = {
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Vary': 'Origin',
  };
  if (origin) {
    h['Access-Control-Allow-Origin'] = origin;
    h['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
    h['Access-Control-Allow-Headers'] = 'Authorization, Content-Type';
    h['Access-Control-Max-Age'] = '86400';
  }
  return h;
}

function jsonResp(status, body, origin) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders(origin) },
  });
}

function b64urlToBytes(str) {
  const pad = '='.repeat((4 - (str.length % 4)) % 4);
  const b64 = (str + pad).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64urlToJson(str) {
  return JSON.parse(new TextDecoder().decode(b64urlToBytes(str)));
}

async function getGoogleKey(kid, fetchImpl = fetch) {
  const now = Date.now();
  if (jwksCache.expiresAt > now && jwksCache.keys.has(kid)) {
    return jwksCache.keys.get(kid);
  }
  const r = await fetchImpl(GOOGLE_JWKS_URL);
  if (!r.ok) throw new Error('Google 인증 키를 불러오지 못했습니다.');
  const { keys = [] } = await r.json();
  const map = new Map();
  for (const jwk of keys) {
    if (jwk.kty === 'RSA' && jwk.kid) {
      const key = await crypto.subtle.importKey(
        'jwk',
        jwk,
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['verify'],
      );
      map.set(jwk.kid, key);
    }
  }
  const cc = r.headers.get('cache-control') || '';
  const maxAge = Number(/max-age=(\d+)/i.exec(cc)?.[1] || 3600);
  jwksCache = { keys: map, expiresAt: now + Math.max(60, Math.min(maxAge, 86400)) * 1000 };
  return map.get(kid) || null;
}

export function _resetCachesForTests() {
  jwksCache = { keys: new Map(), expiresAt: 0 };
  rpmWindow.clear();
}

export async function verifyGoogleIdToken(token, clientId, fetchImpl = fetch) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  let header, payload;
  try {
    header = b64urlToJson(parts[0]);
    payload = b64urlToJson(parts[1]);
  } catch {
    return null;
  }

  if (header.alg !== 'RS256' || !header.kid) return null;
  if (payload.iss !== 'https://accounts.google.com' && payload.iss !== 'accounts.google.com') return null;
  if (!clientId || payload.aud !== clientId) return null;

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec - 30) return null;
  if (typeof payload.nbf === 'number' && payload.nbf > nowSec + 30) return null;
  if (payload.email_verified !== true || typeof payload.email !== 'string') return null;

  const pubKey = await getGoogleKey(header.kid, fetchImpl);
  if (!pubKey) return null;

  const signedData = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  const sig = b64urlToBytes(parts[2]);
  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', pubKey, sig, signedData);
  if (!valid) return null;

  return {
    email: payload.email.trim().toLowerCase(),
    name: typeof payload.name === 'string' ? payload.name : '',
    exp: payload.exp,
  };
}

function checkRateLimit(email, maxRpm) {
  const limit = Number(maxRpm) || 40;
  if (limit <= 0) return true;
  const now = Date.now();
  const cutoff = now - 60_000;
  const times = (rpmWindow.get(email) || []).filter(t => t > cutoff);
  if (times.length >= limit) {
    rpmWindow.set(email, times);
    return false;
  }
  times.push(now);
  rpmWindow.set(email, times);
  return true;
}

function resolveTier(email, env) {
  const paidOnly = csvSet(env.PAID_ONLY_EMAILS);
  if (paidOnly.has(email)) return 'paid';
  const allowed = csvSet(env.ALLOWED_EMAILS);
  if (allowed.has(email)) return 'free-fallback';
  return null;
}

async function forwardGemini(model, bodyBytes, apiKey, fetchImpl = fetch) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
  return fetchImpl(url, {
    method: 'POST',
    headers: {
      'x-goog-api-key': apiKey,
      'Content-Type': 'application/json',
    },
    body: bodyBytes,
  });
}

export async function handleRequest(request, env, fetchImpl = fetch) {
  const allowedOrigins = originSet(env.ALLOWED_ORIGINS || 'https://article.euihak.com');
  const reqOrigin = (request.headers.get('Origin') || '').replace(/\/+$/, '');
  const originOk = Boolean(reqOrigin && allowedOrigins.has(reqOrigin));

  if (request.method === 'OPTIONS') {
    if (!originOk) return new Response(null, { status: 403, headers: corsHeaders('') });
    return new Response(null, { status: 204, headers: corsHeaders(reqOrigin) });
  }

  if (!originOk) {
    return jsonResp(403, { error: '허용되지 않은 출처(Origin)입니다.' }, '');
  }

  if (!env.GOOGLE_CLIENT_ID) {
    return jsonResp(500, { error: '서버에 GOOGLE_CLIENT_ID가 설정되지 않았습니다.' }, reqOrigin);
  }

  const auth = request.headers.get('Authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const user = await verifyGoogleIdToken(token, env.GOOGLE_CLIENT_ID, fetchImpl);
  if (!user) {
    return jsonResp(401, { error: '로그인이 만료되었거나 유효하지 않습니다. 다시 로그인해 주세요.' }, reqOrigin);
  }

  const tier = resolveTier(user.email, env);
  if (!tier) {
    return jsonResp(403, { error: '허용되지 않은 계정입니다. 관리자에게 이메일 등록을 요청하거나 본인 API 키를 사용해 주세요.' }, reqOrigin);
  }

  const url = new URL(request.url);

  if (request.method === 'GET' && url.pathname === '/v1/me') {
    return jsonResp(200, { email: user.email, name: user.name, tier, exp: user.exp }, reqOrigin);
  }

  const m = /^\/v1\/gemini\/([a-z0-9][a-z0-9.-]{1,60})$/.exec(url.pathname);
  if (request.method === 'POST' && m) {
    const model = m[1];
    const allowedModels = env.ALLOWED_MODELS ? csvSet(env.ALLOWED_MODELS) : new Set(DEFAULT_MODELS);
    if (!allowedModels.has(model)) {
      return jsonResp(400, { error: '허용되지 않은 모델입니다.' }, reqOrigin);
    }

    if (!checkRateLimit(user.email, env.MAX_RPM)) {
      return jsonResp(429, { error: '잠시 요청이 너무 많습니다. 1분 뒤에 다시 시도해 주세요.' }, reqOrigin);
    }

    const contentLength = Number(request.headers.get('Content-Length') || 0);
    if (contentLength > MAX_BODY_BYTES) {
      return jsonResp(413, { error: '요청 크기가 너무 큽니다.' }, reqOrigin);
    }

    const bodyBytes = await request.arrayBuffer();
    if (bodyBytes.byteLength === 0 || bodyBytes.byteLength > MAX_BODY_BYTES) {
      return jsonResp(bodyBytes.byteLength === 0 ? 400 : 413, { error: '요청 본문이 비어 있거나 너무 큽니다.' }, reqOrigin);
    }

    const freeKey = (env.GEMINI_FREE_KEY || '').trim();
    const paidKey = (env.GEMINI_PAID_KEY || '').trim();

    let upstream;
    let routeUsed = 'paid';

    if (tier === 'paid') {
      // 미발표 원고 보호: 유료 전용 계정은 절대 무료 티어 키를 거치지 않습니다.
      if (!paidKey) {
        return jsonResp(503, { error: '서버에 유료 Gemini API 키가 설정되지 않았습니다.' }, reqOrigin);
      }
      upstream = await forwardGemini(model, bodyBytes, paidKey, fetchImpl);
      routeUsed = 'paid';
    } else {
      // 허용 지인 계정: 무료 키 우선 → 429 한도 초과 시에만 유료 키로 자동 폴백
      if (freeKey) {
        upstream = await forwardGemini(model, bodyBytes, freeKey, fetchImpl);
        routeUsed = 'free';
        if (upstream.status === 429 && paidKey) {
          await upstream.body?.cancel?.().catch(() => {});
          upstream = await forwardGemini(model, bodyBytes, paidKey, fetchImpl);
          routeUsed = 'paid-fallback';
        }
      } else if (paidKey) {
        upstream = await forwardGemini(model, bodyBytes, paidKey, fetchImpl);
        routeUsed = 'paid';
      } else {
        return jsonResp(503, { error: '서버에 Gemini API 키가 설정되지 않았습니다.' }, reqOrigin);
      }
    }

    return new Response(upstream.body, {
      status: upstream.status,
      headers: {
        'Content-Type': upstream.headers.get('Content-Type') || 'text/event-stream; charset=utf-8',
        'X-AT-Route': routeUsed,
        ...corsHeaders(reqOrigin),
      },
    });
  }

  return jsonResp(404, { error: 'Not Found' }, reqOrigin);
}

export default {
  fetch(request, env) {
    return handleRequest(request, env);
  },
};
