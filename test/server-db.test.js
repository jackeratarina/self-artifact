// Page database: owner API, capability path, limits, where filter, rev, updatedBy, runtime.js.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { startTestServer, file, viewerData, parseContentSrc, forgeCap, CONTENT_CSP } from './helpers/server-harness.js';

let s;
before(async () => {
  s = await startTestServer();
});
after(() => s.stop());

async function newArtifact(extra = {}) {
  const r = await s.publish({ files: [file('index.html', '<script src="_sa/runtime.js"></script>')], ...extra });
  assert.equal(r.status, 201, r.text);
  return r.body.artifact;
}

const dbApi = (id) => `/api/artifacts/${id}/db`;

async function contentPrefix(id, { viewer = false } = {}) {
  const r = await s.get(`/a/${id}`, { bearer: !viewer });
  assert.equal(r.status, 200, r.text);
  return parseContentSrc(viewerData(r.text).contentSrc).prefix;
}

describe('owner API', () => {
  test('CRUD, rev, ordering, updatedBy, db.json format', async () => {
    const a = await newArtifact();
    const base = dbApi(a.id);
    let r = await s.get(base);
    assert.deepEqual(r.body, { collections: [], rev: 0 });
    r = await s.get(`${base}/`);
    assert.deepEqual(r.body, { collections: [], rev: 0 });

    r = await s.request('POST', `${base}/todos`, { json: { data: { title: 'one', done: false } } });
    assert.equal(r.status, 201);
    const one = r.body;
    assert.match(one.id, /^[a-z0-9]{16}$/);
    assert.deepEqual(one.data, { title: 'one', done: false });
    assert.equal(one.updatedBy, 'owner');
    assert.equal(one.createdAt, one.updatedAt);
    assert.deepEqual(Object.keys(one).sort(), ['createdAt', 'data', 'id', 'updatedAt', 'updatedBy']);

    r = await s.request('PUT', `${base}/todos/b-2`, { json: { data: { title: 'two', done: true } } });
    assert.equal(r.status, 200);
    assert.equal(r.body.id, 'b-2');
    await new Promise((resolve) => setTimeout(resolve, 3));
    r = await s.request('PUT', `${base}/todos/b-2`, { json: { data: ['replaced'] } });
    assert.deepEqual(r.body.data, ['replaced']);
    assert.ok(r.body.updatedAt > r.body.createdAt, 'replace keeps createdAt');

    r = await s.request('PATCH', `${base}/todos/${one.id}`, { json: { data: { done: true, extra: { n: 1 } } } });
    assert.deepEqual(r.body.data, { title: 'one', done: true, extra: { n: 1 } });
    assert.equal(r.body.createdAt, one.createdAt);
    r = await s.request('PATCH', `${base}/todos/created-by-patch`, { json: { data: { x: 1 } } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.data, { x: 1 });
    r = await s.request('PATCH', `${base}/todos/b-2`, { json: { data: { x: 1 } } });
    assert.equal(r.status, 400, 'existing data is an array');
    r = await s.request('PATCH', `${base}/todos/${one.id}`, { json: { data: [1] } });
    assert.equal(r.status, 400, 'patch data must be an object');

    r = await s.get(`${base}/todos/${one.id}`);
    assert.equal(r.body.data.title, 'one');
    r = await s.get(`${base}/todos/nope`);
    assert.equal(r.status, 404);
    assert.equal(r.body.error, 'not_found');

    r = await s.get(`${base}/todos`);
    assert.equal(r.body.total, 3);
    assert.deepEqual(r.body.docs.map((d) => d.id), [one.id, 'b-2', 'created-by-patch'], 'createdAt ascending');
    assert.equal(r.body.rev, 5);
    r = await s.get(`${base}/todos?limit=1&offset=1`);
    assert.deepEqual(r.body.docs.map((d) => d.id), ['b-2']);
    assert.equal(r.body.total, 3);
    r = await s.get(`${base}/todos?limit=5000`);
    assert.equal(r.body.docs.length, 3, 'limit clamps to 1000');
    r = await s.get(`${base}/todos?limit=x`);
    assert.equal(r.status, 400);
    r = await s.get(`${base}/empty`);
    assert.deepEqual(r.body, { docs: [], total: 0, rev: 5 });

    r = await s.get(base);
    assert.deepEqual(r.body, { collections: [{ name: 'todos', count: 3 }], rev: 5 });

    await s.app.db.flushAll(); // db.json is written asynchronously (coalesced)
    const onDisk = JSON.parse(fs.readFileSync(path.join(s.dataDir, 'artifacts', a.id, 'db.json'), 'utf8'));
    assert.equal(onDisk.rev, 5);
    assert.deepEqual(Object.keys(onDisk.collections.todos).sort(), [one.id, 'b-2', 'created-by-patch'].sort());
    assert.deepEqual(Object.keys(onDisk.collections.todos['b-2']).sort(), ['createdAt', 'data', 'updatedAt', 'updatedBy']);

    r = await s.request('DELETE', `${base}/todos/b-2`);
    assert.equal(r.status, 204);
    r = await s.request('DELETE', `${base}/todos/b-2`);
    assert.equal(r.status, 404);
    r = await s.request('DELETE', `${base}/todos`);
    assert.equal(r.status, 204);
    r = await s.get(base);
    assert.deepEqual(r.body, { collections: [], rev: 7 });
    r = await s.request('DELETE', `${base}/never-existed`);
    assert.equal(r.status, 204);
    assert.equal((await s.get(base)).body.rev, 7, 'no-op drop does not bump rev');
  });

  test('ordering ties are broken by id', async () => {
    const a = await newArtifact();
    const now = new Date().toISOString();
    const docs = { zz: { data: 1, createdAt: now, updatedAt: now, updatedBy: 'owner' }, aa: { data: 2, createdAt: now, updatedAt: now, updatedBy: 'viewer' } };
    fs.writeFileSync(path.join(s.dataDir, 'artifacts', a.id, 'db.json'), JSON.stringify({ rev: 3, collections: { c: docs } }));
    const r = await s.get(`${dbApi(a.id)}/c`);
    assert.deepEqual(r.body.docs.map((d) => d.id), ['aa', 'zz']);
    assert.equal(r.body.docs[0].updatedBy, 'viewer');
    assert.equal(r.body.rev, 3);
  });

  test('where filter: strict equality on primitives, JSON equality on objects', async () => {
    const a = await newArtifact();
    const base = dbApi(a.id);
    const rows = [
      { kind: 'a', n: 1, tags: ['x', 'y'], meta: { p: 1, q: 2 } },
      { kind: 'a', n: '1', tags: ['y', 'x'], meta: { q: 2, p: 1 } },
      { kind: 'b', n: 1, flag: null },
      'not an object',
      ['array'],
    ];
    for (const data of rows) await s.request('POST', `${base}/items`, { json: { data } });
    const where = async (w) => (await s.get(`${base}/items?where=${encodeURIComponent(JSON.stringify(w))}`)).body;
    assert.equal((await where({ kind: 'a' })).total, 2);
    assert.equal((await where({ n: 1 })).total, 2, 'number 1 !== string "1"');
    assert.equal((await where({ n: '1' })).total, 1);
    assert.equal((await where({ kind: 'a', n: 1 })).total, 1);
    assert.equal((await where({ tags: ['x', 'y'] })).total, 1, 'arrays are order-sensitive');
    assert.equal((await where({ meta: { p: 1, q: 2 } })).total, 2, 'object key order does not matter');
    assert.equal((await where({ flag: null })).total, 1);
    assert.equal((await where({ missing: null })).total, 0, 'missing key never matches');
    assert.equal((await where({})).total, 5, 'empty where matches everything');
    const filtered = await where({ kind: 'a' });
    assert.ok(filtered.docs.every((d) => d.data.kind === 'a'));
    for (const bad of ['[1]', '"x"', 'not json', 'null']) {
      const r = await s.get(`${base}/items?where=${encodeURIComponent(bad)}`);
      assert.equal(r.status, 400, bad);
    }
  });

  test('validation: names, bodies, methods', async () => {
    const a = await newArtifact();
    const base = dbApi(a.id);
    for (const p of ['/bad name', '/' + 'x'.repeat(65), '/a%2Fb', '/c/bad%20id', '/c/' + 'y'.repeat(65)]) {
      const r = await s.get(base + p);
      assert.equal(r.status, 400, p);
    }
    for (const p of [`${base}/.`, `${base}/..`, `${base}/c/.`, `${base}/c/..`, `${base}/%2e%2e`]) {
      const r = await s.raw({ path: p, headers: s.auth });
      assert.ok(r.status === 400 || r.status === 404, `${p} → ${r.status}`);
    }
    let r = await s.request('POST', `${base}/c`, { json: { value: 1 } });
    assert.equal(r.status, 400, 'body must have data');
    r = await s.request('POST', `${base}/c`, { body: '{"data":1}', headers: { 'content-type': 'text/plain' } });
    assert.equal(r.status, 415);
    r = await s.request('POST', `${base}/c`, { body: '{"data":', headers: { 'content-type': 'application/json' } });
    assert.equal(r.status, 400);
    r = await s.request('POST', `${base}/c`, { json: { data: null } });
    assert.equal(r.status, 201, 'null is valid data');
    r = await s.request('PUT', `${base}/c`, { json: { data: 1 } });
    assert.equal(r.status, 405);
    r = await s.request('POST', `${base}/c/d`, { json: { data: 1 } });
    assert.equal(r.status, 405);
    r = await s.request('POST', base, { json: { data: 1 } });
    assert.equal(r.status, 405);
    r = await s.get(`${base}/c/d/e`);
    assert.equal(r.status, 404);
    r = await s.get(`/api/artifacts/${'m'.repeat(24)}/db`);
    assert.equal(r.status, 404);
  });

  test('"__proto__" and friends are ordinary names (no prototype pollution)', async () => {
    const a = await newArtifact();
    const base = dbApi(a.id);
    let r = await s.request('PUT', `${base}/__proto__/__proto__`, { json: { data: { polluted: true } } });
    assert.equal(r.status, 200);
    r = await s.request('PATCH', `${base}/constructor/prototype`, { json: { data: JSON.parse('{"__proto__": {"polluted": true}, "ok": 1}') } });
    assert.equal(r.status, 200);
    assert.equal(r.body.data.ok, 1);
    r = await s.get(base);
    assert.deepEqual(r.body.collections, [{ name: '__proto__', count: 1 }, { name: 'constructor', count: 1 }]);
    r = await s.get(`${base}/__proto__/__proto__`);
    assert.deepEqual(r.body.data, { polluted: true });
    assert.equal({}.polluted, undefined);
    r = await s.get(`${base}/toString`);
    assert.deepEqual(r.body.docs, []);
  });

  test('concurrent writes are serialized (no lost updates)', async () => {
    const a = await newArtifact();
    const base = dbApi(a.id);
    const rs = await Promise.all(Array.from({ length: 25 }, (_, i) => s.request('POST', `${base}/c`, { json: { data: i } })));
    assert.ok(rs.every((r) => r.status === 201));
    await Promise.all(Array.from({ length: 10 }, (_, i) => s.request('PATCH', `${base}/c/counter`, { json: { data: { [`k${i}`]: i } } })));
    const r = await s.get(`${base}/c?limit=1000`);
    assert.equal(r.body.total, 26);
    assert.equal(r.body.rev, 35);
    assert.equal(Object.keys((await s.get(`${base}/c/counter`)).body.data).length, 10);
    await s.app.db.flushAll();
    const onDisk = JSON.parse(fs.readFileSync(path.join(s.dataDir, 'artifacts', a.id, 'db.json'), 'utf8'));
    assert.equal(onDisk.rev, 35);
    assert.equal(Object.keys(onDisk.collections.c).length, 26);
  });

  test('owner API works even when the capability is disabled', async () => {
    const a = await newArtifact();
    assert.equal(a.capabilities.db, false);
    const r = await s.request('POST', `${dbApi(a.id)}/c`, { json: { data: 1 } });
    assert.equal(r.status, 201);
  });

  test('deleting the artifact deletes its database', async () => {
    const a = await newArtifact();
    await s.request('POST', `${dbApi(a.id)}/c`, { json: { data: 1 } });
    await s.request('DELETE', `/api/artifacts/${a.id}`);
    assert.equal((await s.get(dbApi(a.id))).status, 404);
    assert.equal(fs.existsSync(path.join(s.dataDir, 'artifacts', a.id)), false);
  });
});

describe('limits', () => {
  test('doc data > 64 KB → 413; whole db > DB_MAX_KB → 413', async () => {
    const small = await startTestServer({ DB_MAX_KB: '100' });
    try {
      const { body } = await small.publish({ files: [file('index.html', 'x')] });
      const base = dbApi(body.artifact.id);
      let r = await small.request('POST', `${base}/c`, { json: { data: 'x'.repeat(64 * 1024) } });
      assert.equal(r.status, 413);
      assert.equal(r.body.error, 'too_large');
      r = await small.request('POST', `${base}/c`, { json: { data: 'x'.repeat(64 * 1024 - 10) } });
      assert.equal(r.status, 201);
      r = await small.request('PATCH', `${base}/c/m`, { json: { data: { big: 'y'.repeat(40 * 1024) } } });
      assert.equal(r.status, 413, 'db would exceed 100 KB');
      assert.equal(r.body.error, 'too_large');
      r = await small.get(base);
      assert.deepEqual(r.body, { collections: [{ name: 'c', count: 1 }], rev: 1 }, 'failed writes change nothing');
    } finally {
      await small.stop();
    }
  });

  test('at most 100 collections and 10000 docs per collection → 400', async () => {
    const a = await newArtifact();
    const now = new Date().toISOString();
    const collections = {};
    for (let i = 0; i < 100; i++) collections[`c${i}`] = { d: { data: i, createdAt: now, updatedAt: now, updatedBy: 'owner' } };
    const big = {};
    for (let i = 0; i < 10000; i++) big[`d${i}`] = { data: 0, createdAt: now, updatedAt: now, updatedBy: 'owner' };
    collections.c0 = big;
    fs.writeFileSync(path.join(s.dataDir, 'artifacts', a.id, 'db.json'), JSON.stringify({ rev: 1, collections }));
    const base = dbApi(a.id);
    let r = await s.request('POST', `${base}/c100`, { json: { data: 1 } });
    assert.equal(r.status, 400);
    assert.match(r.body.message, /collections/);
    r = await s.request('POST', `${base}/c0`, { json: { data: 1 } });
    assert.equal(r.status, 400);
    assert.match(r.body.message, /documents/);
    r = await s.request('PUT', `${base}/c0/d1`, { json: { data: 2 } });
    assert.equal(r.status, 200, 'replacing an existing doc is fine at the limit');
    r = await s.request('POST', `${base}/c1`, { json: { data: 1 } });
    assert.equal(r.status, 201, 'existing collection below its doc limit');
  });
});

describe('capability path', () => {
  test('disabled → 404 db_disabled; enabled via PATCH; updatedBy from token kind', async () => {
    const a = await newArtifact({ visibility: 'link' });
    const ownerPrefix = await contentPrefix(a.id);
    let r = await s.get(`${ownerPrefix}_sa/db`, { bearer: false });
    assert.equal(r.status, 404);
    assert.deepEqual(r.body, { error: 'db_disabled', message: r.body.message });
    assert.equal(r.headers.get('content-security-policy'), CONTENT_CSP);
    assert.equal(r.headers.get('access-control-allow-origin'), '*');

    await s.patch(a.id, { capabilities: { db: true } });
    r = await s.get(`${ownerPrefix}_sa/db/`, { bearer: false });
    assert.equal(r.status, 200, 'tokens stay valid when enabling the db');
    assert.deepEqual(r.body, { collections: [], rev: 0 });
    assert.equal(r.headers.get('cache-control'), 'no-store');

    r = await s.request('POST', `${ownerPrefix}_sa/db/votes`, { bearer: false, json: { data: { choice: 'a' } } });
    assert.equal(r.status, 201);
    assert.equal(r.body.updatedBy, 'owner');

    const viewerPrefix = await contentPrefix(a.id, { viewer: true });
    assert.match(viewerPrefix, /\.v\./);
    r = await s.request('POST', `${viewerPrefix}_sa/db/votes`, { bearer: false, json: { data: { choice: 'b' } } });
    assert.equal(r.status, 201);
    assert.equal(r.body.updatedBy, 'viewer');
    const viewerDoc = r.body.id;
    r = await s.request('PATCH', `/api/artifacts/${a.id}/db/votes/${viewerDoc}`, { json: { data: { checked: true } } });
    assert.equal(r.body.updatedBy, 'owner', 'owner API writes record owner');
    r = await s.request('PUT', `${viewerPrefix}_sa/db/votes/${viewerDoc}`, { bearer: false, json: { data: { choice: 'c' } } });
    assert.equal(r.body.updatedBy, 'viewer');

    r = await s.get(`${viewerPrefix}_sa/db/votes?where=${encodeURIComponent('{"choice":"c"}')}`, { bearer: false });
    assert.equal(r.body.total, 1);
    r = await s.request('DELETE', `${viewerPrefix}_sa/db/votes/${viewerDoc}`, { bearer: false });
    assert.equal(r.status, 204);
    r = await s.get(`/api/artifacts/${a.id}/db`);
    assert.deepEqual(r.body, { collections: [{ name: 'votes', count: 1 }], rev: 5 });

    await s.patch(a.id, { capabilities: { db: false } });
    r = await s.get(`${ownerPrefix}_sa/db`, { bearer: false });
    assert.equal(r.status, 404);
    assert.equal(r.body.error, 'db_disabled');
  });

  test('invalid token on db endpoints → 403 JSON; errors are JSON with content headers', async () => {
    const a = await newArtifact({ capabilities: { db: true } });
    const prefix = await contentPrefix(a.id);
    const expired = forgeCap({ id: a.id, version: 1, exp: 1000, k: 'o', epoch: 1 });
    let r = await s.get(`/c/${a.id}/1/${expired}/_sa/db/x`, { bearer: false });
    assert.equal(r.status, 403);
    assert.equal(r.body.error, 'expired');
    assert.equal(r.headers.get('content-security-policy'), CONTENT_CSP);
    r = await s.request('POST', `${prefix}_sa/db/x`, { bearer: false, body: 'nope', headers: { 'content-type': 'application/json' } });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'bad_request');
    r = await s.request('POST', `${prefix}_sa/db/x`, { bearer: false, body: '{"data":1}', headers: { 'content-type': 'text/plain' } });
    assert.equal(r.status, 415);
    r = await s.request('OPTIONS', `${prefix}_sa/db/x`, { bearer: false });
    assert.equal(r.status, 204);
  });
});

