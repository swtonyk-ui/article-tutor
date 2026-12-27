// 초경량 무료 의학 이미지 검색 Cloudflare Worker (DB 0개 · API 키 0개 · 무료 플랜 1일 10만 건)
// 논문 본문이나 환자 정보는 절대 받지 않으며, 짧은 영어 의학 검색어(q)만 중계합니다.

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MAX_QUERY_LEN = 120;
const MAX_IMG_BYTES = 5 * 1024 * 1024;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 60;
const AI_RATE_LIMIT_MAX = 12;
const CACHE_TTL_SEC = 3600;

// Tier 1: 영상의학·의학 아틀라스·공식 의학 아카이브 (최우선)
const TIER1_HOSTS = [
  'radiopaedia.org', 'radiologyassistant.nl', 'pubs.rsna.org', 'rsna.org',
  'ajronline.org', 'eurorad.org', 'imaios.com', 'litfl.com',
  'radiologyinfo.org', 'radsource.us', 'learningradiology.com',
  'ncbi.nlm.nih.gov', 'pmc.ncbi.nlm.nih.gov', 'medpix.nlm.nih.gov',
  'openi.nlm.nih.gov', 'nih.gov',
];

// Tier 2: 의학·학술 저널, 연구 플랫폼, 검증된 의학 백과
const TIER2_HOSTS = [
  'researchgate.net', 'link.springer.com', 'springer.com', 'sciencedirect.com',
  'nature.com', 'thelancet.com', 'nejm.org', 'jamanetwork.com', 'bmj.com',
  'wiley.com', 'onlinelibrary.wiley.com', 'academic.oup.com', 'oup.com',
  'mdpi.com', 'frontiersin.org', 'biomedcentral.com', 'plos.org', 'lww.com',
  'karger.com', 'thieme-connect.com', 'elsevier.com', 'cureus.com',
  'medbullets.com', 'kenhub.com', 'teachmeanatomy.info', 'statpearls.com',
  'medscape.com', 'uptodate.com', 'mayoclinic.org', 'clevelandclinic.org',
  'msdmanuals.com', 'merckmanuals.com', 'who.int', 'cdc.gov',
  'en.wikipedia.org', 'wikipedia.org', 'commons.wikimedia.org', 'wikimedia.org',
  'slideshare.net',
];

// 워터마크 스톡, 쇼핑몰, SNS, 저품질 스크래퍼 차단
const BLOCKED_HOSTS = [
  'shutterstock.com', 'alamy.com', 'istockphoto.com', 'gettyimages.com',
  'dreamstime.com', '123rf.com', 'depositphotos.com', 'vecteezy.com',
  'pinterest.com', 'pinterest.co.uk', 'pinterest.kr', 'sciencephoto.com',
  'stockcake.com', 'freepik.com', 'stock.adobe.com', 'canstockphoto.com',
  'bigstockphoto.com', 'pond5.com', 'dissolve.com', 'agefotostock.com',
  'ebay.com', 'amazon.com', 'aliexpress.com', 'etsy.com', 'walmart.com',
  'facebook.com', 'instagram.com', 'tiktok.com', 'twitter.com', 'x.com',
  'youtube.com', 'youtu.be', 'reddit.com', 'quora.com', 'tumblr.com',
];

// 자동 생성 스팸/스크래퍼 서브도메인 패턴 (예: make.classic-fords.co.uk, aka.pv-witten-ost.de)
const SCRAPER_HOST_RE = /^[a-z]{2,8}\.[a-z0-9]+-[a-z0-9-]+\.(co\.uk|de|fr|it|es|nl|pl|xyz|top|buzz|shop|online|site|icu|info|club|click)$/i;

const JUNK_TEXT_RE = /uniprot|protein[\s_-]domain|pdb[\s_-]|chembl|chemical[\s_-]structure|skeletal[\s_-]formula|ball-and-stick|flag[\s_-]of|coat[\s_-]of[\s_-]arms|\blogo\b|\bicon\b|locator[\s_-]map|wikisource|veterinary|gene[\s_-]map|watermark|stock[\s_-]photo|clipart|coloring[\s_-]page|wallpaper|\bbra\b|panties/i;
const VISUAL_BONUS_RE = /\b(ct|mri|mr|cect|us|ultrasound|radiograph|x-?ray|axial|coronal|sagittal|scan|imaging|anatomy|diagram|illustration|fig(?:ure)?|lesion|collection|pancrea|abdom|chest|brain|spine|bone|joint|artery|vein)\b/i;

