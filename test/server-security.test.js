// Regression tests for the security review fixes (items 1–8).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import vm from 'node:vm';
import { loadConfig, createApp } from '../src/server/index.js';
import { sanitizeNext } from '../src/server/views.js';
import {
  startTestServer, tempDir, file, viewerData, parseContentSrc, rawRequest, TOKEN, CONTENT_CSP,
} from './helpers/server-harness.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tally = (list) => list.reduce((m, v) => ((m[v] = (m[v] || 0) + 1), m), {});

async function withServer(env, overrides, fn) {
  const s = await startTestServer(env, overrides);
  try {
    return await fn(s);
  } finally {
    await s.stop({ keepData: Boolean(env.DATA_DIR) }); // a caller-provided DATA_DIR is the caller's to clean up
  }
}

async function linkArtifact(s, extra = {}) {
  const r = await s.publish({ visibility: 'link', capabilities: { db: true }, files: [file('index.html', 'x')], ...extra });
  assert.equal(r.status, 201, r.text);
  const id = r.body.artifact.id;
  const viewerPrefix = parseContentSrc(viewerData((await s.get(`/a/${id}`, { bearer: false })).text).contentSrc).prefix;
  return { id, viewerPrefix };
}

// ---------------------------------------------------------------------------------------------
describe('1. next redirect normalization', () => {
  const unsafe = [
    '/..//evil.example/', '/.//x', '/%2e%2e//x', '/a/..//x', '/a/%2e%2e//x', '/a/b/../..//x', '/%2E%2E//x', '/././/x',
    '//evil.example', '/\\evil.example', 'https://evil.example/', '/\t/evil.example', '/x\nSet-Cookie: a=b', 'x', '',
  ];
  for (const next of unsafe) {
    test(`unsafe next ${JSON.stringify(next)} → "/"`, async () => {
      assert.equal(sanitizeNext(next), '/');
    });
  }

  test('safe values are returned normalized and percent-encoded (no double encoding)', () => {
    assert.equal(sanitizeNext('/a/x?v=2#top'), '/a/x?v=2#top');
    assert.equal(sanitizeNext('/a?x=%20'), '/a?x=%20');
    assert.equal(sanitizeNext('/a/../b'), '/b');
    assert.equal(sanitizeNext('/%2e%2e/a'), '/a');
    assert.equal(sanitizeNext('/ü page'), '/%C3%BC%20page');
    assert.equal(sanitizeNext('/%2F/evil.example'), '/%2F/evil.example', 'encoded slashes are not separators');
    assert.equal(sanitizeNext('/@evil.example'), '/@evil.example');
  });

  test('owner visiting /login is redirected only to the normalized local path', async () => {
    await withServer({}, {}, async (s) => {
      for (const next of ['/..//evil.example/', '/.//x', '/%2e%2e//x', '/a/..//x']) {
        const r = await s.get(`/login?next=${encodeURIComponent(next)}`);
        assert.equal(r.status, 302, next);
        assert.equal(r.headers.get('location'), '/', next);
      }
      const r = await s.get(`/login?next=${encodeURIComponent('/a?x=%20')}`);
      assert.equal(r.headers.get('location'), '/a?x=%20');
      const r2 = await s.get(`/login?next=${encodeURIComponent('/a/b/../c')}`);
      assert.equal(r2.headers.get('location'), '/a/c');
    });
  });
});

