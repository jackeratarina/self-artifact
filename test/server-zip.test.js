// GET|HEAD /api/artifacts/<id>/zip: owner only, ?version=, headers, archive contents identical to
// the published files, and every failure before the first byte is an ordinary JSON error.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { startTestServer, file, TOKEN } from './helpers/server-harness.js';
import { readZip } from './helpers/zip-reader.js';

const PUBLIC = 'https://artifacts.example.com';
const TITLE = 'Đề xuất và kế hoạch Q4';
const SLUG = 'de-xuat-va-ke-hoach-q4';
let s;
let cookie;
const errors = []; // error and warning log lines
const png = crypto.randomBytes(5000);
const v1Files = {
  'index.html': `<!doctype html><title>${TITLE}</title><p>v1</p>`,
  'css/app.css': 'p { color: red }',
  'img/logo.png': png,
  'old.txt': 'removed in v2',
};
const v2Uploads = {
  'css/app.css': 'p { color: blue }\n'.repeat(200),
  'ảnh/đẹp.txt': 'xin chào',
  'empty.txt': '',
};

before(async () => {
  s = await startTestServer({ PUBLIC_URL: PUBLIC }, { log: (line, level) => { if (level !== 'info') errors.push(line); } });
  const r = await s.request('POST', '/api/login', { bearer: false, json: { secret: TOKEN }, headers: { 'x-sa-csrf': '1' } });
  cookie = r.headers.getSetCookie()[0].split(';')[0];
});
after(() => s.stop());

const bearer = { authorization: `Bearer ${TOKEN}` };
const files = (map) => Object.entries(map).map(([p, content]) => file(p, content));

async function publish(map, extra = {}) {
  const r = await s.publish({ files: files(map), ...extra });
  assert.equal(r.status, 201, r.text);
  return r.body.artifact;
}

/** v1 = v1Files; v2 = merge of v2Uploads, without old.txt. */
async function publishTwoVersions() {
  const a = await publish(v1Files);
  const r = await s.update(a.id, { files: files(v2Uploads), remove: ['old.txt'] });
  assert.equal(r.status, 200, r.text);
  return r.body.artifact;
}

async function getZip(id, { query = '', method = 'GET', headers = bearer } = {}) {
  const res = await fetch(`${s.base}/api/artifacts/${id}/zip${query}`, { method, headers });
  const body = Buffer.from(await res.arrayBuffer());
  const isJson = (res.headers.get('content-type') || '').startsWith('application/json') && body.length > 0;
  const json = isJson ? JSON.parse(body.toString()) : null;
  return { status: res.status, headers: res.headers, body, json };
}

async function waitFor(check, what) {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(check(), what);
}

describe('archive', () => {
  test('owner bearer: the latest version, every file byte-identical under <slug>-v<N>/, in the version\'s order', async () => {
    const a = await publishTwoVersions();
    const r = await getZip(a.id);
    assert.equal(r.status, 200);
    const entries = readZip(r.body);
    const latest = a.versions.at(-1);
    assert.deepEqual(entries.map((e) => e.name), latest.files.map((f) => `${SLUG}-v2/${f.path}`));
    const expected = { ...v1Files, ...v2Uploads };
    delete expected['old.txt'];
    assert.equal(entries.length, Object.keys(expected).length);
    for (const e of entries) {
      const p = e.name.slice(`${SLUG}-v2/`.length);
      assert.deepEqual(e.content, Buffer.from(expected[p]), p);
      // The bytes the file API returns, as a second opinion.
      const raw = await fetch(`${s.base}/api/artifacts/${a.id}/files/${p.split('/').map(encodeURIComponent).join('/')}?version=2`, { headers: bearer });
      assert.deepEqual(e.content, Buffer.from(await raw.arrayBuffer()), p);
    }
    const byName = Object.fromEntries(entries.map((e) => [e.name.slice(`${SLUG}-v2/`.length), e]));
    assert.equal(byName['img/logo.png'].method, 0, 'PNG is stored');
    assert.equal(byName['css/app.css'].method, 8, 'repetitive CSS is deflated');
    assert.equal(byName['ảnh/đẹp.txt'].flags & 0x0800, 0x0800, 'UTF-8 names');
    const mtime = Math.floor(Date.parse(latest.createdAt) / 1000);
    for (const e of entries) assert.equal(e.extra[0x5455].readUInt32LE(1), mtime, `${e.name}: modified when v2 was published`);
  });

  test('headers: application/zip, attachment with filename and filename*, no-store, nosniff, CSP sandbox, no length', async () => {
    const a = await publish({ 'index.html': 'x' }, { title: TITLE });
    for (const method of ['GET', 'HEAD']) {
      const r = await getZip(a.id, { method });
      assert.equal(r.status, 200, method);
      assert.equal(r.headers.get('content-type'), 'application/zip');
      assert.equal(r.headers.get('content-disposition'), `attachment; filename="${SLUG}-v1.zip"; filename*=UTF-8''${SLUG}-v1.zip`);
      assert.equal(r.headers.get('cache-control'), 'no-store');
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(r.headers.get('content-security-policy'), 'sandbox');
      assert.equal(r.headers.get('content-length'), null, `${method}: the length is not known up front`);
      if (method === 'HEAD') assert.equal(r.body.length, 0, 'HEAD sends headers only');
      else assert.equal(readZip(r.body).length, 1);
    }
  });

  test('titles without anything ASCII fall back to "artifact"', async () => {
    const a = await publish({ 'index.html': 'x' }, { title: '日本語' });
    const r = await getZip(a.id);
    assert.match(r.headers.get('content-disposition'), /^attachment; filename="artifact-v1\.zip";/);
    assert.equal(readZip(r.body)[0].name, 'artifact-v1/index.html');
  });

  test('multi-megabyte files stream through intact', async () => {
    const text = Buffer.from('lorem ipsum dolor sit amet '.repeat(150_000)); // ~4 MB
    const noise = crypto.randomBytes(4 * 1024 * 1024);
    const a = await publish({ 'index.html': 'x', 'big.txt': text, 'noise.bin': noise });
    const entries = readZip((await getZip(a.id)).body);
    assert.deepEqual(entries.map((e) => [e.name.split('/').pop(), e.method]), [['big.txt', 8], ['index.html', 0], ['noise.bin', 0]]);
    assert.deepEqual(entries[0].content, text);
    assert.deepEqual(entries[2].content, noise);
  });
});