const ALLOWED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

// Isolate-local rate limiter (DB 없이 남용 방지)
const rateBuckets = new Map();

function checkRateLimit(key, max = RATE_LIMIT_MAX, now = Date.now()) {
  if (!key) return true;
  if (rateBuckets.size > 5000) {
    for (const [k, v] of rateBuckets) {
      if (now >= v.resetAt) rateBuckets.delete(k);
    }
  }
  const cur = rateBuckets.get(key);
  if (!cur || now >= cur.resetAt) {
    rateBuckets.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return true;
  }
  if (cur.count >= max) return false;
  cur.count += 1;
  return true;
}

export function getAllowedOrigins(env) {
  const raw = env?.ALLOWED_ORIGINS || 'https://article.euihak.com';
  return raw.split(',').map(s => s.trim()).filter(Boolean);
}

export function isAllowedOrigin(origin, env) {
  if (!origin) return false;
  const list = getAllowedOrigins(env);
  if (list.includes(origin)) return true;
  if (env?.ALLOW_LOCALHOST === 'true' && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
    return true;
  }
  return false;
}

function corsHeaders(origin) {
  const h = {
    'Vary': 'Origin',
    'X-Content-Type-Options': 'nosniff',
  };
  if (origin) {
    h['Access-Control-Allow-Origin'] = origin;
    h['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
    h['Access-Control-Allow-Headers'] = 'Content-Type';
    h['Access-Control-Max-Age'] = '86400';
  }
  return h;
}

function json(data, status, origin, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders(origin),
      ...extra,
    },
  });
}

function hostMatches(host, domain) {
  return host === domain || host.endsWith('.' + domain);
}

function isAcademicTld(host) {
  return /\.(edu|gov|ac\.uk|ac\.kr|ac\.jp|edu\.au|edu\.cn)$/i.test(host);
}

export function hostTier(host) {
  const h = (host || '').toLowerCase().replace(/^www\./, '');
  if (!h) return -1;
  if (BLOCKED_HOSTS.some(d => hostMatches(h, d))) return -1;
  if (SCRAPER_HOST_RE.test(h)) return -1;
  if (TIER1_HOSTS.some(d => hostMatches(h, d))) return 2;
  if (TIER2_HOSTS.some(d => hostMatches(h, d)) || isAcademicTld(h)) return 1;
  return 0;
}

export function isSafeImageUrl(raw) {
  if (!raw || typeof raw !== 'string' || raw.length > 2048) return false;
  let u;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  if (u.port && u.port !== '443') return false;
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || !host.includes('.')) return false;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return false;
  }
  // IPv6 literals or numeric/hex/octal IPv4 obfuscations
  if (host.startsWith('[') || host.includes(':')) return false;
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const parts = host.split('.').map(Number);
    if (parts.some(n => Number.isNaN(n) || n > 255)) return false;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a >= 224) return false;
  }
  return true;
}

