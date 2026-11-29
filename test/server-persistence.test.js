// Restart persistence and startup scanning of DATA_DIR.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startTestServer, tempDir, file, viewerData } from './helpers/server-harness.js';
import { injectLinkShim } from '../src/server/linkshim.js';

test('data survives a restart on the same DATA_DIR', async () => {
  const dataDir = tempDir();
  const first = await startTestServer({ DATA_DIR: dataDir });
  let ids;
  let oldSrc;
  let detailBefore;
  try {
    const a = (await first.publish({ title: 'Kept', visibility: 'link', capabilities: { db: true }, files: [file('index.html', 'v1'), file('a.css', 'a')] })).body.artifact;
    await first.update(a.id, { label: 'two', files: [file('index.html', 'v2')] });
    await first.request('POST', `/api/artifacts/${a.id}/db/notes`, { json: { data: { text: 'persist me' } } });
    await first.request('PUT', `/api/artifacts/${a.id}/db/notes/fixed`, { json: { data: 2 } });
    const b = (await first.publish({ title: 'Private one', files: [file('index.html', 'b')] })).body.artifact;
    const c = (await first.publish({ title: 'Deleted', files: [file('index.html', 'c')] })).body.artifact;
    await first.request('DELETE', `/api/artifacts/${c.id}`);
    await first.patch(b.id, { revokeLinks: true }); // epoch 2 must persist
    ids = { a: a.id, b: b.id, c: c.id };
    oldSrc = viewerData((await first.get(`/a/${a.id}`, { bearer: false })).text).contentSrc;
    detailBefore = (await first.get(`/api/artifacts/${a.id}`)).body;
  } finally {
    await first.stop({ keepData: true });
  }

  const second = await startTestServer({ DATA_DIR: dataDir });
  try {
    const list = await second.get('/api/artifacts');
    assert.deepEqual(list.body.artifacts.map((x) => x.title).sort(), ['Kept', 'Private one']);
    const detail = (await second.get(`/api/artifacts/${ids.a}`)).body;
    assert.deepEqual({ ...detail, url: null }, { ...detailBefore, url: null });
    assert.equal(detail.latest, 2);
    assert.equal(detail.versions[1].label, 'two');
    assert.equal((await second.get(`/api/artifacts/${ids.c}`)).status, 404);

    assert.equal((await second.get(oldSrc, { bearer: false })).status, 200, 'content URLs survive restarts (same keys, same epoch)');
    const v = viewerData((await second.get(`/a/${ids.a}`, { bearer: false })).text);
    const content = await second.get(v.contentSrc, { bearer: false });
    assert.equal(content.text, injectLinkShim(Buffer.from('v2')).toString(), 'stored v2 plus the link script');

    const db = await second.get(`/api/artifacts/${ids.a}/db/notes`);
    assert.equal(db.body.total, 2);
    assert.equal(db.body.rev, 2);
    assert.equal(db.body.docs[0].data.text, 'persist me');

    const meta = JSON.parse(fs.readFileSync(path.join(dataDir, 'artifacts', ids.b, 'meta.json'), 'utf8'));
    assert.equal(meta.epoch, 2);

    const r = await second.update(ids.a, { files: [file('index.html', 'v3')] });
    assert.equal(r.status, 200);
    assert.equal(r.body.version, 3);
    assert.deepEqual(r.body.artifact.versions[2].files.map((f) => f.path), ['a.css', 'index.html']);
  } finally {
    await second.stop();
  }
});

test('startup skips broken entries with a warning and cleans leftovers', async () => {
  const dataDir = tempDir();
  const root = path.join(dataDir, 'artifacts');
  const first = await startTestServer({ DATA_DIR: dataDir });
  const good = (await first.publish({ title: 'Good', files: [file('index.html', 'ok')] })).body.artifact;
  await first.stop({ keepData: true });

  const mk = (name, files = {}) => {
    fs.mkdirSync(path.join(root, name), { recursive: true });
    for (const [f, content] of Object.entries(files)) fs.writeFileSync(path.join(root, name, f), content);
  };
  mk('not-an-id', { 'meta.json': '{}' });
  mk('a'.repeat(24));
  mk('b'.repeat(24), { 'meta.json': '{ broken json' });
  mk('c'.repeat(24), { 'meta.json': JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(root, good.id, 'meta.json'))), id: 'x'.repeat(24) }) });
  mk('d'.repeat(24), { 'meta.json': JSON.stringify({ id: 'd'.repeat(24), versions: [] }) });
  mk('.trash-old');
  fs.writeFileSync(path.join(root, 'stray-file.txt'), 'x');
  fs.writeFileSync(path.join(root, good.id, 'meta.json.tmp-0123456789ab'), 'partial');

  const lines = [];
  const second = await startTestServer({ DATA_DIR: dataDir }, { log: (line, level) => lines.push([level, line]) });
  try {
    const list = await second.get('/api/artifacts');
    assert.deepEqual(list.body.artifacts.map((x) => x.id), [good.id]);
    const warnings = lines.filter(([level]) => level === 'warn').map(([, l]) => l).join('\n');
    for (const name of ['not-an-id', 'a'.repeat(24), 'b'.repeat(24), 'c'.repeat(24), 'd'.repeat(24)]) {
      assert.match(warnings, new RegExp(name), `warning for ${name}`);
    }
    assert.equal(fs.existsSync(path.join(root, '.trash-old')), false);
    assert.equal(fs.existsSync(path.join(root, good.id, 'meta.json.tmp-0123456789ab')), false);
    const page = await second.get(`/a/${good.id}`);
    assert.equal(page.status, 200);
  } finally {
    await second.stop();
  }
});