describe('access', () => {
  test('owner cookie works for a plain GET (no CSRF header needed, like a download link)', async () => {
    const a = await publish({ 'index.html': 'x' }, { title: TITLE });
    const r = await getZip(a.id, { headers: { cookie } });
    assert.equal(r.status, 200);
    assert.equal(readZip(r.body)[0].name, `${SLUG}-v1/index.html`);
    assert.equal((await getZip(a.id, { method: 'HEAD', headers: { cookie } })).status, 200);
  });

  test('anonymous, link viewers and wrong tokens are refused', async () => {
    const a = await publish({ 'index.html': 'x' }, { visibility: 'link' });
    const page = await fetch(`${s.base}/a/${a.id}`);
    assert.equal(page.status, 200, 'anyone with the link can view it');
    for (const [headers, message] of [[{}, 'authentication required'], [{ authorization: 'Bearer not-the-token-0123456789abcdef' }, 'invalid token']]) {
      for (const method of ['GET', 'HEAD']) {
        const r = await getZip(a.id, { method, headers });
        assert.equal(r.status, 401, `${method} ${message}`);
        assert.equal(r.headers.get('www-authenticate'), 'Bearer realm="self-artifact"');
        if (method === 'GET') assert.deepEqual(r.json, { error: 'unauthorized', message });
      }
    }
    await s.patch(a.id, { passcode: 'open-sesame-42' });
    assert.equal((await getZip(a.id, { headers: {} })).status, 401, 'a passcode changes nothing: the API is owner-only');
    assert.equal((await getZip('u'.repeat(24), { headers: {} })).status, 401, 'nothing is revealed about unknown ids');
  });

  test('only GET and HEAD', async () => {
    const a = await publish({ 'index.html': 'x' });
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const r = await getZip(a.id, { method });
      assert.equal(r.status, 405, method);
      assert.equal(r.headers.get('allow'), 'GET, HEAD');
    }
  });
});

