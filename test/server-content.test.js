// Viewer pages, raw redirect and capability-URL content serving.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  startTestServer, file, viewerData, parseContentSrc, forgeCap, CONTENT_CSP, TOKEN,
} from './helpers/server-harness.js';
import { injectLinkShim, LINK_SHIM, LINK_SHIM_VERSION } from '../src/server/linkshim.js';

const PUBLIC = 'https://artifacts.example.com';
let s;
let cookie;
const png = crypto.randomBytes(300);
const page = '<!doctype html><title>Multi</title><link rel="stylesheet" href="style.css"><script src="js/app.js"></script>';
/** What the server sends for an HTML file: the stored bytes plus the link script. */
const served = (html) => injectLinkShim(Buffer.from(html)).toString();

before(async () => {
  s = await startTestServer({ PUBLIC_URL: PUBLIC });
  const r = await s.request('POST', '/api/login', { bearer: false, json: { secret: TOKEN }, headers: { 'x-sa-csrf': '1' } });
  cookie = r.headers.getSetCookie()[0].split(';')[0];
});
after(() => s.stop());

async function publish(extra = {}, files) {
  const r = await s.publish({
    files: files || [
      file('index.html', page),
      file('style.css', 'body { color: red }'),
      file('js/app.js', 'console.log(1)'),
      file('img/logo.png', png),
      file('sub/index.html', '<p>sub</p>'),
      file('my page.html', '<p>spaces</p>'),
      file('empty.txt', ''),
      file('data.json', '{"a":1}'),
    ],
    ...extra,
  });
  assert.equal(r.status, 201, r.text);
  return r.body.artifact;
}

async function view(id, opts = {}) {
  const r = await s.get(`/a/${id}${opts.query || ''}`, opts);
  return { ...r, data: r.status === 200 ? viewerData(r.text) : null };
}

const expectContentHeaders = (r, what = '') => {
  const h = r.headers.get ? (n) => r.headers.get(n) : (n) => r.headers[n];
  assert.equal(h('content-security-policy'), CONTENT_CSP, what);
  assert.equal(h('access-control-allow-origin'), '*', what);
  assert.equal(h('x-content-type-options'), 'nosniff', what);
  assert.equal(h('referrer-policy'), 'strict-origin-when-cross-origin', what);
  assert.equal(h('x-frame-options') ?? null, null, what);
};