function cleanHost(rawUrl) {
  try {
    return new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

export function rankAndFilter(items, query, limit = 10) {
  const qTerms = (query || '').toLowerCase().split(/\s+/).filter(w => w.length > 2);
  const scored = [];
  const seenImg = new Set();

  for (const it of items) {
    if (!it || !it.thumb || !it.page) continue;
    if (!isSafeImageUrl(it.thumb)) continue;
    const full = isSafeImageUrl(it.full) ? it.full : it.thumb;
    const host = (it.host || cleanHost(it.page) || cleanHost(full)).toLowerCase().replace(/^www\./, '');
    const tier = hostTier(host);
    if (tier < 0) continue;

    const title = String(it.title || '').replace(/\s+/g, ' ').trim().slice(0, 140);
    if (!title) continue;
    if (JUNK_TEXT_RE.test(title + ' ' + full)) continue;

    const w = Number(it.width || 0);
    const h = Number(it.height || 0);
    if ((w && w < 180) || (h && h < 140)) continue;
    if (w && h && (w / h > 4 || h / w > 4)) continue;

    const key = full.split('?')[0].toLowerCase();
    if (seenImg.has(key)) continue;
    seenImg.add(key);

    let score = tier === 2 ? 60 : tier === 1 ? 35 : 0;
    const hay = (title + ' ' + it.page).toLowerCase();
    if (VISUAL_BONUS_RE.test(hay)) score += 12;
    let hits = 0;
    for (const term of qTerms) {
      if (hay.includes(term)) hits += 1;
    }
    score += Math.min(20, hits * 5);
    if (w >= 500 && h >= 350) score += 6;
    if (it.source === 'ddg') score += 4;
    if (host === 'slideshare.net') score -= 12;

    scored.push({
      title,
      page: it.page,
      full,
      thumb: it.thumb,
      host,
      trusted: tier >= 1,
      _score: score,
    });
  }

  scored.sort((a, b) => b._score - a._score);

  const trustedOnly = scored.filter(x => x.trusted);
  const pool = trustedOnly.length >= 4 ? trustedOnly : scored;

  const out = [];
  const byBucket = new Map();
  for (const x of pool) {
    let bucket = x.host;
    if (x.host === 'pmc.ncbi.nlm.nih.gov') {
      try { bucket = 'pmc:' + new URL(x.page).pathname; } catch {}
    }
    const arr = byBucket.get(bucket) || [];
    if (arr.length < 2) {
      arr.push(x);
      byBucket.set(bucket, arr);
    }
  }
  for (let round = 0; round < 2 && out.length < limit; round += 1) {
    for (const arr of byBucket.values()) {
      if (arr[round]) {
        const { _score, ...clean } = arr[round];
        out.push(clean);
        if (out.length >= limit) break;
      }
    }
  }
  return out;
}

async function fetchWithTimeout(url, opts = {}, ms = 5000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function searchDuckDuckGo(query, fetchFn = fetchWithTimeout) {
  const r1 = await fetchFn('https://duckduckgo.com/?q=' + encodeURIComponent(query), {
    headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' },
  }, 4500);
  if (!r1.ok) return [];
  const html = await r1.text();
  const vqd = html.match(/vqd=([0-9a-zA-Z_-]+)/)?.[1]
    || html.match(/vqd["']?\s*[:=]\s*["']([^"']+)/)?.[1];
  if (!vqd) return [];

  const api = 'https://duckduckgo.com/i.js?' + new URLSearchParams({
    l: 'us-en', o: 'json', q: query, vqd, f: ',,,,,', p: '1',
  });
  const r2 = await fetchFn(api, {
    headers: {
      'User-Agent': UA,
      'Referer': 'https://duckduckgo.com/',
      'Accept': 'application/json',
      'Accept-Language': 'en-US,en;q=0.9',
    },
  }, 5000);
  if (!r2.ok) return [];
  const ct = r2.headers.get('content-type') || '';
  if (!ct.includes('json') && !ct.includes('javascript')) return [];
  const data = await r2.json();
  return (data.results || []).map(x => ({
    title: x.title || '',
    page: x.url || '',
    full: x.image || '',
    thumb: x.thumbnail || x.image || '',
    host: cleanHost(x.url || x.image),
    width: x.width,
    height: x.height,
    source: 'ddg',
  }));
}

const MODALITY_RE = /\b(acute|chronic|severe|mild|ct|mri|cect|ultrasound|radiograph|x-?ray|imaging|illustration|diagram|anatomy|scan|axial|coronal|sagittal)\b/gi;
const CHART_CAP_RE = /\b(prisma|flow\s*chart|flowchart|kaplan[-\s]meier|forest\s*plot|funnel\s*plot|roc\s*curve|receiver\s*operating|scatter\s*plot|bar\s*chart|box\s*plot|consort|study\s*design|patient\s*selection|enrollment|algorithm)\b/i;

export async function searchPubMedCentral(query, fetchFn = fetchWithTimeout) {
  const cleanQ = query.replace(/["()[\]]/g, ' ').replace(/\s+/g, ' ').trim();
  const esUrl = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?' + new URLSearchParams({
    db: 'pmc', retmode: 'json', retmax: '6', sort: 'relevance',
    term: `${cleanQ} AND open access[filter]`,
  });
  let ids = [];
  const er = await fetchFn(esUrl, { headers: { 'Accept': 'application/json' } }, 4500).catch(() => null);
  if (er?.ok) {
    const ed = await er.json().catch(() => ({}));
    ids = (ed.esearchresult?.idlist || []).slice(0, 4);
  }
  if (!ids.length) {
    // Fallback to Europe PMC if NCBI esearch rate-limits
    const epUrl = 'https://www.ebi.ac.uk/europepmc/webservices/rest/search?' + new URLSearchParams({
      query: `${cleanQ} OPEN_ACCESS:y`, format: 'json', pageSize: '5',
    });
    const pr = await fetchFn(epUrl, { headers: { 'Accept': 'application/json' } }, 4500).catch(() => null);
    if (pr?.ok) {
      const pd = await pr.json().catch(() => ({}));
      ids = (pd.resultList?.result || [])
        .map(x => (x.pmcid || '').replace(/^PMC/i, ''))
        .filter(Boolean)
        .slice(0, 4);
    }
  }
  if (!ids.length) return [];

  const qTerms = cleanQ.toLowerCase().split(/\s+/).filter(w => w.length > 2);
  const figs = [];
  await Promise.all(ids.map(async id => {
    const pageUrl = `https://pmc.ncbi.nlm.nih.gov/articles/PMC${id}/`;
    const rp = await fetchFn(pageUrl, { headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' } }, 5000).catch(() => null);
    if (!rp?.ok) return;
    const html = await rp.text();
    const docTitle = (html.match(/<meta\s+name="citation_title"\s+content="([^"]+)"/i)?.[1] || '').replace(/\s+/g, ' ').trim();
    for (const m of html.matchAll(/<figure\b[\s\S]*?<\/figure>/gi)) {
      const blk = m[0];
      const img = blk.match(/src="(https:\/\/cdn\.ncbi\.nlm\.nih\.gov\/pmc\/blobs\/[^"]+\.(?:jpg|jpeg|png))"/i)?.[1];
      if (!img) continue;
      const w = Number(blk.match(/\bwidth="(\d+)"/i)?.[1] || 640);
      const h = Number(blk.match(/\bheight="(\d+)"/i)?.[1] || 480);
      const rawCap = (blk.match(/<figcaption[^>]*>([\s\S]*?)<\/figcaption>/i)?.[1] || '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&#\d+;/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (CHART_CAP_RE.test(rawCap)) continue;
      const figId = blk.match(/\bid="([^"]+)"/i)?.[1] || '';
      const hay = (rawCap + ' ' + docTitle).toLowerCase();
      const hits = qTerms.filter(t => hay.includes(t)).length;
      if (qTerms.length >= 2 && hits === 0) continue;
      figs.push({
        title: (rawCap || docTitle || `PMC${id} figure`).slice(0, 140),
        page: figId ? `${pageUrl}#${figId}` : pageUrl,
        full: img,
        thumb: img,
        host: 'pmc.ncbi.nlm.nih.gov',
        width: w,
        height: h,
        source: 'pmc',
      });
    }
  }));
  return figs;
}

export async function searchWikipedia(query, fetchFn = fetchWithTimeout) {
  const runOne = async q => {
    const u1 = 'https://en.wikipedia.org/w/api.php?' + new URLSearchParams({
      action: 'query', format: 'json', generator: 'search',
      gsrsearch: q, gsrlimit: '6', prop: 'pageimages',
      piprop: 'thumbnail|original', pithumbsize: '640',
    });
    const u2 = 'https://commons.wikimedia.org/w/api.php?' + new URLSearchParams({
      action: 'query', format: 'json', generator: 'search',
      gsrnamespace: '6', gsrlimit: '10', gsrsearch: q + ' filetype:bitmap|drawing',
      prop: 'imageinfo', iiprop: 'url|size', iiurlwidth: '640',
    });
    const hdrs = { 'User-Agent': 'ArticleTutorImageWorker/1.0 (https://article.euihak.com)' };
    const [w, c] = await Promise.all([
      fetchFn(u1, { headers: hdrs }, 4000).then(r => r.ok ? r.json() : {}).catch(() => ({})),
      fetchFn(u2, { headers: hdrs }, 4000).then(r => r.ok ? r.json() : {}).catch(() => ({})),
    ]);
    const out = [];
    for (const p of Object.values(w.query?.pages || {}).sort((a, b) => (a.index || 0) - (b.index || 0))) {
      if (!p.thumbnail?.source) continue;
      out.push({
        title: p.title,
        page: 'https://en.wikipedia.org/wiki/' + encodeURIComponent(p.title.replace(/ /g, '_')),
        full: p.original?.source || p.thumbnail.source,
        thumb: p.thumbnail.source,
        host: 'en.wikipedia.org',
        width: p.thumbnail.width || 640,
        height: p.thumbnail.height || 480,
        source: 'wiki',
      });
    }
    for (const p of Object.values(c.query?.pages || {}).sort((a, b) => (a.index || 0) - (b.index || 0))) {
      const info = p.imageinfo?.[0];
      if (!info?.thumburl) continue;
      out.push({
        title: p.title.replace(/^File:|\.\w+$/g, ''),
        page: info.descriptionurl || info.url,
        full: info.thumburl,
        thumb: info.thumburl,
        host: 'commons.wikimedia.org',
        width: info.thumbwidth || info.width || 640,
        height: info.thumbheight || info.height || 480,
        source: 'commons',
      });
    }
    return out;
  };

  let out = await runOne(query);
  if (out.length < 3) {
    const core = query.replace(MODALITY_RE, ' ').replace(/\s+/g, ' ').trim();
    if (core && core.toLowerCase() !== query.toLowerCase()) {
      out = [...out, ...(await runOne(core))];
    }
  }
  return out;
}

async function handleSearch(request, url, origin, ctx) {
  const q = (url.searchParams.get('q') || '').replace(/\s+/g, ' ').trim();
  if (q.length < 2) return json({ error: 'Query too short', images: [] }, 400, origin);
  if (q.length > MAX_QUERY_LEN) return json({ error: 'Query too long', images: [] }, 400, origin);

  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cacheKey = new Request(`https://cache.article-tutor-images.local/v1/search?q=${encodeURIComponent(q.toLowerCase())}`);
  if (cache) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      const body = await cached.text();
      return new Response(body, {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': `public, max-age=${CACHE_TTL_SEC}`,
          'X-Cache': 'HIT',
          ...corsHeaders(origin),
        },
      });
    }
  }

  // 1차: DuckDuckGo(Radiopaedia/ResearchGate/AJR/RSNA 등) + PubMed Central 공식 오픈액세스 피겨 병렬 검색
  const [ddgItems, pmcItems] = await Promise.all([
    searchDuckDuckGo(q).catch(() => []),
    searchPubMedCentral(q).catch(() => []),
  ]);
  let combined = [...ddgItems, ...pmcItems];
  let images = rankAndFilter(combined, q, 10);

  // 2차: 학술 이미지가 4개 미만이면 영어 Wikipedia + 필터링된 Wikimedia Commons로 보완
  if (images.filter(x => x.trusted).length < 4) {
    const wikiItems = await searchWikipedia(q).catch(() => []);
    images = rankAndFilter([...combined, ...wikiItems], q, 10);
  }

  const payload = JSON.stringify({ images });
  if (cache && images.length > 0 && ctx?.waitUntil) {
    ctx.waitUntil(cache.put(cacheKey, new Response(payload, {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': `public, max-age=${CACHE_TTL_SEC}`,
      },
    })));
  }

  return new Response(payload, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': images.length ? `public, max-age=${CACHE_TTL_SEC}` : 'no-store',
      'X-Cache': 'MISS',
      ...corsHeaders(origin),
    },
  });
}

