import assert from 'node:assert/strict';
import { handleRequest, _resetCachesForTests } from './src/index.js';

const ORIGIN = 'https://article.euihak.com';
const CLIENT_ID = 'test-client-123.apps.googleusercontent.com';

const b64url = buf => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// 테스트용 RSA 키 쌍 생성
const { publicKey, privateKey } = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true,
  ['sign', 'verify'],
);
const pubJwk = { ...(await crypto.subtle.exportKey('jwk', publicKey)), kid: 'test-kid-1', alg: 'RS256', use: 'sig' };

async function signJwt(payload, kid = 'test-kid-1', alg = 'RS256') {
  const h = b64url(JSON.stringify({ alg, typ: 'JWT', kid }));
  const p = b64url(JSON.stringify(payload));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(`${h}.${p}`));
  return `${h}.${p}.${b64url(sig)}`;
}

const nowSec = () => Math.floor(Date.now() / 1000);
const baseEnv = {
  ALLOWED_ORIGINS: ORIGIN,
  GOOGLE_CLIENT_ID: CLIENT_ID,
  GEMINI_FREE_KEY: 'FREE-KEY-SECRET',
  GEMINI_PAID_KEY: 'PAID-KEY-SECRET',
  PAID_ONLY_EMAILS: 'owner@gmail.com',
  ALLOWED_EMAILS: 'friend1@gmail.com,friend2@gmail.com',
  MAX_RPM: '5',
};

function makeMockFetch(freeStatus = 200, paidStatus = 200) {
  const calls = [];
  const mockFetch = async (url, init = {}) => {
    if (url === 'https://www.googleapis.com/oauth2/v3/certs') {
      return new Response(JSON.stringify({ keys: [pubJwk] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' },
      });
    }
    const key = init.headers?.['x-goog-api-key'];
    calls.push({ url, key });
    const status = key === 'FREE-KEY-SECRET' ? freeStatus : paidStatus;
    return new Response(`data: {"ok":true,"key":"${key === 'FREE-KEY-SECRET' ? 'free' : 'paid'}"}\n\n`, {
      status,
      headers: { 'Content-Type': 'text/event-stream' },
    });
  };
  return { mockFetch, calls };
}

const ownerToken = await signJwt({
  iss: 'https://accounts.google.com',
  aud: CLIENT_ID,
  email: 'Owner@Gmail.com',
  email_verified: true,
  name: 'Owner',
  exp: nowSec() + 3600,
});

const friendToken = await signJwt({
  iss: 'https://accounts.google.com',
  aud: CLIENT_ID,
  email: 'friend1@gmail.com',
  email_verified: true,
  name: 'Friend',
  exp: nowSec() + 3600,
});

const strangerToken = await signJwt({
  iss: 'https://accounts.google.com',
  aud: CLIENT_ID,
  email: 'stranger@gmail.com',
  email_verified: true,
  exp: nowSec() + 3600,
});

const expiredToken = await signJwt({
  iss: 'https://accounts.google.com',
  aud: CLIENT_ID,
  email: 'owner@gmail.com',
  email_verified: true,
  exp: nowSec() - 120,
});

const wrongAudToken = await signJwt({
  iss: 'https://accounts.google.com',
  aud: 'other-app.apps.googleusercontent.com',
  email: 'owner@gmail.com',
  email_verified: true,
  exp: nowSec() + 3600,
});

// 1. Disallowed Origin rejected (403)
{
  const { mockFetch } = makeMockFetch();
  const r = await handleRequest(new Request('https://proxy.test/v1/me', {
    headers: { Origin: 'https://evil.example', Authorization: `Bearer ${ownerToken}` },
  }), baseEnv, mockFetch);
  assert.equal(r.status, 403);
}

// 2. Expired / wrong aud / missing token rejected (401)
for (const tok of ['', expiredToken, wrongAudToken, ownerToken + 'tampered']) {
  const { mockFetch } = makeMockFetch();
  const r = await handleRequest(new Request('https://proxy.test/v1/me', {
    headers: { Origin: ORIGIN, ...(tok ? { Authorization: `Bearer ${tok}` } : {}) },
  }), baseEnv, mockFetch);
  assert.equal(r.status, 401);
}

// 3. Unlisted email rejected (403)
{
  const { mockFetch } = makeMockFetch();
  const r = await handleRequest(new Request('https://proxy.test/v1/me', {
    headers: { Origin: ORIGIN, Authorization: `Bearer ${strangerToken}` },
  }), baseEnv, mockFetch);
  assert.equal(r.status, 403);
}

// 4. Owner (PAID_ONLY_EMAILS) -> /v1/me returns tier="paid" and NEVER calls free key
{
  _resetCachesForTests();
  const { mockFetch, calls } = makeMockFetch(200, 200);
  const me = await handleRequest(new Request('https://proxy.test/v1/me', {
    headers: { Origin: ORIGIN, Authorization: `Bearer ${ownerToken}` },
  }), baseEnv, mockFetch);
  assert.equal(me.status, 200);
  assert.equal((await me.json()).tier, 'paid');

  const r = await handleRequest(new Request('https://proxy.test/v1/gemini/gemini-3.6-flash', {
    method: 'POST',
    headers: { Origin: ORIGIN, Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ contents: [] }),
  }), baseEnv, mockFetch);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('X-AT-Route'), 'paid');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].key, 'PAID-KEY-SECRET');
}