describe('viewer page access', () => {
  test('owner via bearer: full data, k=o, all versions', async () => {
    const a = await publish({ title: 'Owner view', description: 'desc', icon: 'chart' });
    await s.update(a.id, { label: 'second', files: [file('style.css', 'v2')] });
    const r = await view(a.id);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /^text\/html; charset=utf-8/);
    assert.equal(r.headers.get('cache-control'), 'no-store, no-transform');
    const d = r.data;
    assert.equal(d.isOwner, true);
    assert.deepEqual(Object.keys(d.artifact).sort(), ['capabilities', 'createdAt', 'description', 'hasPasscode', 'icon', 'id', 'latest', 'title',
      'updatedAt', 'versionCount', 'visibility']);
    assert.equal(d.artifact.title, 'Owner view');
    assert.equal(d.artifact.latest, 2);
    assert.equal(d.artifact.versionCount, 2);
    assert.deepEqual(d.versions.map((v) => [v.version, v.label]), [[1, ''], [2, 'second']]);
    assert.deepEqual(Object.keys(d.versions[0]).sort(), ['createdAt', 'label', 'size', 'version']);
    assert.equal(d.version.version, 2);
    assert.equal(d.version.entry, 'index.html');
    assert.equal(d.rawUrl, `/a/${a.id}/raw?v=2`);
    assert.equal(d.shareUrl, `${PUBLIC}/a/${a.id}`);
    const c = parseContentSrc(d.contentSrc);
    assert.equal(c.id, a.id);
    assert.equal(c.version, 2);
    assert.equal(c.path, 'index.html');
    assert.match(c.cap, /^\d+\.o\.[A-Za-z0-9_-]{32}$/);
    assert.ok(d.contentSrc.startsWith('/c/'), 'relative when CONTENT_URL is unset');
    const exp = Number(c.cap.split('.')[0]);
    assert.equal(exp % 3600, 0);
    const now = Math.floor(Date.now() / 1000);
    assert.ok(exp > now + 24 * 3600 - 1 && exp <= now + 25 * 3600);

    const v1 = await view(a.id, { query: '?v=1' });
    assert.equal(v1.data.version.version, 1);
    assert.equal(parseContentSrc(v1.data.contentSrc).version, 1);
    assert.equal(v1.data.rawUrl, `/a/${a.id}/raw?v=1`);
    for (const q of ['?v=3', '?v=0', '?v=abc', '?v=-1']) {
      const bad = await s.get(`/a/${a.id}${q}`);
      assert.equal(bad.status, 404, q);
      assert.match(bad.headers.get('content-type'), /^text\/html/);
    }
  });

  test('owner via login cookie', async () => {
    const a = await publish();
    const r = await view(a.id, { bearer: false, headers: { cookie } });
    assert.equal(r.status, 200);
    assert.equal(r.data.isOwner, true);
  });

  test('private + non-owner → 302 login; link viewer → latest only, k=v, ?v ignored', async () => {
    const a = await publish();
    await s.update(a.id, { files: [file('style.css', 'v2')] });
    let r = await s.get(`/a/${a.id}`, { bearer: false });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), `/login?next=%2Fa%2F${a.id}`);

    await s.patch(a.id, { visibility: 'link' });
    r = await view(a.id, { bearer: false, query: '?v=1' });
    assert.equal(r.status, 200);
    const d = r.data;
    assert.equal(d.isOwner, false);
    assert.equal(d.version.version, 2, '?v= is ignored for non-owners');
    assert.deepEqual(d.versions.map((v) => v.version), [2], 'no version history for viewers');
    assert.equal(d.rawUrl, `/a/${a.id}/raw`);
    assert.equal(d.shareUrl, `${PUBLIC}/a/${a.id}`);
    const c = parseContentSrc(d.contentSrc);
    assert.match(c.cap, /^\d+\.v\./);
    const content = await s.get(d.contentSrc, { bearer: false });
    assert.equal(content.status, 200);
    assert.equal(content.text, served(page));
  });

  test('unknown ids: non-owner → login redirect, owner → 404; malformed → 404; trailing slash → 301', async () => {
    const unknown = 'u'.repeat(24);
    let r = await s.get(`/a/${unknown}`, { bearer: false });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), `/login?next=%2Fa%2F${unknown}`);
    r = await s.get(`/a/${unknown}`);
    assert.equal(r.status, 404);
    assert.match(r.headers.get('content-type'), /^text\/html/);
    r = await s.get('/a/NOT_AN_ID', { bearer: false });
    assert.equal(r.status, 404);
    const a = await publish();
    r = await s.get(`/a/${a.id}/?v=1`);
    assert.equal(r.status, 301);
    assert.equal(r.headers.get('location'), `/a/${a.id}?v=1`);
  });

  test('/a/<id>/raw redirects to a fresh content URL of the entry', async () => {
    const a = await publish({ entry: 'my page.html' });
    let r = await s.get(`/a/${a.id}/raw`);
    assert.equal(r.status, 302);
    const loc = r.headers.get('location');
    const c = parseContentSrc(loc);
    assert.equal(c.path, 'my%20page.html');
    assert.match(c.cap, /\.o\./);
    const content = await s.get(loc, { bearer: false });
    assert.equal(content.text, served('<p>spaces</p>'));

    await s.update(a.id, { files: [file('my page.html', '<p>v2</p>')] });
    r = await s.get(`/a/${a.id}/raw?v=1`);
    assert.equal(parseContentSrc(r.headers.get('location')).version, 1);
    r = await s.get(`/a/${a.id}/raw?v=7`);
    assert.equal(r.status, 404);

    r = await s.get(`/a/${a.id}/raw`, { bearer: false });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), `/login?next=%2Fa%2F${a.id}%2Fraw`);
    await s.patch(a.id, { visibility: 'link' });
    r = await s.get(`/a/${a.id}/raw?v=1`, { bearer: false });
    const vc = parseContentSrc(r.headers.get('location'));
    assert.equal(vc.version, 2);
    assert.match(vc.cap, /\.v\./);
  });
});

