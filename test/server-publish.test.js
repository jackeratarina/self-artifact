// Publishing API: create/update/merge/replace/remove, title precedence, raw HTML, validation,
// limits, list/search/sort, PATCH, DELETE, file download, auth basics.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { startTestServer, file } from './helpers/server-harness.js';

const PUBLIC = 'https://artifacts.example.com';
let s;

before(async () => {
  s = await startTestServer({ PUBLIC_URL: PUBLIC });
});
after(() => s.stop());

const html = (title, body = '') => `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;
const sha = (str) => crypto.createHash('sha256').update(str).digest('hex');

async function create(body) {
  const r = await s.publish(body);
  assert.equal(r.status, 201, r.text);
  return r.body;
}

describe('create', () => {
  test('returns a PublishResult with defaults and writes meta.json + blobs', async () => {
    const page = html('My page');
    const r = await create({ files: [file('index.html', page), file('style.css', 'body{}')] });
    assert.equal(r.created, true);
    assert.equal(r.version, 1);
    const a = r.artifact;
    assert.match(a.id, /^[a-z0-9]{24}$/);
    assert.equal(r.url, `${PUBLIC}/a/${a.id}`);
    assert.equal(a.url, r.url);
    assert.equal(a.title, 'My page');
    assert.equal(a.description, '');
    assert.equal(a.icon, '');
    assert.equal(a.visibility, 'private');
    assert.deepEqual(a.capabilities, { db: false });
    assert.equal(a.latest, 1);
    assert.equal(a.versionCount, 1);
    assert.equal(a.size, Buffer.byteLength(page) + 6);
    assert.equal(a.createdAt, a.updatedAt);
    assert.equal(a.versions.length, 1);
    const v = a.versions[0];
    assert.deepEqual(Object.keys(v).sort(), ['createdAt', 'entry', 'files', 'label', 'size', 'version']);
    assert.equal(v.entry, 'index.html');
    assert.equal(v.label, '');
    assert.deepEqual(v.files, [
      { path: 'index.html', size: Buffer.byteLength(page), sha256: sha(page), type: 'text/html; charset=utf-8' },
      { path: 'style.css', size: 6, sha256: sha('body{}'), type: 'text/css; charset=utf-8' },
    ]);

    const dir = path.join(s.dataDir, 'artifacts', a.id);
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
    assert.equal(meta.id, a.id);
    assert.equal(meta.epoch, 1);
    assert.equal(meta.latest, 1);
    assert.equal(meta.versions[0].files[0].sha256, sha(page));
    assert.equal(fs.readFileSync(path.join(dir, 'blobs', sha(page)), 'utf8'), page);
    assert.equal(fs.readFileSync(path.join(dir, 'blobs', sha('body{}')), 'utf8'), 'body{}');
    assert.equal(fs.existsSync(path.join(dir, 'db.json')), false);
  });

  test('metadata fields, utf8 encoding, custom entry and labels', async () => {
    const r = await create({
      title: '  Sales dashboard  ', description: 'Q3 numbers', icon: 'chart', visibility: 'link', label: 'Draft',
      capabilities: { db: true }, entry: 'main.html',
      files: [{ path: 'main.html', content: '<p>hi</p>', encoding: 'utf8' }],
    });
    const a = r.artifact;
    assert.equal(a.title, 'Sales dashboard');
    assert.equal(a.description, 'Q3 numbers');
    assert.equal(a.icon, 'chart');
    assert.equal(a.visibility, 'link');
    assert.deepEqual(a.capabilities, { db: true });
    assert.equal(a.versions[0].label, 'Draft');
    assert.equal(a.versions[0].entry, 'main.html');
    assert.equal(a.versions[0].files[0].size, 9);
  });

  test('identical content is stored once (dedup within the artifact)', async () => {
    const r = await create({ files: [file('index.html', 'same'), file('copy.html', 'same')] });
    const blobs = fs.readdirSync(path.join(s.dataDir, 'artifacts', r.artifact.id, 'blobs'));
    assert.deepEqual(blobs, [sha('same')]);
  });
});

describe('title precedence', () => {
  test('explicit title > <title> > fallbackTitle > Untitled (create)', async () => {
    let r = await create({ title: 'Explicit', fallbackTitle: 'fb', files: [file('index.html', html('From HTML'))] });
    assert.equal(r.artifact.title, 'Explicit');
    r = await create({ fallbackTitle: 'fb', files: [file('index.html', html('  A &amp; B\n  &lt;c&gt; &quot;d&quot; &#39;e&#39;  '))] });
    assert.equal(r.artifact.title, 'A & B <c> "d" \'e\'');
    r = await create({ fallbackTitle: 'report-2026', files: [file('index.html', '<p>no title</p>')] });
    assert.equal(r.artifact.title, 'report-2026');
    r = await create({ files: [file('index.html', '<title>   </title>')] });
    assert.equal(r.artifact.title, 'Untitled');
    r = await create({ title: '   ', files: [file('index.html', html('Whitespace title ignored'))] });
    assert.equal(r.artifact.title, 'Whitespace title ignored');
  });

  test('only the first 64 KB of the entry are scanned for <title>', async () => {
    const r = await create({ fallbackTitle: 'fb', files: [file('index.html', `${'x'.repeat(70 * 1024)}<title>late</title>`)] });
    assert.equal(r.artifact.title, 'fb');
  });

  test('update: <title> only when the entry is uploaded; else existing title wins over fallbackTitle', async () => {
    const { artifact } = await create({ files: [file('index.html', html('First')), file('a.css', 'a')] });
    let r = await s.update(artifact.id, { fallbackTitle: 'fb', files: [file('a.css', 'b')] });
    assert.equal(r.status, 200);
    assert.equal(r.body.artifact.title, 'First');
    r = await s.update(artifact.id, { fallbackTitle: 'fb', files: [file('index.html', '<p>no title</p>')] });
    assert.equal(r.body.artifact.title, 'First');
    r = await s.update(artifact.id, { files: [file('index.html', html('Second'))] });
    assert.equal(r.body.artifact.title, 'Second');
    r = await s.update(artifact.id, { title: 'Third', files: [file('index.html', html('ignored'))] });
    assert.equal(r.body.artifact.title, 'Third');
  });
});

describe('update', () => {
  test('merge (default): keeps earlier files, replaces uploaded ones, remove drops paths', async () => {
    const { artifact } = await create({
      files: [file('index.html', html('v1')), file('style.css', 'v1'), file('old.css', 'old'), file('img/a.png', 'png')],
    });
    let r = await s.update(artifact.id, { label: 'second', files: [file('style.css', 'v2'), file('new.js', 'js')] });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.created, false);
    assert.equal(r.body.version, 2);
    assert.equal(r.body.url, `${PUBLIC}/a/${artifact.id}`);
    let a = r.body.artifact;
    assert.equal(a.latest, 2);
    assert.equal(a.versionCount, 2);
    const v2 = a.versions[1];
    assert.equal(v2.label, 'second');
    assert.deepEqual(v2.files.map((f) => f.path), ['img/a.png', 'index.html', 'new.js', 'old.css', 'style.css']);
    assert.equal(v2.files.find((f) => f.path === 'style.css').sha256, sha('v2'));
    assert.equal(a.versions[0].files.find((f) => f.path === 'style.css').sha256, sha('v1'), 'v1 unchanged');

    r = await s.update(artifact.id, { mode: 'merge', remove: ['old.css', 'never-existed.txt'], files: [] });
    assert.equal(r.status, 200, r.text);
    a = r.body.artifact;
    assert.deepEqual(a.versions[2].files.map((f) => f.path), ['img/a.png', 'index.html', 'new.js', 'style.css']);
    assert.equal(a.size, a.versions[2].size);
    assert.ok(a.updatedAt >= artifact.updatedAt);
  });

  test('replace: the version contains exactly the uploaded files', async () => {
    const { artifact } = await create({ files: [file('index.html', 'a'), file('style.css', 'b')] });
    const r = await s.update(artifact.id, { mode: 'replace', files: [file('index.html', 'c')] });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.body.artifact.versions[1].files.map((f) => f.path), ['index.html']);
    const bad = await s.update(artifact.id, { mode: 'replace', files: [file('other.html', 'x')] });
    assert.equal(bad.status, 400);
    assert.match(bad.body.message, /entry/);
    const bad2 = await s.update(artifact.id, { mode: 'replace', remove: ['index.html'], files: [file('index.html', 'x')] });
    assert.equal(bad2.status, 400);
  });

  test('entry defaults to the previous entry; explicit entry must exist', async () => {
    const { artifact } = await create({ entry: 'app.html', files: [file('app.html', 'a')] });
    let r = await s.update(artifact.id, { files: [file('x.css', 'x')] });
    assert.equal(r.body.artifact.versions[1].entry, 'app.html');
    r = await s.update(artifact.id, { entry: 'missing.html', files: [] });
    assert.equal(r.status, 400);
    r = await s.update(artifact.id, { mode: 'replace', files: [file('index.html', 'i')] });
    assert.equal(r.status, 200, 'falls back to index.html when the old entry is gone');
    assert.equal(r.body.artifact.versions[2].entry, 'index.html');
  });

  test('metadata on update: unchanged unless given; capabilities merge', async () => {
    const { artifact } = await create({ description: 'd', icon: 'chart', visibility: 'link', files: [file('index.html', 'a')] });
    let r = await s.update(artifact.id, { files: [] });
    let a = r.body.artifact;
    assert.equal(a.description, 'd');
    assert.equal(a.icon, 'chart');
    assert.equal(a.visibility, 'link');
    r = await s.update(artifact.id, { description: 'e', icon: 'table', visibility: 'private', capabilities: { db: true }, files: [] });
    a = r.body.artifact;
    assert.equal(a.description, 'e');
    assert.equal(a.icon, 'table');
    assert.equal(a.visibility, 'private');
    assert.deepEqual(a.capabilities, { db: true });
    const meta = JSON.parse(fs.readFileSync(path.join(s.dataDir, 'artifacts', a.id, 'meta.json'), 'utf8'));
    assert.equal(meta.epoch, 2, 'link → private via PUT bumps epoch');
  });

  test('baseVersion: 409 on mismatch, ok when it matches', async () => {
    const { artifact } = await create({ files: [file('index.html', 'a')] });
    let r = await s.update(artifact.id, { baseVersion: 2, files: [file('index.html', 'b')] });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'conflict');
    r = await s.update(artifact.id, { baseVersion: 1, files: [file('index.html', 'b')] });
    assert.equal(r.status, 200);
    assert.equal(r.body.version, 2);
  });

  test('concurrent updates of one artifact are serialized', async () => {
    const { artifact } = await create({ files: [file('index.html', 'base')] });
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => s.update(artifact.id, { files: [file(`f${i}.txt`, String(i))] })));
    assert.ok(results.every((r) => r.status === 200), results.map((r) => r.status).join());
    assert.deepEqual(results.map((r) => r.body.version).sort((x, y) => x - y), Array.from({ length: 12 }, (_, i) => i + 2));
    const detail = (await s.get(`/api/artifacts/${artifact.id}`)).body;
    assert.equal(detail.latest, 13);
    assert.equal(detail.versions.at(-1).files.length, 13, 'every merge saw the previous version');
  });

  test('unknown or malformed id → 404', async () => {
    let r = await s.update('a'.repeat(24), { files: [file('index.html', 'a')] });
    assert.equal(r.status, 404);
    assert.equal(r.body.error, 'not_found');
    r = await s.update('NOT-AN-ID', { files: [file('index.html', 'a')] });
    assert.equal(r.status, 404);
  });
});

describe('raw text/html shortcut', () => {
  test('POST and PUT with Content-Type: text/html', async () => {
    const page = html('Raw page');
    let r = await s.request('POST', '/api/artifacts?description=desc&icon=doc&visibility=link&label=L1&fallbackTitle=fb', {
      body: page, headers: { 'content-type': 'text/html; charset=utf-8' },
    });
    assert.equal(r.status, 201, r.text);
    const a = r.body.artifact;
    assert.equal(a.title, 'Raw page');
    assert.equal(a.description, 'desc');
    assert.equal(a.icon, 'doc');
    assert.equal(a.visibility, 'link');
    assert.equal(a.versions[0].label, 'L1');
    assert.deepEqual(a.versions[0].files, [{ path: 'index.html', size: Buffer.byteLength(page), sha256: sha(page), type: 'text/html; charset=utf-8' }]);

    await s.update(a.id, { files: [file('style.css', 'css')] });
    r = await s.request('PUT', `/api/artifacts/${a.id}?title=Renamed`, { body: '<p>v3</p>', headers: { 'content-type': 'text/html' } });
    assert.equal(r.status, 200, r.text);
    const v3 = r.body.artifact.versions[2];
    assert.equal(r.body.artifact.title, 'Renamed');
    assert.deepEqual(v3.files.map((f) => f.path), ['index.html', 'style.css'], 'raw PUT merges');
    assert.equal(v3.files[0].sha256, sha('<p>v3</p>'));
  });

  test('raw publish validates query metadata', async () => {
    const r = await s.request('POST', '/api/artifacts?visibility=public', { body: '<p>x</p>', headers: { 'content-type': 'text/html' } });
    assert.equal(r.status, 400);
  });
});

test('content types: explicit valid contentType, extension table, fallback', async () => {
  const r = await create({
    files: [
      file('index.html', 'x'),
      file('data.json', '{}'),
      file('pic.svg', '<svg/>'),
      file('img.PNG', 'png'),
      file('font.woff2', 'f'),
      file('app.mjs', 'm'),
      file('notes.md', '#'),
      file('blob.bin', 'b'),
      file('noext', 'n'),
      file('custom.txt', 'c', { contentType: 'text/x-custom' }),
      file('with-params.txt', 'p', { contentType: 'text/plain; charset=iso-8859-1' }),
      file('bad-type.css', 'b', { contentType: 'not a type' }),
      file('model.gltf', '{}'),
    ],
  });
  const types = Object.fromEntries(r.artifact.versions[0].files.map((f) => [f.path, f.type]));
  assert.deepEqual(types, {
    'index.html': 'text/html; charset=utf-8',
    'data.json': 'application/json; charset=utf-8',
    'pic.svg': 'image/svg+xml; charset=utf-8',
    'img.PNG': 'image/png',
    'font.woff2': 'font/woff2',
    'app.mjs': 'text/javascript; charset=utf-8',
    'notes.md': 'text/markdown; charset=utf-8',
    'blob.bin': 'application/octet-stream',
    noext: 'application/octet-stream',
    'custom.txt': 'text/x-custom; charset=utf-8',
    'with-params.txt': 'text/plain; charset=iso-8859-1',
    'bad-type.css': 'text/css; charset=utf-8',
    'model.gltf': 'model/gltf+json; charset=utf-8',
  });
});

describe('validation', () => {
  const badPaths = [
    '/abs.html', 'a\\b.html', 'a/../b.html', '../x', './x', 'a/./b', 'a//b', 'dir/', '', 'x\u0000y', 'x\ny', 'x\u007f',
    '_sa', '_sa/runtime.js', 'a'.repeat(513), 42,
  ];
  for (const p of badPaths) {
    test(`rejects path ${JSON.stringify(p).slice(0, 40)}`, async () => {
      const r = await s.publish({ entry: 'index.html', files: [file('index.html', 'ok'), { path: p, content: '' }] });
      assert.equal(r.status, 400, r.text);
      assert.equal(r.body.error, 'bad_request');
    });
  }

  test('accepts unusual but valid paths', async () => {
    const r = await s.publish({ files: [file('index.html', 'x'), file('_sa.css', 'a'), file('sub/_sa/x.js', 'b'), file('a b/ü?#%.txt', 'c'), file('a'.repeat(512), 'd')] });
    assert.equal(r.status, 201, r.text);
  });

  const cases = [
    ['no files on create', { files: [] }],
    ['files missing on create', { title: 'x' }],
    ['duplicate paths', { files: [file('index.html', 'a'), file('index.html', 'b')] }],
    ['missing entry', { files: [file('page.html', 'a')] }],
    ['explicit entry missing', { entry: 'x.html', files: [file('index.html', 'a')] }],
    ['invalid entry path', { entry: '../x', files: [file('index.html', 'a')] }],
    ['invalid base64', { files: [{ path: 'index.html', content: 'not base64!!' }] }],
    ['bad encoding', { files: [{ path: 'index.html', content: 'x', encoding: 'hex' }] }],
    ['content not a string', { files: [{ path: 'index.html', content: 5 }] }],
    ['file entry not an object', { files: ['index.html'] }],
    ['unknown field', { files: [file('index.html', 'a')], visiblity: 'link' }],
    ['unknown file field', { files: [{ ...file('index.html', 'a'), size: 1 }] }],
    ['title too long', { title: 'x'.repeat(201), files: [file('index.html', 'a')] }],
    ['description too long', { description: 'x'.repeat(1001), files: [file('index.html', 'a')] }],
    ['icon too long', { icon: 'x'.repeat(41), files: [file('index.html', 'a')] }],
    ['label too long', { label: 'x'.repeat(61), files: [file('index.html', 'a')] }],
    ['title not a string', { title: 5, files: [file('index.html', 'a')] }],
    ['bad visibility', { visibility: 'public', files: [file('index.html', 'a')] }],
    ['capabilities not an object', { capabilities: true, files: [file('index.html', 'a')] }],
    ['unknown capability', { capabilities: { files: true }, files: [file('index.html', 'a')] }],
    ['capability not boolean', { capabilities: { db: 'yes' }, files: [file('index.html', 'a')] }],
    ['bad mode', { mode: 'append', files: [file('index.html', 'a')] }],
    ['files not an array', { files: { 'index.html': 'a' } }],
  ];
  for (const [name, body] of cases) {
    test(`400 for ${name}`, async () => {
      const r = await s.publish(body);
      assert.equal(r.status, 400, r.text);
      assert.equal(r.body.error, 'bad_request');
      assert.equal(typeof r.body.message, 'string');
    });
  }

  test('limits within bounds are accepted (200-char title, 1000-char description)', async () => {
    const r = await s.publish({ title: 'é'.repeat(200), description: 'x'.repeat(1000), icon: 'x'.repeat(40), label: 'l'.repeat(60), files: [file('index.html', 'a')] });
    assert.equal(r.status, 201, r.text);
    assert.equal(r.body.artifact.title, 'é'.repeat(200));
  });

  test('PUT-only fields', async () => {
    const { artifact } = await create({ files: [file('index.html', 'a')] });
    for (const body of [{ baseVersion: 0, files: [] }, { baseVersion: '1', files: [] }, { remove: 'a', files: [] },
      { remove: ['../a'], files: [] }, { remove: ['x.css'], files: [file('x.css', 'x')] }]) {
      const r = await s.update(artifact.id, body);
      assert.equal(r.status, 400, JSON.stringify(body));
    }
  });

  test('body format errors: invalid JSON 400, non-object 400, wrong type 415, empty 400', async () => {
    let r = await s.request('POST', '/api/artifacts', { body: '{"files": [', headers: { 'content-type': 'application/json' } });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'bad_request');
    r = await s.request('POST', '/api/artifacts', { body: '[1,2]', headers: { 'content-type': 'application/json' } });
    assert.equal(r.status, 400);
    r = await s.request('POST', '/api/artifacts', { body: 'files=1', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert.equal(r.status, 415);
    assert.equal(r.body.error, 'unsupported_media_type');
    r = await s.request('POST', '/api/artifacts', { body: '{}', headers: { 'content-type': 'text/plain' } });
    assert.equal(r.status, 415);
    r = await s.request('POST', '/api/artifacts', { headers: { 'content-type': 'application/json' } });
    assert.equal(r.status, 400);
  });
});

describe('limits', () => {
  let small;
  before(async () => {
    small = await startTestServer({ MAX_FILE_MB: '0.01', MAX_PUBLISH_MB: '0.02', MAX_FILES: '3' });
  });
  after(() => small.stop());

  test('file larger than MAX_FILE_MB → 413', async () => {
    const r = await small.publish({ files: [file('index.html', 'x'.repeat(11 * 1024))] });
    assert.equal(r.status, 413);
    assert.equal(r.body.error, 'too_large');
  });

  test('total upload larger than MAX_PUBLISH_MB → 413', async () => {
    const chunk = 'y'.repeat(8 * 1024);
    const r = await small.publish({ files: [file('index.html', chunk), file('b.txt', chunk), file('c.txt', chunk)] });
    assert.equal(r.status, 413);
  });

  test('more than MAX_FILES files → 400 (request and resulting version)', async () => {
    let r = await small.publish({ files: ['index.html', 'a', 'b', 'c'].map((p) => file(p, 'x')) });
    assert.equal(r.status, 400);
    r = await small.publish({ files: ['index.html', 'a', 'b'].map((p) => file(p, 'x')) });
    assert.equal(r.status, 201);
    r = await small.update(r.body.artifact.id, { files: [file('d', 'x')] });
    assert.equal(r.status, 400);
    assert.match(r.body.message, /too many files/);
  });

  test('publish body limit ceil(MAX_PUBLISH_MB*1.4)+1 MB enforced while streaming → 413', async () => {
    const big = Buffer.alloc(2 * 1024 * 1024 + 10, 0x61); // limit for 0.02 MB is 2 MB
    let r = await small.request('POST', '/api/artifacts', { body: big, headers: { 'content-type': 'application/json' } });
    assert.equal(r.status, 413);
    assert.equal(r.body.error, 'too_large');
    const stream = new ReadableStream({
      start(controller) {
        const piece = new Uint8Array(64 * 1024).fill(0x62);
        for (let i = 0; i < 40; i++) controller.enqueue(piece);
        controller.close();
      },
    });
    const res = await fetch(`${small.base}/api/artifacts`, {
      method: 'POST', body: stream, duplex: 'half', headers: { ...small.auth, 'content-type': 'text/html' },
    });
    assert.equal(res.status, 413);
    assert.equal((await res.json()).error, 'too_large');
    r = await small.get('/api/artifacts');
    assert.equal(r.status, 200, 'server still healthy');
  });

  test('1 MB body limit for other endpoints', async () => {
    const { body } = await small.publish({ files: [file('index.html', 'x')] });
    const r = await small.request('PATCH', `/api/artifacts/${body.artifact.id}`, {
      body: JSON.stringify({ description: 'x'.repeat(1024 * 1024) }), headers: { 'content-type': 'application/json' },
    });
    assert.equal(r.status, 413);
  });
});

describe('list', () => {
  let ls;
  before(async () => {
    ls = await startTestServer();
  });
  after(() => ls.stop());

  test('search, sort by updatedAt desc, paging, total', async () => {
    const ids = [];
    for (const [title, description] of [['Alpha report', 'first'], ['Beta', 'Second ONE'], ['Gamma', 'third']]) {
      const r = await ls.publish({ title, description, files: [file('index.html', title)] });
      ids.push(r.body.artifact.id);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    let r = await ls.get('/api/artifacts');
    assert.equal(r.status, 200);
    assert.equal(r.body.total, 3);
    assert.deepEqual(r.body.artifacts.map((a) => a.title), ['Gamma', 'Beta', 'Alpha report']);
    const summary = r.body.artifacts[0];
    assert.deepEqual(Object.keys(summary).sort(), ['capabilities', 'createdAt', 'description', 'hasPasscode', 'icon', 'id', 'latest', 'size',
      'title', 'updatedAt', 'url', 'versionCount', 'visibility']);
    assert.equal(summary.size, 5);

    await ls.patch(ids[0], { description: 'touched' });
    r = await ls.get('/api/artifacts');
    assert.equal(r.body.artifacts[0].id, ids[0], 'updated artifact moves to the top');

    r = await ls.get('/api/artifacts?q=one');
    assert.deepEqual(r.body.artifacts.map((a) => a.title), ['Beta'], 'description match, case-insensitive');
    r = await ls.get('/api/artifacts?q=ALPHA');
    assert.equal(r.body.total, 1);
    r = await ls.get(`/api/artifacts?q=${ids[2].slice(3, 15)}`);
    assert.deepEqual(r.body.artifacts.map((a) => a.id), [ids[2]], 'id substring match');
    r = await ls.get('/api/artifacts?q=nothing-matches');
    assert.deepEqual(r.body, { artifacts: [], total: 0 });

    r = await ls.get('/api/artifacts?limit=1&offset=1');
    assert.equal(r.body.total, 3);
    assert.equal(r.body.artifacts.length, 1);
    assert.equal(r.body.artifacts[0].title, 'Gamma');
    r = await ls.get('/api/artifacts?limit=100000');
    assert.equal(r.body.artifacts.length, 3, 'limit is clamped, not rejected');
    for (const q of ['limit=-1', 'limit=abc', 'offset=1.5']) {
      r = await ls.get(`/api/artifacts?${q}`);
      assert.equal(r.status, 400, q);
    }
  });
});

describe('detail, patch, delete', () => {
  test('GET detail', async () => {
    const { artifact } = await create({ files: [file('index.html', 'a')] });
    const r = await s.get(`/api/artifacts/${artifact.id}`);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, artifact);
    assert.equal((await s.get(`/api/artifacts/${'z'.repeat(24)}`)).status, 404);
    assert.equal((await s.get('/api/artifacts/short')).status, 404);
  });

  test('PATCH metadata without creating a version', async () => {
    const { artifact } = await create({ title: 'T', description: 'D', icon: 'I', files: [file('index.html', 'a')] });
    let r = await s.patch(artifact.id, { title: ' New title ', visibility: 'link', capabilities: { db: true } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.title, 'New title');
    assert.equal(r.body.visibility, 'link');
    assert.deepEqual(r.body.capabilities, { db: true });
    assert.equal(r.body.versionCount, 1);
    assert.equal(r.body.description, 'D');
    assert.ok(Array.isArray(r.body.versions), 'returns ArtifactDetail');
    r = await s.patch(artifact.id, { description: '', icon: null, title: '' });
    assert.equal(r.body.description, '');
    assert.equal(r.body.icon, '');
    assert.equal(r.body.title, 'Untitled');
    r = await s.patch(artifact.id, {});
    assert.equal(r.status, 200);
    r = await s.request('PATCH', `/api/artifacts/${artifact.id}`);
    assert.equal(r.status, 200, 'empty body is a no-op');
    for (const body of [{ visibility: 'public' }, { visibility: null }, { title: 'x'.repeat(201) }, { revokeLinks: 'yes' },
      { versions: [] }, { capabilities: { db: 1 } }]) {
      r = await s.patch(artifact.id, body);
      assert.equal(r.status, 400, JSON.stringify(body));
    }
    assert.equal((await s.patch('q'.repeat(24), { title: 'x' })).status, 404);
  });

  test('PATCH epoch: link → private and revokeLinks bump it, other changes do not', async () => {
    const { artifact } = await create({ visibility: 'link', files: [file('index.html', 'a')] });
    const epoch = () => JSON.parse(fs.readFileSync(path.join(s.dataDir, 'artifacts', artifact.id, 'meta.json'), 'utf8')).epoch;
    assert.equal(epoch(), 1);
    await s.patch(artifact.id, { title: 'x' });
    assert.equal(epoch(), 1);
    await s.patch(artifact.id, { visibility: 'private' });
    assert.equal(epoch(), 2);
    await s.patch(artifact.id, { visibility: 'link' });
    assert.equal(epoch(), 2);
    await s.patch(artifact.id, { revokeLinks: true });
    assert.equal(epoch(), 3);
    await s.patch(artifact.id, { revokeLinks: false });
    assert.equal(epoch(), 3);
  });

  test('DELETE removes the artifact and its directory', async () => {
    const { artifact } = await create({ files: [file('index.html', 'a')] });
    const dir = path.join(s.dataDir, 'artifacts', artifact.id);
    assert.ok(fs.existsSync(dir));
    let r = await s.request('DELETE', `/api/artifacts/${artifact.id}`);
    assert.equal(r.status, 204);
    assert.equal(r.text, '');
    assert.equal(fs.existsSync(dir), false);
    assert.equal(fs.readdirSync(path.join(s.dataDir, 'artifacts')).filter((n) => n.startsWith('.trash')).length, 0);
    assert.equal((await s.get(`/api/artifacts/${artifact.id}`)).status, 404);
    r = await s.request('DELETE', `/api/artifacts/${artifact.id}`);
    assert.equal(r.status, 404);
    const list = await s.get('/api/artifacts?limit=500');
    assert.ok(!list.body.artifacts.some((a) => a.id === artifact.id));
  });
});

describe('file download API', () => {
  test('forces octet-stream + attachment + CSP sandbox', async () => {
    const { artifact } = await create({ files: [file('index.html', '<script>alert(1)</script>'), file('dir/ü file.svg', '<svg/>')] });
    await s.update(artifact.id, { files: [file('index.html', 'v2')] });
    let r = await s.get(`/api/artifacts/${artifact.id}/files/index.html`);
    assert.equal(r.status, 200);
    assert.equal(r.text, 'v2');
    assert.equal(r.headers.get('content-type'), 'application/octet-stream');
    assert.match(r.headers.get('content-disposition'), /^attachment; filename="index.html"/);
    assert.equal(r.headers.get('content-security-policy'), 'sandbox');
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(r.headers.get('access-control-allow-origin'), null);
    r = await s.get(`/api/artifacts/${artifact.id}/files/index.html?version=1`);
    assert.equal(r.text, '<script>alert(1)</script>');
    r = await s.get(`/api/artifacts/${artifact.id}/files/dir/%C3%BC%20file.svg`);
    assert.equal(r.status, 200);
    assert.equal(r.text, '<svg/>');
    assert.equal(r.headers.get('content-type'), 'application/octet-stream');
    assert.match(r.headers.get('content-disposition'), /filename\*=UTF-8''%C3%BC%20file\.svg/);
    r = await s.request('HEAD', `/api/artifacts/${artifact.id}/files/index.html`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-length'), '2');
    assert.equal(r.text, '');
    for (const p of ['missing.html', 'index.html?version=9', 'dir', 'dir%2F%C3%BC%20file.svg']) {
      r = await s.get(`/api/artifacts/${artifact.id}/files/${p}`);
      assert.equal(r.status, 404, p);
    }
    r = await s.get(`/api/artifacts/${artifact.id}/files/index.html?version=abc`);
    assert.equal(r.status, 400);
    r = await s.get(`/api/artifacts/${artifact.id}/files/index.html`, { bearer: false });
    assert.equal(r.status, 401);
  });
});

describe('API basics', () => {
  test('owner-only routes require auth; /api/me does not', async () => {
    const { artifact } = await create({ files: [file('index.html', 'a')] });
    for (const [method, p] of [['GET', '/api/artifacts'], ['POST', '/api/artifacts'], ['GET', `/api/artifacts/${artifact.id}`],
      ['PUT', `/api/artifacts/${artifact.id}`], ['PATCH', `/api/artifacts/${artifact.id}`], ['DELETE', `/api/artifacts/${artifact.id}`],
      ['GET', `/api/artifacts/${artifact.id}/db`], ['GET', `/api/artifacts/${'x'.repeat(24)}`]]) {
      const r = await s.request(method, p, { bearer: false, json: method === 'GET' || method === 'DELETE' ? undefined : {} });
      assert.equal(r.status, 401, `${method} ${p}`);
      assert.equal(r.body.error, 'unauthorized');
      assert.match(r.headers.get('www-authenticate'), /^Bearer/);
    }
    let r = await s.get('/api/me', { bearer: false });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { owner: false, publicUrl: PUBLIC, version: JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url))).version });
    r = await s.get('/api/me');
    assert.equal(r.body.owner, true);
    r = await s.get('/api/me', { bearer: false, headers: { authorization: 'Bearer wrong-token-wrong-token-wrong' } });
    assert.equal(r.status, 401);
    r = await s.get('/api/me', { bearer: false, headers: { authorization: 'Basic dXNlcjpwYXNz' } });
    assert.equal(r.status, 200, 'non-Bearer schemes are ignored');
    assert.equal(r.body.owner, false);
  });

  test('unknown API routes → 404 JSON, wrong methods → 405 with Allow', async () => {
    let r = await s.get('/api/nope');
    assert.equal(r.status, 404);
    assert.equal(r.body.error, 'not_found');
    assert.equal(r.headers.get('content-type'), 'application/json; charset=utf-8');
    r = await s.request('DELETE', '/api/artifacts');
    assert.equal(r.status, 405);
    assert.equal(r.headers.get('allow'), 'GET, HEAD, POST');
    r = await s.request('GET', '/api/login');
    assert.equal(r.status, 405);
    r = await s.request('POST', '/api/artifacts/' + 'a'.repeat(24) + '/whatever', { json: {} });
    assert.equal(r.status, 404);
  });
});