describe('versions and errors', () => {
  test('?version=N picks the version; empty or missing means the latest', async () => {
    const a = await publishTwoVersions();
    const v1 = await getZip(a.id, { query: '?version=1' });
    assert.equal(v1.status, 200);
    assert.match(v1.headers.get('content-disposition'), new RegExp(`filename="${SLUG}-v1\\.zip"`));
    const entries = readZip(v1.body);
    assert.deepEqual(entries.map((e) => e.name), a.versions[0].files.map((f) => `${SLUG}-v1/${f.path}`));
    assert.equal(entries.find((e) => e.name.endsWith('/css/app.css')).content.toString(), 'p { color: red }');
    assert.ok(entries.some((e) => e.name.endsWith('/old.txt')));
    for (const query of ['', '?version=', '?version=2']) {
      const r = await getZip(a.id, { query });
      assert.match(r.headers.get('content-disposition'), new RegExp(`filename="${SLUG}-v2\\.zip"`), query);
    }
  });

  test('a bad version is 400, a missing one 404, like the file download', async () => {
    const a = await publish({ 'index.html': 'x' });
    for (const query of ['?version=abc', '?version=0', '?version=-1', '?version=1.5', '?version=01', '?version=1e3']) {
      const r = await getZip(a.id, { query });
      assert.equal(r.status, 400, query);
      assert.deepEqual(r.json, { error: 'bad_request', message: 'version must be a positive integer' });
      const file = await fetch(`${s.base}/api/artifacts/${a.id}/files/index.html${query}`, { headers: bearer });
      assert.equal(file.status, 400, `files ${query}`);
    }
    for (const query of ['?version=2', '?version=999999999']) {
      const r = await getZip(a.id, { query });
      assert.equal(r.status, 404, query);
      assert.deepEqual(r.json, { error: 'not_found', message: 'version not found' });
    }
    assert.deepEqual((await getZip('u'.repeat(24))).json, { error: 'not_found', message: 'artifact not found' });
    assert.equal((await getZip('NOT_AN_ID')).status, 404);
    for (const suffix of ['/', '/extra']) {
      const r = await fetch(`${s.base}/api/artifacts/${a.id}/zip${suffix}`, { headers: bearer });
      assert.equal(r.status, 404, suffix);
    }
  });

  test('a missing or damaged blob is a JSON 500 before a single byte of the archive', async () => {
    const a = await publish({ 'index.html': 'x', 'a.txt': 'aaa', 'b.txt': 'bbbb' });
    const blob = (p) => path.join(s.dataDir, 'artifacts', a.id, 'blobs', a.versions[0].files.find((f) => f.path === p).sha256);
    fs.rmSync(blob('b.txt'));
    for (const method of ['GET', 'HEAD']) {
      const r = await getZip(a.id, { method });
      assert.equal(r.status, 500, method);
      assert.match(r.headers.get('content-type'), /^application\/json/);
      assert.equal(r.headers.get('content-disposition'), null);
      if (method === 'GET') assert.deepEqual(r.json, { error: 'internal', message: 'internal server error' });
    }
    assert.ok(errors.some((l) => l.includes(`of artifact ${a.id} is missing`)));
    fs.writeFileSync(blob('b.txt'), 'bbbb');
    assert.equal((await getZip(a.id)).status, 200, 'works again once the blob is back');
    fs.writeFileSync(blob('a.txt'), 'too long');
    const damaged = await getZip(a.id);
    assert.equal(damaged.status, 500);
    assert.deepEqual(damaged.json, { error: 'internal', message: 'internal server error' });
  });

  test('a version that would need zip64 is refused with 413 before any blob is opened', async () => {
    const a = await publish({ 'index.html': 'x' });
    const ver = s.store.get(a.id).versions[0];
    const real = ver.files;
    ver.files = [{ ...real[0], size: 2 ** 32 }]; // as if the file were 4 GiB (a real one is out of reach here)
    try {
      for (const method of ['GET', 'HEAD']) {
        const r = await getZip(a.id, { method });
        assert.equal(r.status, 413, method);
        if (method === 'GET') {
          assert.equal(r.json.error, 'too_large');
          assert.equal(r.json.message, 'too large for a zip archive (zip64 is not supported): "index.html" is larger than 4 GiB');
        }
      }
    } finally {
      ver.files = real;
    }
  });
});

describe('failures after the 200', () => {
  test('a blob that vanishes mid-stream cuts the connection (no complete-looking archive) and is logged', async () => {
    const a = await publish({ 'a.txt': 'first', 'b.txt': 'second', 'index.html': 'x' });
    const victim = a.versions[0].files.find((f) => f.path === 'b.txt').sha256;
    const blobPath = s.store.blobPath;
    let calls = 0;
    // The check before the headers finds the blob; the read after them does not.
    s.store.blobPath = function patched(id, sha) {
      if (id === a.id && sha === victim && ++calls > 1) return path.join(s.dataDir, 'gone');
      return blobPath.call(this, id, sha);
    };
    const seen = errors.length;
    try {
      let failure = null;
      try {
        const res = await fetch(`${s.base}/api/artifacts/${a.id}/zip`, { headers: bearer });
        assert.equal(res.status, 200);
        await res.arrayBuffer();
      } catch (err) {
        failure = err;
      }
      assert.ok(failure && !(failure instanceof assert.AssertionError), 'the download fails instead of ending normally');
      await waitFor(() => errors.slice(seen).some((l) => l.includes(`zip of artifact ${a.id} v1 broke off`)), 'the failure is logged');
    } finally {
      s.store.blobPath = blobPath;
    }
    assert.equal((await getZip(a.id)).status, 200, 'the server carries on');
  });

  test('a client that goes away mid-download stops the archive without an error in the log', async () => {
    const big = () => crypto.randomBytes(6 * 1024 * 1024); // stored: too big to sit in socket buffers
    const a = await publish({ 'a.bin': big(), 'b.bin': big(), 'c.bin': big(), 'index.html': 'x' });
    const seen = errors.length;
    const controller = new AbortController();
    const res = await fetch(`${s.base}/api/artifacts/${a.id}/zip`, { headers: bearer, signal: controller.signal });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    await reader.read();
    controller.abort();
    await assert.rejects(reader.read());
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(errors.slice(seen), []);
    assert.equal((await getZip(a.id, { method: 'HEAD' })).status, 200, 'the server carries on');
  });
});
