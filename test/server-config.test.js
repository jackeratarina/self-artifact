// loadConfig, startServer/main lifecycle, logging, static assets, internal error handling.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig, startServer, createApp } from '../src/server/index.js';
import { startTestServer, tempDir, file, TOKEN, viewerData, rawRequest } from './helpers/server-harness.js';

const ENTRY = fileURLToPath(new URL('../src/server/index.js', import.meta.url));

describe('loadConfig', () => {
  test('defaults', () => {
    const c = loadConfig({ ADMIN_TOKEN: TOKEN });
    assert.equal(c.adminToken, TOKEN);
    assert.equal(c.adminPassword, null);
    assert.equal(c.sessionSecret, null);
    assert.equal(c.port, 8080);
    assert.equal(c.host, '127.0.0.1');
    assert.equal(c.dataDir, path.resolve('./data'));
    assert.equal(c.publicUrl, 'http://localhost:8080');
    assert.equal(c.publicUrlExplicit, false);
    assert.equal(c.contentUrl, null);
    assert.equal(c.trustProxy, false);
    assert.equal(c.maxFileMb, 25);
    assert.equal(c.maxPublishMb, 64);
    assert.equal(c.maxFiles, 500);
    assert.equal(c.contentTokenTtlHours, 24);
    assert.equal(c.dbMaxKb, 2048);
    assert.equal(c.log, true);
  });

  test('parsing', () => {
    const c = loadConfig({
      ADMIN_TOKEN: TOKEN, ADMIN_PASSWORD: 'a long enough password', SESSION_SECRET: 'secret', PORT: '9090', HOST: '0.0.0.0', DATA_DIR: '/tmp/x',
      PUBLIC_URL: 'https://Art.Example.com/', CONTENT_URL: 'https://usercontent.example.com//', TRUST_PROXY: 'TRUE',
      MAX_FILE_MB: '1.5', MAX_PUBLISH_MB: '10', MAX_FILES: '20', CONTENT_TOKEN_TTL_HOURS: '2', DB_MAX_KB: '64', UNRELATED: 'x',
    });
    assert.equal(c.adminPassword, 'a long enough password');
    assert.equal(c.sessionSecret, 'secret');
    assert.equal(c.port, 9090);
    assert.equal(c.host, '0.0.0.0');
    assert.equal(c.dataDir, '/tmp/x');
    assert.equal(c.publicUrl, 'https://art.example.com');
    assert.equal(c.publicUrlExplicit, true);
    assert.equal(c.contentUrl, 'https://usercontent.example.com');
    assert.equal(c.trustProxy, true);
    assert.equal(c.maxFileMb, 1.5);
    assert.equal(c.maxFiles, 20);
    assert.equal(loadConfig({ ADMIN_TOKEN: TOKEN, TRUST_PROXY: '1' }).trustProxy, true);
    assert.equal(loadConfig({ ADMIN_TOKEN: TOKEN, TRUST_PROXY: 'no' }).trustProxy, false);
    assert.equal(loadConfig({ ADMIN_TOKEN: TOKEN, PORT: '0' }).port, 0);
    assert.equal(loadConfig({ ADMIN_TOKEN: TOKEN, PUBLIC_URL: '' }).publicUrlExplicit, false, 'empty = unset');
  });

  test('errors', () => {
    assert.throws(() => loadConfig({}), /ADMIN_TOKEN is required/);
    assert.throws(() => loadConfig({ ADMIN_TOKEN: 'short' }), /at least 24/);
    assert.throws(() => loadConfig({ ADMIN_TOKEN: 'has spaces in it but is long enough' }), /printable ASCII/);
    for (const [k, v] of [['PORT', 'abc'], ['PORT', '70000'], ['PORT', '-1'], ['MAX_FILE_MB', '0'], ['MAX_FILES', '1.5'],
      ['DB_MAX_KB', 'x'], ['PUBLIC_URL', 'not a url'], ['PUBLIC_URL', 'ftp://x.example'], ['CONTENT_URL', 'https://x.example/?q=1']]) {
      assert.throws(() => loadConfig({ ADMIN_TOKEN: TOKEN, [k]: v }), new RegExp(k), `${k}=${v}`);
    }
  });
});

