import assert from 'node:assert/strict';
import worker, { isAllowedOrigin, isSafeImageUrl, hostTier, rankAndFilter } from './src/index.js';

const ENV = { ALLOWED_ORIGINS: 'https://article.euihak.com', ALLOW_LOCALHOST: 'false' };
const ORIGIN = 'https://article.euihak.com';

async function run() {
  // 1. Origin allowlist
  assert.equal(isAllowedOrigin('https://article.euihak.com', ENV), true);
  assert.equal(isAllowedOrigin('https://evil.example.com', ENV), false);
  assert.equal(isAllowedOrigin('https://article.euihak.com.evil.com', ENV), false);
  assert.equal(isAllowedOrigin('http://localhost:8000', ENV), false);
  assert.equal(isAllowedOrigin('http://localhost:8000', { ...ENV, ALLOW_LOCALHOST: 'true' }), true);
  assert.equal(isAllowedOrigin('', ENV), false);

  // 2. Health check works without origin
  {
    const res = await worker.fetch(new Request('https://w.example/health'), ENV);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
  }

  // 3. Rejects unauthorized origin and non-GET
  {
    const r1 = await worker.fetch(new Request('https://w.example/search?q=pancreatitis', {
      headers: { Origin: 'https://evil.example' },
    }), ENV);
    assert.equal(r1.status, 403);

    const r2 = await worker.fetch(new Request('https://w.example/search?q=pancreatitis'), ENV);
    assert.equal(r2.status, 403);

    const r3 = await worker.fetch(new Request('https://w.example/search?q=pancreatitis', {
      method: 'POST',
      headers: { Origin: ORIGIN },
    }), ENV);
    assert.equal(r3.status, 405);

    const r4 = await worker.fetch(new Request('https://w.example/search?q=pancreatitis', {
      method: 'OPTIONS',
      headers: { Origin: ORIGIN },
    }), ENV);
    assert.equal(r4.status, 204);
    assert.equal(r4.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  }

  // 4. Query length validation
  {
    const shortRes = await worker.fetch(new Request('https://w.example/search?q=a', {
      headers: { Origin: ORIGIN },
    }), ENV);
    assert.equal(shortRes.status, 400);

    const longRes = await worker.fetch(new Request('https://w.example/search?q=' + 'a'.repeat(125), {
      headers: { Origin: ORIGIN },
    }), ENV);
    assert.equal(longRes.status, 400);
  }

  // 5. SSRF protection on isSafeImageUrl & /img
  const badUrls = [
    'http://example.com/a.jpg',
    'https://localhost/a.jpg',
    'https://127.0.0.1/a.jpg',
    'https://169.254.169.254/latest/meta-data',
    'https://10.0.0.1/secret.png',
    'https://192.168.1.1/a.png',
    'https://172.16.5.1/a.png',
    'https://[::1]/a.png',
    'https://2130706433/a.png',
    'https://0x7f000001/a.png',
    'https://user:pass@example.com/a.png',
    'https://example.com:8443/a.png',
    'https://metadata.google.internal/a.png',
    'javascript:alert(1)',
  ];
  for (const u of badUrls) {
    assert.equal(isSafeImageUrl(u), false, `Expected blocked SSRF URL: ${u}`);
  }
  assert.equal(isSafeImageUrl('https://tse3.mm.bing.net/th/id/OIP.test?pid=Api'), true);
  assert.equal(isSafeImageUrl('https://upload.wikimedia.org/wikipedia/commons/a/ab/Test.jpg'), true);

  {
    const ssrfRes = await worker.fetch(new Request(
      'https://w.example/img?url=' + encodeURIComponent('https://169.254.169.254/latest/meta-data'),
      { headers: { Origin: ORIGIN } },
    ), ENV);
    assert.equal(ssrfRes.status, 400);
  }

  // 6. Medical domain ranking & spam/junk filtering
  assert.equal(hostTier('radiologyassistant.nl'), 2);
  assert.equal(hostTier('pubs.rsna.org'), 2);
  assert.equal(hostTier('www.ajronline.org'), 2);
  assert.equal(hostTier('www.researchgate.net'), 1);
  assert.equal(hostTier('meddean.luc.edu'), 1);
  assert.equal(hostTier('shutterstock.com'), -1);
  assert.equal(hostTier('in.pinterest.com'), -1);
  assert.equal(hostTier('make.classic-fords.co.uk'), -1);
  assert.equal(hostTier('aka.pv-witten-ost.de'), -1);

  const ranked = rankAndFilter([
    { title: 'Spam scraper fluid collection', page: 'https://make.classic-fords.co.uk/p', full: 'https://make.classic-fords.co.uk/a.jpg', thumb: 'https://tse1.mm.bing.net/th?id=1', width: 800, height: 600, source: 'ddg' },
    { title: 'Stock photo pancreas watermark', page: 'https://www.shutterstock.com/p', full: 'https://www.shutterstock.com/a.jpg', thumb: 'https://tse1.mm.bing.net/th?id=2', width: 800, height: 600, source: 'ddg' },
    { title: 'UniProt protein domain diagram', page: 'https://commons.wikimedia.org/wiki/File:UniProt', full: 'https://upload.wikimedia.org/uniprot.png', thumb: 'https://upload.wikimedia.org/uniprot.png', width: 800, height: 600, source: 'commons' },
    { title: 'Random blog acute peripancreatic fluid', page: 'https://myrandomblog.org/post', full: 'https://myrandomblog.org/a.jpg', thumb: 'https://tse1.mm.bing.net/th?id=3', width: 800, height: 600, source: 'ddg' },
    { title: 'Acute peripancreatic fluid collection CT', page: 'https://www.researchgate.net/figure/1', full: 'https://www.researchgate.net/1.png', thumb: 'https://tse1.mm.bing.net/th?id=4', width: 900, height: 700, source: 'ddg' },
    { title: 'The Radiology Assistant: Acute Pancreatitis CT', page: 'https://radiologyassistant.nl/abdomen/pancreas/acute-pancreatitis', full: 'https://radiologyassistant.nl/img/ct1.jpg', thumb: 'https://tse1.mm.bing.net/th?id=5', width: 900, height: 691, source: 'ddg' },
    { title: 'Updated Imaging Nomenclature for Acute Pancreatitis', page: 'https://www.ajronline.org/doi/10.2214/AJR.13.12222', full: 'https://www.ajronline.org/img/1.jpg', thumb: 'https://tse1.mm.bing.net/th?id=6', width: 1038, height: 833, source: 'ddg' },
    { title: 'Imaging of Pancreatic Collections CT', page: 'https://pubs.rsna.org/doi/10.1148/rg.1', full: 'https://pubs.rsna.org/img/1.jpg', thumb: 'https://tse1.mm.bing.net/th?id=7', width: 1200, height: 900, source: 'ddg' },
    { title: 'Tiny icon CT', page: 'https://radiopaedia.org/tiny', full: 'https://radiopaedia.org/tiny.png', thumb: 'https://tse1.mm.bing.net/th?id=8', width: 64, height: 64, source: 'ddg' },
  ], 'acute peripancreatic fluid collection CT', 10);

  assert.equal(ranked.length, 4, 'Should keep 4 trusted images and drop spam/stock/uniprot/tiny/untrusted when >=4 trusted');
  assert.ok(['radiologyassistant.nl', 'ajronline.org', 'pubs.rsna.org'].includes(ranked[0].host), `Expected Tier-1 radiology host first, got ${ranked[0].host}`);
  assert.ok(ranked.every(x => x.trusted === true));
  assert.ok(ranked.some(x => x.host === 'researchgate.net'));

  // 6b. Workers AI /ai endpoint tests
  {
    const noBind = await worker.fetch(new Request('https://w.example/ai', {
      method: 'POST',
      headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: '@cf/google/gemma-3-12b-it', prompt: 'hello' }),
    }), ENV);
    assert.equal(noBind.status, 503);

    let calledModel = '';
    const mockEnv = {
      ...ENV,
      AI: {
        async run(model, payload) {
          calledModel = model;
          assert.ok(Array.isArray(payload.messages) && payload.messages.length === 2);
          return { response: JSON.stringify({ text: 'ok' }) };
        },
      },
    };
    const okAi = await worker.fetch(new Request('https://w.example/ai', {
      method: 'POST',
      headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: '@cf/mistralai/mistral-small-3.1-24b-instruct', prompt: 'Explain PDAC', schema: { type: 'object', properties: { text: { type: 'string' } } } }),
    }), mockEnv);
    assert.equal(okAi.status, 200);
    assert.equal(calledModel, '@cf/mistralai/mistral-small-3.1-24b-instruct');
    const aiBody = await okAi.json();
    assert.equal(JSON.parse(aiBody.text).text, 'ok');

    // Disallowed model falls back to fast non-thinking Mistral Small 3.1
    await worker.fetch(new Request('https://w.example/ai', {
      method: 'POST',
      headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: '@cf/unknown/evil-model', prompt: 'hi' }),
    }), mockEnv);
    assert.equal(calledModel, '@cf/mistralai/mistral-small-3.1-24b-instruct');

    // FREE_AI_SAMPLE_ONLY blocks non-sample PDF requests on free Gemini tier (even with spoofed sample:true)
    const blockedNonSample = await worker.fetch(new Request('https://w.example/ai', {
      method: 'POST',
      headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-3.5-flash-lite', prompt: 'My private unpublished manuscript', sample: true }),
    }), { ...ENV, GEMINI_API_KEY: 'dummy-key', FREE_AI_SAMPLE_ONLY: 'true' });
    assert.equal(blockedNonSample.status, 403);

    // /ai enforces stricter per-IP rate limit (12/min)
    for (let i = 0; i < 12; i += 1) {
      const r = await worker.fetch(new Request('https://w.example/ai', {
        method: 'POST',
        headers: { Origin: ORIGIN, 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.77' },
        body: JSON.stringify({ model: '@cf/google/gemma-3-12b-it', prompt: 'ping ' + i }),
      }), mockEnv);
      assert.equal(r.status, 200);
    }
    const limitedAi = await worker.fetch(new Request('https://w.example/ai', {
      method: 'POST',
      headers: { Origin: ORIGIN, 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.77' },
      body: JSON.stringify({ model: '@cf/google/gemma-3-12b-it', prompt: 'ping 13' }),
    }), mockEnv);
    assert.equal(limitedAi.status, 429);
  }

  // 7. Live end-to-end smoke test (unless --offline)
  if (!process.argv.includes('--offline')) {
    const res = await worker.fetch(new Request(
      'https://w.example/search?q=' + encodeURIComponent('acute peripancreatic fluid collection CT'),
      { headers: { Origin: ORIGIN, 'CF-Connecting-IP': '198.51.100.42' } },
    ), ENV);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), ORIGIN);
    const data = await res.json();
    assert.ok(Array.isArray(data.images) && data.images.length >= 3, `Expected >=3 live images, got ${data.images?.length}`);
    console.log('Live search returned', data.images.length, 'images:', data.images.slice(0, 4).map(x => `${x.host} (trusted=${x.trusted}): ${x.title.slice(0, 45)}`));

    // Verify /img proxy works on first thumbnail
    const imgRes = await worker.fetch(new Request(
      'https://w.example/img?url=' + encodeURIComponent(data.images[0].thumb),
      { headers: { Origin: ORIGIN, 'CF-Connecting-IP': '198.51.100.42' } },
    ), ENV);
    assert.equal(imgRes.status, 200);
    assert.ok((imgRes.headers.get('content-type') || '').startsWith('image/'));
    assert.equal(imgRes.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  }

  console.log('ALL IMAGE WORKER SECURITY, RANKING & LIVE TESTS PASSED');
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