// ---------------------------------------------------------------------------------------------
describe('2a. page-database rate limits', () => {
  test('per-client write and read limits → 429 rate_limited with Retry-After (exposed to CORS)', async () => {
    const rateLimits = {
      dbWritePerIp: { rate: 10, burst: 3 }, dbWritePerArtifact: { rate: 1000, burst: 1000 },
      dbReadPerIp: { rate: 10, burst: 5 }, dbReadPerArtifact: { rate: 1000, burst: 1000 },
    };
    await withServer({ TRUST_PROXY: '1' }, { rateLimits }, async (s) => {
      const { id, viewerPrefix } = await linkArtifact(s);
      const write = (ip, i) => s.request('POST', `${viewerPrefix}_sa/db/votes`, { bearer: false, json: { data: i }, headers: { 'cf-connecting-ip': ip } });
      const read = (ip) => s.get(`${viewerPrefix}_sa/db/votes`, { bearer: false, headers: { 'cf-connecting-ip': ip } });
      const statuses = await Promise.all([1, 2, 3, 4, 5].map((i) => write('198.51.100.1', i)));
      assert.deepEqual(tally(statuses.map((r) => r.status)), { 201: 3, 429: 2 });
      const limited = statuses.find((r) => r.status === 429);
      assert.deepEqual(limited.body, { error: 'rate_limited', message: limited.body.message });
      assert.ok(Number(limited.headers.get('retry-after')) >= 1);
      assert.equal(limited.headers.get('access-control-expose-headers'), 'Retry-After');
      assert.equal(limited.headers.get('access-control-allow-origin'), '*');
      assert.equal(limited.headers.get('content-security-policy'), CONTENT_CSP);

      assert.equal((await write('198.51.100.2', 9)).status, 201, 'other clients are unaffected');
      const reads = [];
      for (let i = 0; i < 6; i++) reads.push((await read('198.51.100.1')).status);
      assert.deepEqual(tally(reads), { 200: 5, 429: 1 }, 'reads have their own budget');

      await sleep(150); // 10 tokens/s → at least one token back
      assert.equal((await write('198.51.100.1', 10)).status, 201, 'tokens refill over time');

      for (let i = 0; i < 20; i++) {
        const r = await s.request('POST', `/api/artifacts/${id}/db/votes`, { json: { data: i }, headers: { 'cf-connecting-ip': '198.51.100.1' } });
        assert.equal(r.status, 201, 'the owner API is not rate limited');
      }
    });
  });

  test('per-artifact limit applies across clients; other artifacts are unaffected', async () => {
    const rateLimits = { dbWritePerIp: { rate: 1000, burst: 1000 }, dbWritePerArtifact: { rate: 1, burst: 4 } };
    await withServer({ TRUST_PROXY: '1' }, { rateLimits }, async (s) => {
      const a = await linkArtifact(s);
      const b = await linkArtifact(s);
      const statuses = [];
      for (let i = 0; i < 6; i++) {
        const r = await s.request('PUT', `${a.viewerPrefix}_sa/db/c/d${i}`, { bearer: false, json: { data: i }, headers: { 'cf-connecting-ip': `203.0.113.${i + 1}` } });
        statuses.push(r.status);
      }
      assert.deepEqual(statuses, [200, 200, 200, 200, 429, 429]);
      const other = await s.request('PUT', `${b.viewerPrefix}_sa/db/c/d`, { bearer: false, json: { data: 1 }, headers: { 'cf-connecting-ip': '203.0.113.1' } });
      assert.equal(other.status, 200);
    });
  });

  test('runtime: 429 rejects with status/code/retryAfter; subscribe keeps polling with backoff', async () => {
    const rateLimits = { dbWritePerIp: { rate: 5, burst: 2 }, dbReadPerIp: { rate: 2, burst: 1 } };
    await withServer({}, { rateLimits }, async (s) => {
      const { id, viewerPrefix } = await linkArtifact(s);
      const runtimeUrl = `${s.base}${viewerPrefix}_sa/runtime.js`;
      const context = { fetch, URL, setTimeout, clearTimeout, console, document: { currentScript: { src: runtimeUrl } }, location: { href: runtimeUrl } };
      context.window = context;
      vm.createContext(context);
      vm.runInContext(await (await fetch(runtimeUrl)).text(), context);
      const db = context.window.artifact.db;

      await db.add('c', 1);
      await db.add('c', 2);
      const err = await db.add('c', 3).then(() => null, (e) => e);
      assert.ok(err, 'third write in a burst of 2 is rejected');
      assert.equal(err.status, 429);
      assert.equal(err.code, 'rate_limited');
      assert.ok(err.retryAfter >= 1, `retryAfter ${err.retryAfter}`);

      const seen = [];
      const errors = [];
      const unsubscribe = db.subscribe('feed', (docs) => seen.push(docs.map((d) => d.data)), {
        intervalMs: 250, onError: (e) => errors.push(e),
      });
      await sleep(700);
      await s.request('POST', `/api/artifacts/${id}/db/feed`, { json: { data: 'late' } });
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !seen.some((d) => d.includes('late'))) await sleep(50);
      unsubscribe();
      assert.ok(errors.some((e) => e.status === 429 && e.retryAfter >= 1), 'polling hit the read limit');
      assert.ok(seen.some((d) => d.includes('late')), 'and still delivered the update afterwards');
    });
  });
});