describe('content serving', () => {
  let a;
  let prefix;
  before(async () => {
    a = await publish();
    prefix = parseContentSrc((await view(a.id)).data.contentSrc).prefix;
  });

  test('multi-file artifacts: relative assets with their types', async () => {
    const expected = [
      ['index.html', page, 'text/html; charset=utf-8'],
      ['style.css', 'body { color: red }', 'text/css; charset=utf-8'],
      ['js/app.js', 'console.log(1)', 'text/javascript; charset=utf-8'],
      ['data.json', '{"a":1}', 'application/json; charset=utf-8'],
      ['my%20page.html', '<p>spaces</p>', 'text/html; charset=utf-8'],
      ['empty.txt', '', 'text/plain; charset=utf-8'],
    ];
    for (const [p, body, type] of expected) {
      const r = await s.get(prefix + p, { bearer: false });
      assert.equal(r.status, 200, p);
      assert.equal(r.text, type.startsWith('text/html') ? served(body) : body, p);
      assert.equal(r.headers.get('content-type'), type, p);
      expectContentHeaders(r, p);
    }
    const img = await fetch(s.base + prefix + 'img/logo.png');
    assert.equal(img.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await img.arrayBuffer()), png);
    // A relative URL inside index.html resolves under the same capability prefix.
    const resolved = new URL('style.css', s.base + prefix + 'index.html');
    assert.equal(resolved.pathname, `${prefix}style.css`);
  });

  test('directory index, bare capability redirect, exact matching', async () => {
    let r = await s.get(prefix, { bearer: false });
    assert.equal(r.status, 200);
    assert.equal(r.text, served(page));
    r = await s.get(`${prefix}sub/`, { bearer: false });
    assert.equal(r.text, served('<p>sub</p>'));
    r = await s.get(prefix.slice(0, -1), { bearer: false });
    assert.equal(r.status, 301);
    assert.equal(r.headers.get('location'), prefix);
    expectContentHeaders(r, 'redirect');
    for (const p of ['sub', 'missing.html', 'Style.css', 'js', 'js/', '_sa', '_sa/', '_sa/other.js', 'index.html/', 'style.css/x']) {
      r = await s.get(prefix + p, { bearer: false });
      assert.equal(r.status, 404, p);
      expectContentHeaders(r, `404 ${p}`);
    }
  });

  test('path traversal and encoding tricks never escape the manifest', async () => {
    const attempts = [
      '../../../meta.json', '..%2f..%2fmeta.json', '%2e%2e/%2e%2e/meta.json', '%2E%2E%2F%2E%2E%2Fmeta.json',
      'sub/../style.css', 'sub/%2e%2e/style.css', './style.css', '%2e/style.css', 'sub%2Findex.html', 'js%2fapp.js',
      'js%5capp.js', 'style.css%00', '%00', 'style%2ecss/..', '%', '%zz', 'img/..%5c..%5cmeta.json', 'blobs/' + 'a'.repeat(64),
      `../../../blobs/${crypto.createHash('sha256').update(page).digest('hex')}`,
    ];
    for (const p of attempts) {
      const r = await s.raw({ path: prefix + p });
      assert.equal(r.status, 404, p);
      assert.ok(!r.body.toString().includes('"versions"'), p);
      assert.equal(r.headers['content-security-policy'], CONTENT_CSP, p);
    }
    // Traversal out of the capability prefix itself.
    for (const p of [`/c/${a.id}/1/../../api/artifacts`, `/c/${a.id}/../${a.id}/1/x/index.html`, `/c/../api/artifacts`,
      `/c/${a.id}/%2e%2e/1/x/index.html`]) {
      const r = await s.raw({ path: p, headers: { authorization: `Bearer ${TOKEN}` } });
      assert.ok(r.status === 404 || r.status === 403, `${p} → ${r.status}`);
      assert.ok(!r.body.toString().includes('"artifacts"'), p);
    }
  });

  test('headers: caching, ETag/304, HEAD, OPTIONS preflight', async () => {
    const f = a.versions[0].files.find((x) => x.path === 'style.css');
    let r = await s.get(`${prefix}style.css`, { bearer: false });
    expectContentHeaders(r);
    assert.equal(r.headers.get('cache-control'), 'private, max-age=3600', 'non-HTML stays compressible at the edge');
    assert.equal(r.headers.get('etag'), `"${f.sha256}"`);
    const h = await s.get(`${prefix}index.html`, { bearer: false });
    assert.equal(h.status, 200);
    assert.equal(h.headers.get('cache-control'), 'private, max-age=3600, no-transform', 'proxies must not rewrite artifact HTML');
    assert.equal(r.headers.get('accept-ranges'), 'bytes');
    assert.equal(r.headers.get('content-length'), String(f.size));

    for (const inm of [`"${f.sha256}"`, `W/"${f.sha256}"`, `"other", "${f.sha256}"`, '*']) {
      r = await s.get(`${prefix}style.css`, { bearer: false, headers: { 'if-none-match': inm } });
      assert.equal(r.status, 304, inm);
      assert.equal(r.text, '');
      assert.equal(r.headers.get('etag'), `"${f.sha256}"`);
      expectContentHeaders(r, '304');
    }
    r = await s.get(`${prefix}style.css`, { bearer: false, headers: { 'if-none-match': '"nope"' } });
    assert.equal(r.status, 200);

    r = await s.request('HEAD', `${prefix}style.css`, { bearer: false });
    assert.equal(r.status, 200);
    assert.equal(r.text, '');
    assert.equal(r.headers.get('content-length'), String(f.size));
    assert.equal(r.headers.get('content-type'), 'text/css; charset=utf-8');
    expectContentHeaders(r, 'HEAD');

    r = await s.request('OPTIONS', `${prefix}_sa/db/x`, {
      bearer: false, headers: { origin: 'null', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
    });
    assert.equal(r.status, 204);
    assert.equal(r.headers.get('access-control-allow-methods'), 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS');
    assert.equal(r.headers.get('access-control-allow-headers'), 'content-type');
    assert.equal(r.headers.get('access-control-max-age'), '600');
    expectContentHeaders(r, 'OPTIONS');

    r = await s.request('POST', `${prefix}style.css`, { bearer: false, body: 'x', headers: { 'content-type': 'text/plain' } });
    assert.equal(r.status, 405);
    expectContentHeaders(r, '405');
  });

  test('Range: single ranges 206, unsatisfiable 416, multi/invalid ignored', async () => {
    const body = 'body { color: red }'; // 19 bytes
    const size = Buffer.byteLength(body);
    const cases = [
      ['bytes=0-3', 206, 'body', 'bytes 0-3/19'],
      ['bytes=5-', 206, body.slice(5), `bytes 5-18/${size}`],
      ['bytes=-3', 206, 'ed}'.replace('ed}', body.slice(-3)), `bytes 16-18/${size}`],
      ['bytes=10-1000', 206, body.slice(10), `bytes 10-18/${size}`],
      ['bytes=-1000', 206, body, `bytes 0-18/${size}`],
      ['bytes = 1-1', 206, 'o', `bytes 1-1/${size}`],
      ['bytes=19-', 416, null, `bytes */${size}`],
      ['bytes=100-200', 416, null, `bytes */${size}`],
      ['bytes=-0', 416, null, `bytes */${size}`],
      ['bytes=0-1,3-4', 200, body, null],
      ['bytes=5-2', 200, body, null],
      ['items=0-1', 200, body, null],
      ['bytes=abc', 200, body, null],
      ['bytes=-', 200, body, null],
    ];
    for (const [range, status, text, contentRange] of cases) {
      const r = await s.get(`${prefix}style.css`, { bearer: false, headers: { range } });
      assert.equal(r.status, status, range);
      if (text !== null) assert.equal(r.text, text, range);
      assert.equal(r.headers.get('content-range'), contentRange, range);
      if (status === 206) assert.equal(r.headers.get('content-length'), String(Buffer.byteLength(text)), range);
      expectContentHeaders(r, range);
    }
    const etag = `"${a.versions[0].files.find((x) => x.path === 'style.css').sha256}"`;
    let r = await s.get(`${prefix}style.css`, { bearer: false, headers: { range: 'bytes=0-3', 'if-range': etag } });
    assert.equal(r.status, 206);
    r = await s.get(`${prefix}style.css`, { bearer: false, headers: { range: 'bytes=0-3', 'if-range': '"stale"' } });
    assert.equal(r.status, 200);
    r = await s.get(`${prefix}empty.txt`, { bearer: false, headers: { range: 'bytes=0-' } });
    assert.equal(r.status, 416);
    r = await s.request('HEAD', `${prefix}style.css`, { bearer: false, headers: { range: 'bytes=0-3' } });
    assert.equal(r.status, 206);
    assert.equal(r.headers.get('content-length'), '4');
    const img = await fetch(s.base + prefix + 'img/logo.png', { headers: { range: 'bytes=100-199' } });
    assert.equal(img.status, 206);
    assert.deepEqual(Buffer.from(await img.arrayBuffer()), png.subarray(100, 200));
  });
});

test('multi-megabyte files stream correctly (full, ranged, download API)', async () => {
  const big = crypto.randomBytes(3 * 1024 * 1024 + 123);
  const a = await publish({}, [file('index.html', 'x'), file('big.bin', big)]);
  const prefix = parseContentSrc((await view(a.id)).data.contentSrc).prefix;
  let res = await fetch(s.base + prefix + 'big.bin');
  assert.equal(res.headers.get('content-length'), String(big.length));
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), big);
  res = await fetch(s.base + prefix + 'big.bin', { headers: { range: 'bytes=1000000-2000000' } });
  assert.equal(res.status, 206);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), big.subarray(1000000, 2000001));
  res = await fetch(`${s.base}/api/artifacts/${a.id}/files/big.bin`, { headers: s.auth });
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), big);
});