// 5. Friend (ALLOWED_EMAILS) -> free key succeeds (200), NEVER touches paid key
{
  _resetCachesForTests();
  const { mockFetch, calls } = makeMockFetch(200, 200);
  const r = await handleRequest(new Request('https://proxy.test/v1/gemini/gemini-3.5-flash-lite', {
    method: 'POST',
    headers: { Origin: ORIGIN, Authorization: `Bearer ${friendToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ contents: [] }),
  }), baseEnv, mockFetch);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('X-AT-Route'), 'free');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].key, 'FREE-KEY-SECRET');
}

// 6. Friend (ALLOWED_EMAILS) -> free key returns 429 -> automatically falls back to paid key
{
  _resetCachesForTests();
  const { mockFetch, calls } = makeMockFetch(429, 200);
  const r = await handleRequest(new Request('https://proxy.test/v1/gemini/gemini-3.5-flash-lite', {
    method: 'POST',
    headers: { Origin: ORIGIN, Authorization: `Bearer ${friendToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ contents: [] }),
  }), baseEnv, mockFetch);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('X-AT-Route'), 'paid-fallback');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].key, 'FREE-KEY-SECRET');
  assert.equal(calls[1].key, 'PAID-KEY-SECRET');
}

// 7. Disallowed model blocked (400)
{
  _resetCachesForTests();
  const { mockFetch } = makeMockFetch();
  const r = await handleRequest(new Request('https://proxy.test/v1/gemini/gemini-ultra-expensive', {
    method: 'POST',
    headers: { Origin: ORIGIN, Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ contents: [] }),
  }), baseEnv, mockFetch);
  assert.equal(r.status, 400);
}

// 8. Per-user rate limit enforced (429 after MAX_RPM=5)
{
  _resetCachesForTests();
  const { mockFetch } = makeMockFetch(200, 200);
  for (let i = 0; i < 5; i++) {
    const ok = await handleRequest(new Request('https://proxy.test/v1/gemini/gemini-3.5-flash-lite', {
      method: 'POST',
      headers: { Origin: ORIGIN, Authorization: `Bearer ${friendToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [] }),
    }), baseEnv, mockFetch);
    assert.equal(ok.status, 200);
  }
  const blocked = await handleRequest(new Request('https://proxy.test/v1/gemini/gemini-3.5-flash-lite', {
    method: 'POST',
    headers: { Origin: ORIGIN, Authorization: `Bearer ${friendToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ contents: [] }),
  }), baseEnv, mockFetch);
  assert.equal(blocked.status, 429);
}

console.log('ALL 8 SECURITY & ROUTING TESTS PASSED');