async function handleImageProxy(url, origin) {
  let target = (url.searchParams.get('url') || '').trim();
  if (!isSafeImageUrl(target)) {
    return json({ error: 'Invalid or disallowed image URL' }, 400, origin);
  }

  let res;
  for (let hop = 0; hop < 3; hop += 1) {
    res = await fetchWithTimeout(target, {
      redirect: 'manual',
      headers: { 'User-Agent': UA, 'Accept': 'image/avif,image/webp,image/png,image/jpeg,*/*;q=0.8' },
    }, 6000);
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) break;
      try {
        target = new URL(loc, target).toString();
      } catch {
        return json({ error: 'Invalid redirect URL' }, 400, origin);
      }
      if (!isSafeImageUrl(target)) {
        return json({ error: 'Disallowed redirect target' }, 403, origin);
      }
      continue;
    }
    break;
  }

  if (!res || !res.ok) {
    return json({ error: 'Upstream image fetch failed' }, 502, origin);
  }
  const ct = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!ALLOWED_IMAGE_TYPES.has(ct)) {
    return json({ error: 'Upstream response is not a supported image' }, 415, origin);
  }
  const cl = Number(res.headers.get('content-length') || 0);
  if (cl > MAX_IMG_BYTES) {
    return json({ error: 'Image too large' }, 413, origin);
  }

  const buf = await res.arrayBuffer();
  if (buf.byteLength > MAX_IMG_BYTES) {
    return json({ error: 'Image too large' }, 413, origin);
  }

  return new Response(buf, {
    status: 200,
    headers: {
      'Content-Type': ct,
      'Cache-Control': 'public, max-age=86400',
      ...corsHeaders(origin),
    },
  });
}