describe('startServer', () => {
  test('port 0: real port, derived publicUrl, idempotent close', async () => {
    const dataDir = tempDir();
    const srv = await startServer({ ...loadConfig({ ADMIN_TOKEN: TOKEN, PORT: '0', DATA_DIR: dataDir }), log: false });
    try {
      assert.ok(srv.port > 0);
      assert.equal(srv.url, `http://127.0.0.1:${srv.port}`);
      assert.equal(srv.publicUrl, `http://localhost:${srv.port}`);
      const me = await (await fetch(`${srv.url}/api/me`)).json();
      assert.equal(me.publicUrl, `http://localhost:${srv.port}`);
      assert.ok(srv.store);
      assert.ok(srv.server instanceof http.Server);
    } finally {
      await Promise.all([srv.close(), srv.close()]);
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('explicit PUBLIC_URL is kept; createApp handler works with a plain http server', async () => {
    const dataDir = tempDir();
    const app = createApp({ ...loadConfig({ ADMIN_TOKEN: TOKEN, DATA_DIR: dataDir, PUBLIC_URL: 'https://a.example' }), log: false });
    const server = http.createServer(app.handler);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const me = await (await fetch(`http://127.0.0.1:${server.address().port}/api/me`)).json();
      assert.equal(me.publicUrl, 'https://a.example');
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await app.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('config overrides are validated', async () => {
    const base = loadConfig({ ADMIN_TOKEN: TOKEN, DATA_DIR: tempDir() });
    assert.throws(() => createApp({ ...base, adminToken: 'short' }), /ADMIN_TOKEN/);
    assert.throws(() => createApp({ ...base, maxFiles: 0 }), /maxFiles/);
  });

  test('listen errors reject', async () => {
    const a = await startTestServer();
    try {
      await assert.rejects(startServer({ ...loadConfig({ ADMIN_TOKEN: TOKEN, PORT: String(a.port), DATA_DIR: a.dataDir }), log: false }), /EADDRINUSE/);
    } finally {
      await a.stop();
    }
  });
});

describe('logging', () => {
  test('one line per request; capabilities redacted; no query strings; /healthz skipped; no secrets', async () => {
    const lines = [];
    const s = await startTestServer({}, { log: (line, level) => lines.push({ line, level }) });
    try {
      const { body } = await s.publish({ files: [file('index.html', 'x')] });
      const src = viewerData((await s.get(`/a/${body.artifact.id}?v=1&secret=shh`)).text).contentSrc;
      await s.get(src, { bearer: false });
      await s.get('/healthz');
      await s.request('POST', '/api/login', { bearer: false, json: { secret: 'my-wrong-secret' }, headers: { 'x-sa-csrf': '1' } });
      await new Promise((resolve) => setTimeout(resolve, 50));
      const requestLines = lines.filter((l) => l.level === 'info').map((l) => l.line);
      const re = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z (GET|POST) (\S+) (\d{3}) (\d+)ms$/;
      for (const l of requestLines) assert.match(l, re);
      const paths = requestLines.map((l) => re.exec(l).slice(1, 4).join(' '));
      assert.deepEqual(paths, [
        'POST /api/artifacts 201',
        `GET /a/${body.artifact.id} 200`,
        `GET /c/${body.artifact.id}/1/***/index.html 200`,
        'POST /api/login 401',
      ]);
      const all = lines.map((l) => l.line).join('\n');
      assert.ok(!all.includes(TOKEN));
      assert.ok(!all.includes('my-wrong-secret'));
      assert.ok(!all.includes(src.split('/')[4]));
      assert.ok(!all.includes('shh'));
    } finally {
      await s.stop();
    }
  });
});

describe('assets', () => {
  test('static assets from the assets dir with strict names', async () => {
    const assetsDir = tempDir('sa-assets-');
    fs.writeFileSync(path.join(assetsDir, 'app.css'), 'body{}');
    fs.writeFileSync(path.join(assetsDir, 'app.js'), 'void 0');
    fs.writeFileSync(path.join(assetsDir, 'favicon.svg'), '<svg/>');
    fs.mkdirSync(path.join(assetsDir, 'sub.css'));
    const s = await startTestServer({}, { assetsDir });
    try {
      let r = await s.get('/assets/app.css?v=0.1.0', { bearer: false });
      assert.equal(r.status, 200);
      assert.equal(r.text, 'body{}');
      assert.equal(r.headers.get('content-type'), 'text/css; charset=utf-8');
      assert.equal(r.headers.get('cache-control'), 'public, max-age=86400');
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
      r = await s.get('/assets/app.js', { bearer: false });
      assert.equal(r.headers.get('content-type'), 'text/javascript; charset=utf-8');
      r = await s.get('/favicon.ico', { bearer: false });
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('content-type'), 'image/svg+xml');
      assert.equal(r.text, '<svg/>');
      for (const p of ['/assets/missing.css', '/assets/App.css', '/assets/.hidden.css', '/assets/app.txt', '/assets/sub.css',
        '/assets/x/app.css', '/assets/', '/assets/%2e%2e%2fpackage.json']) {
        r = await s.get(p, { bearer: false });
        assert.equal(r.status, 404, p);
      }
      r = await s.raw({ path: '/assets/../package.json' });
      assert.equal(r.status, 404);
      r = await s.request('POST', '/assets/app.css', { bearer: false });
      assert.equal(r.status, 405);
    } finally {
      await s.stop();
      fs.rmSync(assetsDir, { recursive: true, force: true });
    }
  });
});

describe('internal errors', () => {
  test('a failing handler → 500 internal without details; the server keeps serving', async () => {
    const lines = [];
    const s = await startTestServer({}, { log: (line, level) => lines.push({ line, level }) });
    try {
      const { body } = await s.publish({ capabilities: { db: true }, files: [file('index.html', 'x'), file('b.css', 'b')] });
      const id = body.artifact.id;
      const blob = body.artifact.versions[0].files.find((f) => f.path === 'b.css').sha256;
      fs.rmSync(path.join(s.dataDir, 'artifacts', id, 'blobs', blob));
      let r = await s.get(`/api/artifacts/${id}/files/b.css`);
      assert.equal(r.status, 500);
      assert.deepEqual(r.body, { error: 'internal', message: 'internal server error' });
      const src = viewerData((await s.get(`/a/${id}`)).text).contentSrc;
      r = await s.get(src.replace('index.html', 'b.css'), { bearer: false });
      assert.equal(r.status, 500);
      assert.ok(!r.text.includes('ENOENT') && !r.text.includes('/'), r.text);

      fs.writeFileSync(path.join(s.dataDir, 'artifacts', id, 'db.json'), '{ not json');
      r = await s.get(`/api/artifacts/${id}/db`);
      assert.equal(r.status, 500);
      assert.equal(r.body.error, 'internal');
      assert.ok(!JSON.stringify(r.body).includes('at '), 'no stack trace');

      assert.equal((await s.get('/api/artifacts')).status, 200);
      assert.ok(lines.some((l) => l.level === 'error'), 'errors are logged server-side');
    } finally {
      await s.stop();
    }
  });

  test('aborted uploads and garbage requests do not crash the server', async () => {
    const s = await startTestServer();
    try {
      await new Promise((resolve) => {
        const req = http.request(`${s.base}/api/artifacts`, { method: 'POST', headers: { ...s.auth, 'content-type': 'application/json', 'content-length': '1000' } });
        req.on('error', () => resolve());
        req.write('{"files": [');
        setTimeout(() => { req.destroy(); resolve(); }, 50);
      });
      const r = await rawRequest(s.base, { path: '/c/%', method: 'GET' });
      assert.equal(r.status, 404);
      assert.equal((await s.get('/healthz')).status, 200);
    } finally {
      await s.stop();
    }
  });
});

function spawnServer(env) {
  const child = spawn(process.execPath, [ENTRY], { env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal, out, err })));
  const listening = new Promise((resolve, reject) => {
    const check = () => {
      const m = /listening on (http:\/\/\S+)/.exec(out);
      if (m) resolve(m[1]);
    };
    child.stdout.on('data', check);
    exited.then((r) => reject(new Error(`exited early: ${r.code} ${r.err}`)));
  });
  listening.catch(() => {}); // awaited only by tests that expect the server to start
  return { child, exited, listening, output: () => ({ out, err }) };
}

describe('main()', () => {
  test('missing ADMIN_TOKEN → exit code 1 with a clear message', async () => {
    const p = spawnServer({ PORT: '0', DATA_DIR: tempDir() });
    const r = await p.exited;
    assert.equal(r.code, 1);
    assert.match(r.err, /^self-artifact: ADMIN_TOKEN is required/);
  });

  test('graceful shutdown on SIGTERM waits for in-flight requests', async () => {
    const dataDir = tempDir();
    const p = spawnServer({ ADMIN_TOKEN: TOKEN, PORT: '0', DATA_DIR: dataDir });
    const url = await p.listening;
    assert.equal((await fetch(`${url}/healthz`)).status, 200);
    const body = JSON.stringify({ title: 'during shutdown', files: [file('index.html', 'x')] });
    const response = new Promise((resolve, reject) => {
      const req = http.request(`${url}/api/artifacts`, {
        method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      }, (res) => {
        let text = '';
        res.on('data', (d) => { text += d; });
        res.on('end', () => resolve({ status: res.statusCode, text }));
      });
      req.on('error', reject);
      req.write(body.slice(0, 10));
      setTimeout(() => {
        p.child.kill('SIGTERM');
        setTimeout(() => req.end(body.slice(10)), 200);
      }, 100);
    });
    const res = await response;
    assert.equal(res.status, 201, res.text);
    const r = await p.exited;
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /SIGTERM received, shutting down/);
    const ids = fs.readdirSync(path.join(dataDir, 'artifacts'));
    assert.equal(ids.length, 1, 'the in-flight publish was persisted');
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  test('SIGINT also stops the server', async () => {
    const dataDir = tempDir();
    const p = spawnServer({ ADMIN_TOKEN: TOKEN, PORT: '0', DATA_DIR: dataDir });
    await p.listening;
    p.child.kill('SIGINT');
    const r = await p.exited;
    assert.equal(r.code, 0);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
});

describe('agent guide', () => {
  test('GET /skill.md: public skill file with this server\'s URL filled in', async () => {
    const s = await startTestServer({ PUBLIC_URL: 'https://sa.example.test' });
    try {
      const r = await s.get('/skill.md', { bearer: false });
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('content-type'), 'text/plain; charset=utf-8');
      assert.equal(r.headers.get('access-control-allow-origin'), '*');
      assert.equal(r.headers.get('x-robots-tag'), 'noindex');
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
      assert.match(r.text, /^---\nname: self-artifact\ndescription: \S/);
      assert.ok(r.text.includes('\nSA=https://sa.example.test\n'), 'curl examples point at this server');
      assert.ok(r.text.includes('https://sa.example.test/skill.md'));
      assert.ok(!r.text.includes('artifact.example.com'), 'no example URL left');
      const source = fs.readFileSync(new URL('../skills/self-artifact/SKILL.md', import.meta.url), 'utf8');
      assert.equal(r.text, source.replaceAll('https://artifact.example.com', 'https://sa.example.test'));
      const head = await s.request('HEAD', '/skill.md', { bearer: false });
      assert.equal(head.status, 200);
      assert.equal(head.text, '');
      const post = await s.request('POST', '/skill.md', { bearer: false });
      assert.equal(post.status, 405);
      assert.equal(post.headers.get('allow'), 'GET, HEAD');
    } finally {
      await s.close();
    }
  });
});