describe('capability tokens', () => {
  test('expired, forged, other-version, wrong-kind and malformed tokens → 403 expired page', async () => {
    const a = await publish();
    await s.update(a.id, { files: [file('style.css', 'v2')] });
    const good = parseContentSrc((await view(a.id)).data.contentSrc);
    assert.equal((await s.get(`${good.prefix}index.html`, { bearer: false })).status, 200);
    const nowSec = Math.floor(Date.now() / 1000);
    const future = Math.ceil((nowSec + 7200) / 3600) * 3600;
    const v1cap = forgeCap({ id: a.id, version: 1, exp: future, k: 'o', epoch: 1 });
    const bad = [
      [`/c/${a.id}/2/${forgeCap({ id: a.id, version: 2, exp: nowSec - 1, k: 'o', epoch: 1 })}/index.html`, 'expired'],
      [`/c/${a.id}/2/${forgeCap({ id: a.id, version: 2, exp: future, k: 'o', epoch: 1, token: 'another-admin-token-xxxxxxxxx' })}/index.html`, 'other key'],
      [`/c/${a.id}/2/${v1cap}/index.html`, 'token of version 1 used for version 2'],
      [`/c/${a.id}/2/${good.cap.replace('.o.', '.v.')}/index.html`, 'kind swapped'],
      [`/c/${a.id}/2/${forgeCap({ id: a.id, version: 2, exp: future, k: 'o', epoch: 2 })}/index.html`, 'wrong epoch'],
      [`/c/${a.id}/2/${forgeCap({ id: a.id, version: 2, exp: future, k: 'v', epoch: 1 })}/index.html`, 'viewer token for a private artifact'],
      [`/c/${a.id}/2/${good.cap.slice(0, -1)}${good.cap.endsWith('A') ? 'B' : 'A'}/index.html`, 'tampered signature'],
      [`/c/${a.id}/2/${good.cap.split('.')[0] - 3600}.o.${good.cap.split('.')[2]}/index.html`, 'tampered exp'],
      [`/c/${a.id}/2/garbage/index.html`, 'malformed'],
      [`/c/${a.id}/9/${good.cap}/index.html`, 'missing version'],
      [`/c/${'n'.repeat(24)}/2/${good.cap}/index.html`, 'unknown artifact'],
    ];
    for (const [p, why] of bad) {
      const r = await s.get(p, { bearer: false });
      assert.equal(r.status, 403, why);
      assert.match(r.text, /This link has expired/, why);
      assert.match(r.headers.get('content-type'), /^text\/html/, why);
      assert.equal(r.headers.get('cache-control'), 'no-store, no-transform', why);
      expectContentHeaders(r, why);
    }
    const r = await s.get(`/c/${a.id}/1/${v1cap}/index.html`, { bearer: false });
    assert.equal(r.status, 200, 'the forged-but-valid v1 token works for v1');
    const html403 = await s.get(bad[0][0], { bearer: false });
    assert.match(html403.text, new RegExp(`href="/a/${a.id}"`));
    for (const p of [`/c/${a.id}`, `/c/${a.id}/2`, `/c/BAD/2/${good.cap}/index.html`, `/c/${a.id}/x/${good.cap}/index.html`]) {
      const r2 = await s.get(p, { bearer: false });
      assert.equal(r2.status, 404, p);
    }
  });

  test('link → private and revokeLinks invalidate old content URLs (epoch)', async () => {
    const a = await publish({ visibility: 'link' });
    const ownerSrc = (await view(a.id)).data.contentSrc;
    const viewerSrc = (await view(a.id, { bearer: false })).data.contentSrc;
    assert.equal((await s.get(viewerSrc, { bearer: false })).status, 200);

    await s.patch(a.id, { visibility: 'private' });
    assert.equal((await s.get(ownerSrc, { bearer: false })).status, 403);
    assert.equal((await s.get(viewerSrc, { bearer: false })).status, 403);
    assert.equal((await s.get(`/a/${a.id}`, { bearer: false })).status, 302);
    const fresh = (await view(a.id)).data.contentSrc;
    assert.equal((await s.get(fresh, { bearer: false })).status, 200);

    await s.patch(a.id, { visibility: 'link' });
    assert.equal((await s.get(viewerSrc, { bearer: false })).status, 403, 'stays invalid after re-sharing');
    const viewer2 = (await view(a.id, { bearer: false })).data.contentSrc;
    assert.equal((await s.get(viewer2, { bearer: false })).status, 200);
    await s.patch(a.id, { revokeLinks: true });
    assert.equal((await s.get(viewer2, { bearer: false })).status, 403);
    assert.equal((await s.get(fresh, { bearer: false })).status, 403);
    const viewer3 = (await view(a.id, { bearer: false })).data.contentSrc;
    assert.equal((await s.get(viewer3, { bearer: false })).status, 200, 'still shared: new links work');
  });

  test('deleted artifacts stop serving immediately', async () => {
    const a = await publish();
    const src = (await view(a.id)).data.contentSrc;
    assert.equal((await s.get(src, { bearer: false })).status, 200);
    await s.request('DELETE', `/api/artifacts/${a.id}`);
    assert.equal((await s.get(src, { bearer: false })).status, 403);
  });

  test('no other route returns artifact bytes with their real type', async () => {
    const a = await publish({ visibility: 'link' }, [file('index.html', '<script>/*marker-xyz*/</script>')]);
    const probes = [`/a/${a.id}`, `/a/${a.id}/index.html`, `/assets/index.html`, `/artifacts/${a.id}/index.html`,
      `/api/artifacts/${a.id}/index.html`, `/a/${a.id}/raw/index.html`];
    for (const p of probes) {
      const r = await s.get(p);
      assert.ok(!r.text.includes('marker-xyz') || p === `/a/${a.id}`, p);
    }
    const viewerPage = await s.get(`/a/${a.id}`);
    assert.ok(!viewerPage.text.includes('marker-xyz'), 'viewer page embeds via iframe only');
  });
});