export const WORKER_AI_MODELS = new Set([
  '@cf/google/gemma-3-12b-it',
  '@cf/mistralai/mistral-small-3.1-24b-instruct',
  '@cf/meta/llama-4-scout-17b-16e-instruct',
]);

export const GEMINI_FREE_MODELS = new Set([
  'gemini-3.5-flash-lite',
  'gemini-3.6-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash',
]);

async function runGeminiFree(env, model, prompt, schema, images) {
  const m = GEMINI_FREE_MODELS.has(model) ? model : 'gemini-3.5-flash-lite';
  const parts = [
    ...images.map(d => ({ inlineData: { mimeType: 'image/jpeg', data: d.split(',')[1] } })),
    { text: prompt },
  ];
  const generationConfig = {
    maxOutputTokens: 900,
    temperature: 0.2,
    ...(m === 'gemini-3.6-flash' ? { thinkingConfig: { thinkingLevel: 'minimal' } } : {}),
  };
  if (schema) {
    generationConfig.responseMimeType = 'application/json';
    generationConfig.responseSchema = schema;
  }
  const r = await fetchWithTimeout(
    `https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`,
    {
      method: 'POST',
      headers: {
        'x-goog-api-key': env.GEMINI_API_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ contents: [{ parts }], generationConfig }),
    },
    18000,
  );
  if (!r.ok) {
    const status = r.status === 429 ? 429 : 502;
    const msg = r.status === 429
      ? '무료 Gemini 체험 한도에 도달했습니다. 잠시 후 다시 시도하거나 설정에서 본인 API 키를 연결해 주세요.'
      : `Gemini 오류(${r.status})`;
    return { status, error: msg };
  }
  const d = await r.json().catch(() => ({}));
  const text = (d.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('').trim();
  if (!text) return { status: 502, error: 'Empty Gemini response' };
  return { status: 200, text, model: m, provider: 'gemini-free' };
}