describe('runtime.js', () => {
  test('served per request with baked config and content headers', async () => {
    const a = await newArtifact({ visibility: 'link', capabilities: { db: true } });
    const ownerPrefix = await contentPrefix(a.id);
    let r = await s.get(`${ownerPrefix}_sa/runtime.js`, { bearer: false });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.equal(r.headers.get('content-security-policy'), CONTENT_CSP);
    assert.equal(r.headers.get('access-control-allow-origin'), '*');
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.match(r.text, new RegExp(`"id":"${a.id}","version":1,"isOwner":true,"dbEnabled":true`));
    const viewerPrefix = await contentPrefix(a.id, { viewer: true });
    r = await s.get(`${viewerPrefix}_sa/runtime.js`, { bearer: false });
    assert.match(r.text, /"isOwner":false,"dbEnabled":true/);
    await s.patch(a.id, { capabilities: { db: false } });
    r = await s.get(`${viewerPrefix}_sa/runtime.js`, { bearer: false });
    assert.match(r.text, /"dbEnabled":false/, 'always available, reflects the capability');
    r = await s.request('HEAD', `${viewerPrefix}_sa/runtime.js`, { bearer: false });
    assert.equal(r.status, 200);
    assert.equal(r.text, '');
    r = await s.get(`/c/${a.id}/1/${forgeCap({ id: a.id, version: 1, exp: 1000, k: 'o', epoch: 1 })}/_sa/runtime.js`, { bearer: false });
    assert.equal(r.status, 403);
    r = await s.get(`${viewerPrefix}_sa/runtime.js/`, { bearer: false });
    assert.equal(r.status, 404);
  });

  function loadRuntime(runtimeUrl, code, { currentScript = true } = {}) {
    const context = {
      fetch, URL, setTimeout, clearTimeout, console,
      document: { currentScript: currentScript ? { src: runtimeUrl } : null },
      location: { href: runtimeUrl.replace(/_sa\/runtime\.js$/, 'index.html') },
    };
    context.window = context;
    vm.createContext(context);
    vm.runInContext(code, context);
    return context.window.artifact;
  }

  test('window.artifact API works against the server', async () => {
    const a = await newArtifact({ visibility: 'link', capabilities: { db: true } });
    const runtimeUrl = `${s.base}${await contentPrefix(a.id, { viewer: true })}_sa/runtime.js`;
    const code = await (await fetch(runtimeUrl)).text();
    const art = loadRuntime(runtimeUrl, code);
    assert.equal(art.id, a.id);
    assert.equal(art.version, 1);
    assert.equal(art.isOwner, false);
    assert.equal(art.dbEnabled, true);
    assert.ok(Object.isFrozen(art));
    assert.ok(Object.isFrozen(art.db));
    assert.throws(() => { 'use strict'; art.id = 'x'; });

    const db = art.db;
    assert.deepEqual(JSON.parse(JSON.stringify(await db.collections())), []);
    const added = await db.add('todos', { title: 'write tests', done: false });
    assert.match(added.id, /^[a-z0-9]{16}$/);
    assert.equal(added.updatedBy, 'viewer');
    const set = await db.set('todos', 'my id/with?chars'.replace(/[^A-Za-z0-9_.-]/g, '-'), { title: 'second', done: true });
    assert.equal(set.id, 'my-id-with-chars');
    const merged = await db.update('todos', added.id, { done: true });
    assert.deepEqual(JSON.parse(JSON.stringify(merged.data)), { title: 'write tests', done: true });
    const listed = await db.list('todos', { where: { done: true }, limit: 10 });
    assert.equal(listed.total, 2);
    assert.equal(typeof listed.rev, 'number');
    assert.equal((await db.list('todos', { limit: 1, offset: 1 })).docs[0].id, 'my-id-with-chars');
    assert.equal((await db.get('todos', added.id)).data.title, 'write tests');
    assert.equal(await db.get('todos', 'missing'), null);
    assert.equal(await db.delete('todos', added.id), true);
    assert.equal(await db.delete('todos', added.id), false);
    const cols = await db.collections();
    assert.deepEqual(JSON.parse(JSON.stringify(cols)), [{ name: 'todos', count: 1 }]);

    await assert.rejects(db.get('bad name', 'x'), /invalid collection name/);
    await assert.rejects(db.add('', 1), /collection must be a non-empty string/);
    await assert.rejects(db.update('todos', 'my-id-with-chars', [1]), /must be a JSON object/);
    await assert.rejects(db.delete('todos'), /docId/);

    const api = await s.get(`/api/artifacts/${a.id}/db/todos/my-id-with-chars`);
    assert.equal(api.body.updatedBy, 'viewer');
  });

  test('subscribe polls and calls back when rev changes; unsubscribe stops', async () => {
    const a = await newArtifact({ capabilities: { db: true } });
    const runtimeUrl = `${s.base}${await contentPrefix(a.id)}_sa/runtime.js`;
    const art = loadRuntime(runtimeUrl, await (await fetch(runtimeUrl)).text(), { currentScript: false });
    assert.equal(art.isOwner, true);
    const calls = [];
    let notify;
    const waitFor = (n) => new Promise((resolve) => { notify = () => calls.length >= n && resolve(); notify(); });
    const unsubscribe = art.db.subscribe('feed', (docs) => { calls.push(docs.map((d) => d.data)); notify?.(); }, { intervalMs: 50 });
    await waitFor(1);
    assert.deepEqual(JSON.parse(JSON.stringify(calls[0])), []);
    await s.request('POST', `/api/artifacts/${a.id}/db/feed`, { json: { data: 'hello' } });
    await waitFor(2);
    assert.deepEqual(JSON.parse(JSON.stringify(calls[1])), ['hello']);
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(calls.length, 2, 'no callback while rev is unchanged');
    unsubscribe();
    await s.request('POST', `/api/artifacts/${a.id}/db/feed`, { json: { data: 'after' } });
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(calls.length, 2, 'stopped after unsubscribe');
  });

  test('db calls reject with the server message when the capability is off', async () => {
    const a = await newArtifact();
    const runtimeUrl = `${s.base}${await contentPrefix(a.id)}_sa/runtime.js`;
    const art = loadRuntime(runtimeUrl, await (await fetch(runtimeUrl)).text());
    assert.equal(art.dbEnabled, false);
    await assert.rejects(art.db.collections(), /not enabled/);
    await assert.rejects(art.db.get('c', 'd'), /not enabled/);
  });
});