// ---------------------------------------------------------------------------------------------
describe('2b/2c. coalesced db.json flushes and size tracking', () => {
  test('many writes → few flushes; db.json catches up; restart keeps everything', async () => {
    const dataDir = tempDir();
    const s = await startTestServer({ DATA_DIR: dataDir });
    let id;
    try {
      ({ id } = await linkArtifact(s));
      const before = s.app.db.stats.flushes;
      const started = Date.now();
      for (let i = 0; i < 60; i++) {
        const r = await s.request('PUT', `/api/artifacts/${id}/db/hot/x`, { json: { data: i } });
        assert.equal(r.status, 200);
      }
      const elapsed = Date.now() - started;
      await sleep(1100);
      const flushes = s.app.db.stats.flushes - before;
      assert.ok(flushes >= 1 && flushes <= Math.ceil(elapsed / 500) + 2, `${flushes} flushes for 60 writes in ${elapsed} ms`);
      const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'artifacts', id, 'db.json'), 'utf8'));
      assert.equal(onDisk.rev, 60);
      assert.equal(onDisk.collections.hot.x.data, 59);

      for (let i = 0; i < 5; i++) await s.request('POST', `/api/artifacts/${id}/db/late`, { json: { data: i } });
    } finally {
      await s.stop({ keepData: true }); // close() flushes pending writes
    }
    const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'artifacts', id, 'db.json'), 'utf8'));
    assert.equal(onDisk.rev, 65, 'pending writes were flushed on close');
    const s2 = await startTestServer({ DATA_DIR: dataDir });
    try {
      const r = await s2.get(`/api/artifacts/${id}/db`);
      assert.deepEqual(r.body, { collections: [{ name: 'hot', count: 1 }, { name: 'late', count: 5 }], rev: 65 });
      assert.equal((await s2.get(`/api/artifacts/${id}/db/hot/x`)).body.data, 59);
    } finally {
      await s2.stop();
    }
  });

  test('deleting an artifact drops its unflushed writes (no db.json resurrection, no errors)', async () => {
    const lines = [];
    await withServer({}, { log: (line, level) => lines.push([level, line]) }, async (s) => {
      const { id } = await linkArtifact(s);
      await s.request('POST', `/api/artifacts/${id}/db/c`, { json: { data: 1 } });
      await s.request('POST', `/api/artifacts/${id}/db/c`, { json: { data: 2 } });
      assert.equal((await s.request('DELETE', `/api/artifacts/${id}`)).status, 204);
      await sleep(700);
      await s.app.db.flushAll();
      assert.equal(fs.existsSync(path.join(s.dataDir, 'artifacts', id)), false);
      assert.equal(s.app.db.entries.has(id), false);
      assert.deepEqual(lines.filter(([level]) => level === 'error'), []);
    });
  });

  test('tracked database size always equals the serialized size', async () => {
    await withServer({}, {}, async (s) => {
      const { id } = await linkArtifact(s);
      const api = `/api/artifacts/${id}/db`;
      const check = async (step) => {
        const { tracked, actual } = await s.app.db.sizeInfo(id);
        assert.equal(tracked, actual, `after ${step}`);
      };
      await check('empty');
      const samples = [1, 'é "quoted" \\ back\u2028slash', { nested: { a: [1, 2, { b: null }] }, '__proto__': 1 }, [true, false],
        null, 'x'.repeat(1000), { emoji: '🙂', ctl: '\u0001\u001f' }];
      let n = 0;
      for (const data of samples) {
        await s.request('POST', `${api}/c${n % 3}`, { json: { data } });
        await check(`add #${n}`);
        await s.request('PUT', `${api}/c${n % 2}/doc${n}`, { json: { data } });
        await check(`put #${n}`);
        n++;
      }
      await s.request('PUT', `${api}/c0/doc0`, { json: { data: 'replaced with something longer than before' } });
      await check('replace');
      await s.request('PATCH', `${api}/c1/merge`, { json: { data: { a: 1 } } });
      await s.request('PATCH', `${api}/c1/merge`, { json: { data: { b: 'two' } } });
      await check('merge');
      await s.request('DELETE', `${api}/c0/doc0`);
      await check('delete doc');
      await s.request('DELETE', `${api}/c2`);
      await check('drop collection');
      const list = (await s.get(`${api}/c1`)).body.docs;
      for (const d of list) await s.request('DELETE', `${api}/c1/${d.id}`);
      await check('emptied a collection');
      for (let i = 0; i < 12; i++) await s.request('POST', `${api}/rev`, { json: { data: i } }); // rev digit growth
      await check('rev grew');
    });
  });

  test('deeply nested data is refused with 400 (flushes can never hit the stack limit)', async () => {
    const dataDir = tempDir();
    let id;
    const nest = (depth) => '['.repeat(depth - 1) + '{"a":1}' + ']'.repeat(depth - 1);
    await withServer({ DATA_DIR: dataDir }, {}, async (s) => {
      let viewerPrefix;
      ({ id, viewerPrefix } = await linkArtifact(s));
      for (const p of [`/api/artifacts/${id}/db/deep/ok`, `${viewerPrefix}_sa/db/deep/ok2`]) {
        const opts = { bearer: !p.startsWith('/c/'), headers: { 'content-type': 'application/json' } };
        let r = await s.request('PUT', p, { ...opts, body: `{"data":${nest(100)}}` });
        assert.equal(r.status, 200, `${p}: 100 levels are fine`);
        r = await s.request('PUT', p, { ...opts, body: `{"data":${nest(101)}}` });
        assert.equal(r.status, 400, `${p}: 101 levels`);
        assert.match(r.body.message, /nested too deeply/);
        r = await s.request('PUT', p, { ...opts, body: `{"data":${'['.repeat(20000)}${']'.repeat(20000)}}` });
        assert.equal(r.status, 400, `${p}: 20000 levels → 400, not 500`);
      }
      const merged = await s.request('PATCH', `/api/artifacts/${id}/db/deep/m`, { headers: { 'content-type': 'application/json' }, body: `{"data":{"x":${nest(100)}}}` });
      assert.equal(merged.status, 400, 'merged document depth is checked too');
    });
    await withServer({ DATA_DIR: dataDir }, {}, async (s) => {
      const r = await s.get(`/api/artifacts/${id}/db/deep`);
      assert.equal(r.status, 200);
      assert.equal(r.body.total, 2, 'the 100-level documents were flushed and reload fine');
    });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  test('the size limit still applies exactly (no full re-serialization needed)', async () => {
    await withServer({ DB_MAX_KB: '8' }, {}, async (s) => {
      const { id } = await linkArtifact(s);
      let r;
      let i = 0;
      do {
        r = await s.request('PUT', `/api/artifacts/${id}/db/fill/d${i++}`, { json: { data: 'y'.repeat(500) } });
      } while (r.status === 200 && i < 100);
      assert.equal(r.status, 413);
      const { tracked, actual } = await s.app.db.sizeInfo(id);
      assert.equal(tracked, actual);
      assert.ok(actual <= 8 * 1024, `${actual} bytes`);
      assert.ok(actual > 8 * 1024 - 600, 'filled close to the limit');
    });
  });
});