describe('CONTENT_URL', () => {
  test('content URLs become absolute on the content origin', async () => {
    const other = await startTestServer({ PUBLIC_URL: PUBLIC, CONTENT_URL: 'https://usercontent.example.net' });
    try {
      const r = await other.publish({ files: [file('index.html', 'x')] });
      const id = r.body.artifact.id;
      const v = await other.get(`/a/${id}`);
      const d = viewerData(v.text);
      assert.ok(d.contentSrc.startsWith(`https://usercontent.example.net/c/${id}/1/`), d.contentSrc);
      const raw = await other.get(`/a/${id}/raw`);
      assert.ok(raw.headers.get('location').startsWith('https://usercontent.example.net/c/'));
      const local = parseContentSrc(d.contentSrc);
      const content = await other.get(local.prefix + 'index.html', { bearer: false });
      assert.equal(content.text, served('x'));
      const expired = await other.get(`/c/${id}/1/garbage/index.html`, { bearer: false });
      assert.match(expired.text, new RegExp(`href="${PUBLIC}/a/${id}"`));
    } finally {
      await other.stop();
    }
  });
});

describe('link script in served HTML', () => {
  let a;
  let prefix;
  const html = '<!doctype html><html lang="vi"><head><meta charset="utf-8"><title>Links</title></head>' +
    '<body><a href="https://jira.example/browse/X-1">Jira</a></body></html>';
  before(async () => {
    a = await publish({}, [file('index.html', html), file('style.css', 'a{}')]);
    prefix = parseContentSrc((await view(a.id)).data.contentSrc).prefix;
  });

  test('inserted right after <head>; stored bytes, ETag and non-HTML files are otherwise untouched', async () => {
    const r = await s.get(`${prefix}index.html`, { bearer: false });
    assert.equal(r.status, 200);
    const at = html.indexOf('<head>') + '<head>'.length;
    assert.equal(r.text, html.slice(0, at) + LINK_SHIM.toString() + html.slice(at));
    assert.equal(r.headers.get('content-length'), String(Buffer.byteLength(html) + LINK_SHIM.length));
    const sha = a.versions[0].files.find((f) => f.path === 'index.html').sha256;
    assert.equal(r.headers.get('etag'), `"${sha}-${LINK_SHIM_VERSION}"`);
    expectContentHeaders(r);
    const css = await s.get(`${prefix}style.css`, { bearer: false });
    assert.equal(css.text, 'a{}');
    // The owner API and the CLI's `read` get the file exactly as published.
    const raw = await s.get(`/api/artifacts/${a.id}/files/index.html`);
    assert.equal(raw.status, 200);
    assert.equal(raw.text, html);
  });

  test('304, HEAD and Range work on the served bytes', async () => {
    const full = served(html);
    const first = await s.get(`${prefix}index.html`, { bearer: false });
    const etag = first.headers.get('etag');
    let r = await s.get(`${prefix}index.html`, { bearer: false, headers: { 'if-none-match': etag } });
    assert.equal(r.status, 304);
    r = await s.get(`${prefix}index.html`, { bearer: false, headers: { 'if-none-match': `"${a.versions[0].files.find((f) => f.path === 'index.html').sha256}"` } });
    assert.equal(r.status, 200, 'the stored file\'s ETag no longer matches');
    r = await s.request('HEAD', `${prefix}index.html`, { bearer: false });
    assert.equal(r.status, 200);
    assert.equal(r.text, '');
    assert.equal(r.headers.get('content-length'), String(Buffer.byteLength(full)));
    r = await s.get(`${prefix}index.html`, { bearer: false, headers: { range: 'bytes=0-14' } });
    assert.equal(r.status, 206);
    assert.equal(r.text, full.slice(0, 15));
    assert.equal(r.headers.get('content-range'), `bytes 0-14/${Buffer.byteLength(full)}`);
    r = await s.get(`${prefix}index.html`, { bearer: false, headers: { range: 'bytes=-6', 'if-range': etag } });
    assert.equal(r.status, 206);
    assert.equal(r.text, '</html>'.slice(1));
    r = await s.get(`${prefix}index.html`, { bearer: false, headers: { range: `bytes=${Buffer.byteLength(full)}-` } });
    assert.equal(r.status, 416);
  });
});