async function handleAi(request, env, origin) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Invalid JSON body' }, 400, origin);
  }
  const reqModel = typeof body?.model === 'string' ? body.model : '';
  const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : '';
  // 토큰 절약: Worker 무료 엔드포인트 프롬프트 상한(24KB) 적용
  if (!prompt || prompt.length > 24000) {
    return json({ error: 'Prompt missing or exceeds 24KB token-saver limit' }, 400, origin);
  }
  const schema = body?.schema && typeof body.schema === 'object' ? body.schema : null;
  const images = Array.isArray(body?.images)
    ? body.images.filter(x => typeof x === 'string' && x.startsWith('data:image/') && x.length <= 1_200_000).slice(0, 1)
    : [];

  // 1) Gemini 무료 티어 연동 (GEMINI_API_KEY Secret 설정 시 최우선 · ~0.5초)
  const wantsCf = reqModel.startsWith('@cf/');
  const isSample = /PMC7183518|pancreatic ductal adenocarcinoma.*CC BY 4\.0|isoattenuating PDAC|uncinate process PDAC|teardrop sign|locally advanced PDAC|Abutment.*Encasement/i.test(prompt);
  if (!wantsCf && env?.GEMINI_API_KEY) {
    if (env?.FREE_AI_SAMPLE_ONLY === 'true' && !isSample) {
      return json({ error: '무료 Gemini 체험은 샘플 논문에서만 제공됩니다. 본인 PDF 분석은 설정에서 본인 API 키를 연결해 주세요.' }, 403, origin);
    }
    const res = await runGeminiFree(env, reqModel, prompt, body?.geminiSchema || null, images);
    if (res.status === 200) {
      return json({ text: res.text, model: res.model, provider: res.provider }, 200, origin, { 'Cache-Control': 'no-store' });
    }
    if (res.status !== 429 || !env?.AI) {
      return json({ error: res.error }, res.status, origin);
    }
  }

  // 2) Cloudflare Workers AI (외부 키 0개 · 비추론 빠른 모델 Mistral Small 3.1 기본: ~1초, 한자 혼입 없음)
  if (!env?.AI || typeof env.AI.run !== 'function') {
    return json({ error: '무료 AI가 아직 Worker에 연결되지 않았습니다. (GEMINI_API_KEY 또는 Workers AI 필요)' }, 503, origin);
  }
  const primary = WORKER_AI_MODELS.has(reqModel) ? reqModel : '@cf/mistralai/mistral-small-3.1-24b-instruct';
  const tryModels = [primary, ...['@cf/mistralai/mistral-small-3.1-24b-instruct', '@cf/google/gemma-3-12b-it'].filter(m => m !== primary)];
  const sys = schema
    ? `Respond in natural Korean (Hangul + English medical terms ONLY; NEVER output Chinese or Hanja characters). Return ONLY a single valid JSON object matching this exact JSON Schema (no markdown fences, no commentary): ${JSON.stringify(schema)}`
    : 'Respond concisely in natural Korean (Hangul + English medical terms ONLY; NEVER output Chinese or Hanja characters).';

  const userContent = images.length
    ? [
        ...images.map(url => ({ type: 'image_url', image_url: { url } })),
        { type: 'text', text: prompt },
      ]
    : prompt;

  let lastErr = '';
  for (const model of tryModels) {
    const payload = {
      messages: [
        { role: 'system', content: sys },
        { role: 'user', content: userContent },
      ],
      max_tokens: 650,
      temperature: 0.2,
    };
    try {
      const out = await env.AI.run(model, payload);
      const raw = typeof out === 'string'
        ? out
        : (out?.response ?? out?.choices?.[0]?.message?.content ?? out);
      const text = (typeof raw === 'string'
        ? raw
        : (raw && typeof raw === 'object' ? JSON.stringify(raw) : '')).trim();
      if (!text) { lastErr = 'Empty model response'; continue; }
      if (/[\u4E00-\u9FFF]/.test(text)) { lastErr = 'Hanja output rejected'; continue; }
      if (schema?.properties?.text) {
        try {
          let s = text;
          const f = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
          if (f) s = f[1].trim();
          const a = s.indexOf('{'), b = s.lastIndexOf('}');
          if (a >= 0 && b > a) s = s.slice(a, b + 1);
          const obj = JSON.parse(s);
          const val = obj?.text ?? obj?.explanation ?? obj?.answer ?? obj?.meaning ?? obj?.description;
          if (!String(val || '').trim()) { lastErr = 'Blank text field in JSON'; continue; }
        } catch {}
      }
      return json({ text, model, provider: 'workers-ai' }, 200, origin, { 'Cache-Control': 'no-store' });
    } catch (e) {
      lastErr = String(e?.message || e || 'Workers AI error');
      if (/limit|quota|neuron|429/i.test(lastErr)) {
        return json({ error: 'Cloudflare 무료 일일 한도(10,000 neurons)에 도달했습니다.' }, 429, origin);
      }
    }
  }
  return json({ error: lastErr || 'Empty model response' }, 502, origin);
}