// ---------------------------------------------------------------------------------------------
function slowLogin(base, secret, ip, { delayMs = 200, agent } = {}) {
  const u = new URL(base);
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ secret });
    const req = http.request({
      host: u.hostname, port: u.port, method: 'POST', path: '/api/login', agent,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'x-sa-csrf': '1', 'cf-connecting-ip': ip },
    }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.flushHeaders();
    setTimeout(() => req.end(body), delayMs);
  });
}

describe('3. login rate limiting', () => {
  test('200 concurrent wrong guesses from one client: at most 10 are evaluated', async () => {
    await withServer({ TRUST_PROXY: '1', ADMIN_PASSWORD: 'correct horse battery staple' }, {}, async (s) => {
      const agent = new http.Agent({ keepAlive: true, maxSockets: 250 });
      try {
        const results = await Promise.all(Array.from({ length: 200 }, (_, i) => slowLogin(s.base, `wrong-${i}`, '198.51.100.77', { agent })));
        const counts = tally(results);
        assert.ok((counts[401] || 0) <= 10, JSON.stringify(counts));
        assert.equal((counts[401] || 0) + (counts[429] || 0), 200, JSON.stringify(counts));
        const right = await slowLogin(s.base, 'correct horse battery staple', '198.51.100.77', { agent });
        assert.equal(right, 429, 'blocked client cannot log in even with the right password');
        assert.equal(await slowLogin(s.base, 'correct horse battery staple', '198.51.100.78', { agent }), 204);
      } finally {
        agent.destroy();
      }
    });
  });

  test('global budget: 100 failed logins across all clients → 429 for /api/login only', async () => {
    await withServer({ TRUST_PROXY: '1' }, {}, async (s) => {
      for (let i = 0; i < 100; i++) {
        const r = await s.request('POST', '/api/login', { bearer: false, json: { secret: `wrong-${i}` },
          headers: { 'x-sa-csrf': '1', 'cf-connecting-ip': `2001:db8:${i.toString(16)}::1` } });
        assert.equal(r.status, 401, `attempt ${i + 1}`);
      }
      const blocked = await s.request('POST', '/api/login', { bearer: false, json: { secret: TOKEN },
        headers: { 'x-sa-csrf': '1', 'cf-connecting-ip': '192.0.2.200' } });
      assert.equal(blocked.status, 429, 'even a fresh client with the right secret');
      assert.equal(blocked.body.error, 'rate_limited');
      assert.ok(Number(blocked.headers.get('retry-after')) > 0);
      const bearer = await s.get('/api/artifacts', { headers: { 'cf-connecting-ip': '192.0.2.201' } });
      assert.equal(bearer.status, 200, 'bearer auth is unaffected');
    });
  });

  test('ADMIN_PASSWORD must be at least 16 characters', () => {
    assert.throws(() => loadConfig({ ADMIN_TOKEN: TOKEN, ADMIN_PASSWORD: 'hunter2' }), /ADMIN_PASSWORD is too short/);
    assert.throws(() => loadConfig({ ADMIN_TOKEN: TOKEN, ADMIN_PASSWORD: 'x'.repeat(15) }), /at least 16/);
    assert.equal(loadConfig({ ADMIN_TOKEN: TOKEN, ADMIN_PASSWORD: 'x'.repeat(16) }).adminPassword, 'x'.repeat(16));
    assert.equal(loadConfig({ ADMIN_TOKEN: TOKEN, ADMIN_PASSWORD: '' }).adminPassword, null, 'empty = unset');
    assert.throws(() => createApp({ ...loadConfig({ ADMIN_TOKEN: TOKEN, DATA_DIR: tempDir() }), adminPassword: 'short', log: false }), /ADMIN_PASSWORD/);
  });
});