describe('link preview card (/a/<id>/og.png)', () => {
  const pngSize = (buf) => [buf.readUInt32BE(16), buf.readUInt32BE(20)];
  const getPng = async (p, opts = {}) => {
    const res = await fetch(s.base + p, { headers: opts.bearer === false ? (opts.headers || {}) : { authorization: `Bearer ${TOKEN}`, ...(opts.headers || {}) }, method: opts.method || 'GET' });
    return { status: res.status, headers: res.headers, body: Buffer.from(await res.arrayBuffer()) };
  };

  test('owner gets a 1200×630 PNG with ETag, 304 and HEAD; others only while shared by link', async () => {
    const a = await publish({ title: 'Phương án đổi CIDR', description: 'Ghi chú' }, [file('index.html', page)]);
    let r = await getPng(`/a/${a.id}/og.png`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'image/png');
    assert.equal(r.headers.get('cache-control'), 'private, max-age=3600');
    assert.deepEqual([...r.body.subarray(1, 4)], [0x50, 0x4e, 0x47]);
    assert.deepEqual(pngSize(r.body), [1200, 630]);
    const etag = r.headers.get('etag');
    assert.match(etag, /^"og-[\w-]{16}"$/);
    r = await getPng(`/a/${a.id}/og.png`, { headers: { 'if-none-match': etag } });
    assert.equal(r.status, 304);
    r = await getPng(`/a/${a.id}/og.png`, { method: 'HEAD' });
    assert.equal(r.status, 200);
    assert.equal(r.body.length, 0);
    assert.equal((await getPng(`/a/${a.id}/og.png`, { method: 'POST' })).status, 405);

    assert.equal((await getPng(`/a/${a.id}/og.png`, { bearer: false })).status, 404, 'private: no card, no title for crawlers');
    await s.patch(a.id, { visibility: 'link' });
    r = await getPng(`/a/${a.id}/og.png`, { bearer: false });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('etag'), etag);
    await s.patch(a.id, { visibility: 'private' });
    assert.equal((await getPng(`/a/${a.id}/og.png`, { bearer: false })).status, 404);
    assert.equal((await getPng(`/a/${'z'.repeat(24)}/og.png`)).status, 404);
  });

  test('viewer page carries Open Graph and Twitter tags; the image URL changes with the card', async () => {
    const a = await publish({ title: 'Card "test" <b>', description: 'About & more' }, [file('index.html', page), file('a.css', 'x')]);
    let v = await view(a.id);
    const image = v.data.preview.image;
    assert.match(image, new RegExp(`^${PUBLIC}/a/${a.id}/og\\.png\\?v=[\\w-]{16}$`));
    assert.match(v.data.preview.details, /^Updated \d{1,2} [A-Z][a-z]{2} \d{4}, \d{2}:\d{2} .+ · Version 1 · 2 files$/);
    assert.ok(v.text.includes(`<meta property="og:image" content="${image}">`));
    assert.ok(v.text.includes('<meta property="og:title" content="Card &quot;test&quot; &lt;b&gt;">'));
    assert.ok(v.text.includes('<meta property="og:description" content="About &amp; more">'));
    assert.ok(v.text.includes(`<meta property="og:url" content="${PUBLIC}/a/${a.id}">`));
    assert.ok(v.text.includes('<meta name="twitter:card" content="summary_large_image">'));
    assert.ok(v.text.includes('<meta property="og:image:width" content="1200">'));

    await s.patch(a.id, { visibility: 'link' });
    const anon = await view(a.id, { bearer: false });
    assert.equal(anon.status, 200);
    assert.ok(anon.text.includes(`<meta property="og:image" content="${image}">`), 'link viewers (and crawlers) get the same tags');

    await s.patch(a.id, { title: 'Renamed card' });
    v = await view(a.id);
    assert.notEqual(v.data.preview.image, image, 'new title, new image URL');
    assert.ok(v.text.includes('<meta property="og:title" content="Renamed card">'));
  });
});