export default {
  async fetch(request, env = {}, ctx = {}) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';

    if (url.pathname === '/health') {
      return json({ ok: true, service: 'article-tutor-images', geminiFree: Boolean(env?.GEMINI_API_KEY), ai: Boolean(env?.AI) }, 200, isAllowedOrigin(origin, env) ? origin : '');
    }

    if (request.method === 'OPTIONS') {
      if (!isAllowedOrigin(origin, env)) return new Response(null, { status: 403 });
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    if (!isAllowedOrigin(origin, env)) {
      return json({ error: 'Origin not allowed' }, 403, '');
    }

    const ip = request.headers.get('CF-Connecting-IP') || '';
    if (!checkRateLimit(ip ? 'g:' + ip : '', RATE_LIMIT_MAX)) {
      return json({ error: 'Rate limit exceeded', images: [] }, 429, origin, { 'Retry-After': '60' });
    }

    if (url.pathname === '/ai') {
      if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, origin);
      if (!checkRateLimit(ip ? 'ai:' + ip : '', AI_RATE_LIMIT_MAX)) {
        return json({ error: '요청이 너무 빠릅니다. 잠시 후 다시 시도해 주세요.' }, 429, origin, { 'Retry-After': '60' });
      }
      return handleAi(request, env, origin);
    }

    if (request.method !== 'GET') {
      return json({ error: 'Method not allowed' }, 405, origin);
    }

    if (url.pathname === '/search') {
      return handleSearch(request, url, origin, ctx);
    }
    if (url.pathname === '/img') {
      return handleImageProxy(url, origin);
    }
    return json({ error: 'Not found' }, 404, origin);
  },
};