// ---------------------------------------------------------------------------------------------
describe('4. control characters in metadata', () => {
  const ESC = '\u001b';
  test('stripped from title, description, icon, label, extracted <title> and PATCH values', async () => {
    await withServer({}, {}, async (s) => {
      let r = await s.publish({
        title: `ok${ESC}]52;c;ZWNobw==\u0007${ESC}[2J\u009b31m‮evil⁦`,
        description: `line one\nline two\ttabbed\u0000\u007f\u0085`,
        icon: `ch${ESC}[1mart`,
        label: `l\u0008abel⁩`,
        files: [file('index.html', 'x')],
      });
      assert.equal(r.status, 201, r.text);
      let a = r.body.artifact;
      assert.equal(a.title, 'ok]52;c;ZWNobw==[2J31mevil');
      assert.equal(a.description, 'line one line two tabbed');
      assert.equal(a.icon, 'ch[1mart');
      assert.equal(a.versions[0].label, 'label');

      r = await s.publish({ files: [file('index.html', `<title>t${ESC}[1mBOLD‮</title>`)] });
      assert.equal(r.body.artifact.title, 't[1mBOLD');
      r = await s.publish({ fallbackTitle: 'fallback', files: [file('index.html', `<title>${ESC}\u0007</title>`)] });
      assert.equal(r.body.artifact.title, 'fallback', 'a title of only control characters counts as empty');

      r = await s.patch(a.id, { title: `new${ESC}[0m`, description: `d⁧x` });
      assert.equal(r.body.title, 'new[0m');
      assert.equal(r.body.description, 'dx');
      r = await s.request('POST', `/api/artifacts?title=${encodeURIComponent(`raw${ESC}[31m`)}`, { body: '<p>x</p>', headers: { 'content-type': 'text/html' } });
      assert.equal(r.body.artifact.title, 'raw[31m');
      a = (await s.get('/api/artifacts')).body.artifacts;
      assert.ok(a.every((x) => !/[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/.test(x.title + x.description + x.icon)));
    });
  });

  test('C1 and bidi controls are rejected in file paths', async () => {
    await withServer({}, {}, async (s) => {
      for (const p of ['a\u009bb.html', 'x‮cod.exe', 'dir⁦/a.txt']) {
        const r = await s.publish({ files: [file('index.html', 'x'), file(p, 'y')] });
        assert.equal(r.status, 400, JSON.stringify(p));
      }
    });
  });
});

// ---------------------------------------------------------------------------------------------
describe('5. body limits and timeouts', () => {
  test('login bodies are limited to 4 KB (not counted as a failed login)', async () => {
    await withServer({ TRUST_PROXY: '1' }, {}, async (s) => {
      const big = await s.request('POST', '/api/login', { bearer: false, json: { secret: 'x'.repeat(5000) },
        headers: { 'x-sa-csrf': '1', 'cf-connecting-ip': '192.0.2.10' } });
      assert.equal(big.status, 413);
      assert.equal(big.body.error, 'too_large');
      assert.equal(s.app.app.auth.limiter.retryAfter('192.0.2.10'), 0);
      const ok = await s.request('POST', '/api/login', { bearer: false, json: { secret: TOKEN, pad: 'p'.repeat(3000) },
        headers: { 'x-sa-csrf': '1', 'cf-connecting-ip': '192.0.2.10' } });
      assert.equal(ok.status, 204);
    });
  });

  test('db write bodies are limited to 96 KB on both the page path and the owner API', async () => {
    await withServer({}, {}, async (s) => {
      const { id, viewerPrefix } = await linkArtifact(s);
      for (const p of [`${viewerPrefix}_sa/db/c/d`, `/api/artifacts/${id}/db/c/d`]) {
        let r = await s.request('PUT', p, { bearer: !p.startsWith('/c/'), json: { data: 'small', pad: 'x'.repeat(100 * 1024) } });
        assert.equal(r.status, 413, `${p}: a 100 KB body is refused before parsing, even with small data`);
        assert.equal(r.body.error, 'too_large');
        r = await s.request('PUT', p, { bearer: !p.startsWith('/c/'), json: { data: 'x'.repeat(80 * 1024) } });
        assert.equal(r.status, 413, 'under the body limit but over the 64 KB doc limit');
        r = await s.request('PUT', p, { bearer: !p.startsWith('/c/'), json: { data: 'x'.repeat(60 * 1024) } });
        assert.equal(r.status, 200);
      }
    });
  });

  test('headersTimeout is 30 s (keep-alive stays above the proxy pool timeout)', async () => {
    await withServer({}, {}, async (s) => {
      assert.equal(s.server.headersTimeout, 30_000);
      assert.equal(s.server.keepAliveTimeout, 95_000);
    });
  });
});

// ---------------------------------------------------------------------------------------------
describe('6. sessions end when ADMIN_TOKEN or ADMIN_PASSWORD rotate', () => {
  test('even with an unchanged SESSION_SECRET', async () => {
    const dataDir = tempDir();
    const SECRET = 'fixed-session-secret-0123456789';
    const PASSWORD = 'first password, long enough';
    const login = async (s, secret) => {
      const r = await s.request('POST', '/api/login', { bearer: false, json: { secret }, headers: { 'x-sa-csrf': '1' } });
      assert.equal(r.status, 204);
      return r.headers.getSetCookie()[0].split(';')[0];
    };
    const owner = async (s, cookie) => (await s.get('/api/me', { bearer: false, headers: { cookie } })).body.owner;
    let cookie;
    await withServer({ DATA_DIR: dataDir, SESSION_SECRET: SECRET, ADMIN_PASSWORD: PASSWORD }, {}, async (s) => {
      cookie = await login(s, PASSWORD);
      assert.equal(await owner(s, cookie), true);
    });
    await withServer({ DATA_DIR: dataDir, SESSION_SECRET: SECRET, ADMIN_PASSWORD: PASSWORD }, {}, async (s) => {
      assert.equal(await owner(s, cookie), true, 'a plain restart keeps sessions');
    });
    await withServer({ DATA_DIR: dataDir, SESSION_SECRET: SECRET, ADMIN_PASSWORD: 'second password, also long' }, {}, async (s) => {
      assert.equal(await owner(s, cookie), false, 'password rotation signs out');
    });
    await withServer({ DATA_DIR: dataDir, SESSION_SECRET: SECRET, ADMIN_PASSWORD: PASSWORD, ADMIN_TOKEN: 'rotated-admin-token-abcdefghijkl' }, {}, async (s) => {
      assert.equal(await owner(s, cookie), false, 'token rotation signs out');
      const r = await s.get('/api/artifacts', { bearer: false, headers: { cookie } });
      assert.equal(r.status, 401);
    });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------------------------
describe('7. Secure cookie and HSTS', () => {
  const HSTS = 'max-age=31536000';
  const loginRaw = (s, headers) => rawRequest(s.base, {
    method: 'POST', path: '/api/login', body: JSON.stringify({ secret: TOKEN }),
    headers: { 'content-type': 'application/json', 'x-sa-csrf': '1', ...headers },
  });

  test('request addressed to an https PUBLIC_URL host counts as HTTPS', async () => {
    await withServer({ PUBLIC_URL: 'https://Art.Example.test' }, {}, async (s) => {
      let r = await loginRaw(s, { host: 'art.example.test' });
      assert.equal(r.status, 204);
      assert.match(r.headers['set-cookie'][0], /; Secure$/);
      assert.equal(r.headers['strict-transport-security'], HSTS);
      r = await loginRaw(s, { host: 'ART.example.test:443' });
      assert.match(r.headers['set-cookie'][0], /; Secure$/);
      for (const p of ['/api/me', '/healthz', '/nope', '/login']) {
        r = await rawRequest(s.base, { path: p, headers: { host: 'art.example.test' } });
        assert.equal(r.headers['strict-transport-security'], HSTS, p);
        assert.ok(!/includeSubDomains/i.test(r.headers['strict-transport-security']));
      }
      const { viewerPrefix } = await (async () => {
        const pub = await s.publish({ visibility: 'link', files: [file('index.html', 'x')] });
        return { viewerPrefix: parseContentSrc(viewerData((await s.get(`/a/${pub.body.artifact.id}`, { bearer: false })).text).contentSrc).prefix };
      })();
      r = await rawRequest(s.base, { path: `${viewerPrefix}index.html`, headers: { host: 'art.example.test' } });
      assert.equal(r.headers['strict-transport-security'], HSTS, 'content responses too');

      r = await loginRaw(s, { host: `127.0.0.1:${s.port}` });
      assert.doesNotMatch(r.headers['set-cookie'][0], /Secure/);
      assert.equal(r.headers['strict-transport-security'], undefined);
      r = await loginRaw(s, { host: 'other.example.test' });
      assert.equal(r.headers['strict-transport-security'], undefined);
    });
  });

  test('trusted X-Forwarded-Proto: https also enables HSTS; plain http never does', async () => {
    await withServer({ TRUST_PROXY: '1' }, {}, async (s) => {
      let r = await rawRequest(s.base, { path: '/api/me', headers: { 'x-forwarded-proto': 'https' } });
      assert.equal(r.headers['strict-transport-security'], HSTS);
      r = await rawRequest(s.base, { path: '/api/me' });
      assert.equal(r.headers['strict-transport-security'], undefined);
    });
    await withServer({}, {}, async (s) => {
      const r = await rawRequest(s.base, { path: '/api/me', headers: { 'x-forwarded-proto': 'https' } });
      assert.equal(r.headers['strict-transport-security'], undefined, 'untrusted header ignored');
    });
  });

  test('an http PUBLIC_URL never turns on Secure/HSTS by host', async () => {
    await withServer({ PUBLIC_URL: 'http://art.example.test' }, {}, async (s) => {
      const r = await loginRaw(s, { host: 'art.example.test' });
      assert.doesNotMatch(r.headers['set-cookie'][0], /Secure/);
      assert.equal(r.headers['strict-transport-security'], undefined);
    });
  });
});

// ---------------------------------------------------------------------------------------------
describe('8. dot-files cannot be published', () => {
  test('any path segment starting with "." → 400 with a clear message', async () => {
    await withServer({}, {}, async (s) => {
      for (const p of ['.env', '.git/config', '.git/hooks/pre-commit', '.well-known/security.txt', 'a/.hidden/b.txt', 'sub/.htaccess']) {
        const r = await s.publish({ files: [file('index.html', 'x'), file(p, 'secret')] });
        assert.equal(r.status, 400, p);
        assert.match(r.body.message, /must not start with "\."/, p);
      }
      let r = await s.publish({ entry: '.index.html', files: [file('.index.html', 'x')] });
      assert.equal(r.status, 400);
      r = await s.publish({ files: [file('index.html', 'x'), file('a.b/c..d/e.', 'ok'), file('_sa.css', 'ok')] });
      assert.equal(r.status, 201, 'dots elsewhere in a segment are fine');
    });
  });

  test('legacy dot-files already in meta.json still load and can be removed', async () => {
    const dataDir = tempDir();
    let id;
    await withServer({ DATA_DIR: dataDir }, {}, async (s) => {
      id = (await s.publish({ files: [file('index.html', 'x'), file('legacy.txt', 'old')] })).body.artifact.id;
    });
    const metaPath = path.join(dataDir, 'artifacts', id, 'meta.json');
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    meta.versions[0].files.find((f) => f.path === 'legacy.txt').path = '.legacy';
    fs.writeFileSync(metaPath, JSON.stringify(meta));
    await withServer({ DATA_DIR: dataDir }, {}, async (s) => {
      const detail = await s.get(`/api/artifacts/${id}`);
      assert.equal(detail.status, 200, 'artifact is not skipped at startup');
      assert.deepEqual(detail.body.versions[0].files.map((f) => f.path), ['index.html', '.legacy']);
      const r = await s.update(id, { remove: ['.legacy'], files: [] });
      assert.equal(r.status, 200, r.text);
      assert.deepEqual(r.body.artifact.versions[1].files.map((f) => f.path), ['index.html']);
    });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
});
