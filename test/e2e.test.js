// End-to-end: the real server + the real CLI + the MCP server, talking over HTTP.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, startServer } from '../src/server/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'self-artifact.js');
const TOKEN = 'e2e-admin-token-0123456789abcdefghij';

let srv;
let work;
let env;

function run(args, { input, extraEnv = {} } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd: work, env: { ...env, ...extraEnv } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input ?? '');
  });
}

async function runJson(args) {
  const r = await run(args);
  assert.equal(r.code, 0, `self-artifact ${args.join(' ')} failed: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

function viewerData(html) {
  const m = html.match(/<script type="application\/json" id="sa-data">([\s\S]*?)<\/script>/);
  assert.ok(m, 'viewer page has the sa-data block');
  return JSON.parse(m[1]);
}

async function view(id, { bearer = true, cookie } = {}) {
  const headers = {};
  if (bearer) headers.authorization = `Bearer ${TOKEN}`;
  if (cookie) headers.cookie = cookie;
  const res = await fetch(`${srv.url}/a/${id}`, { headers, redirect: 'manual' });
  return { res, text: await res.text() };
}

const write = (rel, content) => {
  const p = path.join(work, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return p;
};

before(async () => {
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-e2e-'));
  const config = loadConfig({
    ADMIN_TOKEN: TOKEN,
    PORT: '0',
    DATA_DIR: path.join(work, 'data'),
    PUBLIC_URL: 'https://artifact.example.test',
  });
  srv = await startServer({ ...config, log: false });
  env = {
    PATH: process.env.PATH,
    HOME: work,
    SELF_ARTIFACT_CONFIG_DIR: path.join(work, 'config'),
    SELF_ARTIFACT_URL: srv.url,
    SELF_ARTIFACT_TOKEN: TOKEN,
  };
});

after(async () => {
  await srv?.close();
  fs.rmSync(work, { recursive: true, force: true });
});

test('publish → view → republish → assets → share → unshare → read → delete', async () => {
  const page = write('report.html', '<!doctype html><title>Quarterly Report</title><link rel="stylesheet" href="style.css"><h1>v1</h1>');
  const first = await runJson(['publish', page, '--json']);
  assert.equal(first.created, true);
  assert.equal(first.version, 1);
  assert.equal(first.artifact.title, 'Quarterly Report');
  assert.equal(first.artifact.visibility, 'private');
  const id = first.artifact.id;
  assert.match(id, /^[a-z0-9]{24}$/);
  assert.equal(first.url, `https://artifact.example.test/a/${id}`);

  // Owner can open the viewer and its content URL; the content is sandboxed.
  let { res, text } = await view(id);
  assert.equal(res.status, 200);
  let data = viewerData(text);
  assert.equal(data.isOwner, true);
  assert.equal(data.shareUrl, first.url);
  let content = await fetch(srv.url + data.contentSrc);
  assert.equal(content.status, 200);
  assert.match(content.headers.get('content-security-policy'), /^sandbox /);
  assert.doesNotMatch(content.headers.get('content-security-policy'), /allow-same-origin/);
  assert.match(await content.text(), /<h1>v1<\/h1>/);

  // Same path again → same artifact, next version; supporting file added via --file.
  write('report.html', '<!doctype html><title>Quarterly Report</title><link rel="stylesheet" href="style.css"><h1>v2</h1>');
  const css = write('style.css', 'h1 { color: rebeccapurple; }');
  const second = await runJson(['publish', page, '--file', `style.css=${css}`, '--label', 'with css', '--json']);
  assert.equal(second.created, false);
  assert.equal(second.artifact.id, id);
  assert.equal(second.version, 2);
  ({ text } = await view(id));
  data = viewerData(text);
  const base = data.contentSrc.replace(/index\.html$/, '');
  const cssRes = await fetch(srv.url + base + 'style.css');
  assert.equal(cssRes.status, 200);
  assert.match(cssRes.headers.get('content-type'), /^text\/css/);
  assert.equal(await cssRes.text(), 'h1 { color: rebeccapurple; }');

  // Merge mode keeps style.css on the next single-file publish.
  write('report.html', '<!doctype html><title>Quarterly Report</title><link rel="stylesheet" href="style.css"><h1>v3</h1>');
  const third = await runJson(['publish', page, '--json']);
  assert.equal(third.version, 3);
  assert.deepEqual(third.artifact.versions.at(-1).files.map((f) => f.path).sort(), ['index.html', 'style.css']);

  // Private: anonymous viewers are sent to the login page.
  ({ res } = await view(id, { bearer: false }));
  assert.equal(res.status, 302);
  assert.match(res.headers.get('location'), /^\/login\?next=/);

  // Share → anonymous viewer gets the page (latest only, no history).
  let r = await run(['share', id]);
  assert.equal(r.code, 0, r.stderr);
  ({ res, text } = await view(id, { bearer: false }));
  assert.equal(res.status, 200);
  const anon = viewerData(text);
  assert.equal(anon.isOwner, false);
  assert.equal(anon.version.version, 3);
  assert.equal(anon.versions.length, 1);
  const anonContent = await fetch(srv.url + anon.contentSrc);
  assert.equal(anonContent.status, 200);

  // Unshare → the link viewer's content URL stops working immediately.
  r = await run(['share', id, '--private']);
  assert.equal(r.code, 0, r.stderr);
  ({ res } = await view(id, { bearer: false }));
  assert.equal(res.status, 302);
  assert.equal((await fetch(srv.url + anon.contentSrc)).status, 403);

  // read --out downloads the version's files.
  const out = path.join(work, 'copy');
  r = await run(['read', id, '--out', out]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(fs.readFileSync(path.join(out, 'index.html'), 'utf8'), /<h1>v3<\/h1>/);
  assert.equal(fs.readFileSync(path.join(out, 'style.css'), 'utf8'), 'h1 { color: rebeccapurple; }');
  r = await run(['read', id, '--version', '1']);
  assert.match(r.stdout, /<h1>v1<\/h1>/);

  // list / info
  const list = await runJson(['list', '--json']);
  assert.ok((list.artifacts ?? list).some((a) => a.id === id));
  const info = await runJson(['info', id, '--json']);
  assert.equal(info.versions.length, 3);

  // delete
  r = await run(['delete', id, '--yes']);
  assert.equal(r.code, 0, r.stderr);
  const gone = await fetch(`${srv.url}/api/artifacts/${id}`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(gone.status, 404);
});

test('directory publish: module scripts, fetch of sibling files, nested assets', async () => {
  write('site/index.html', '<!doctype html><title>Trip</title><img src="img/dot.svg"><script type="module" src="app.mjs"></script>');
  write('site/app.mjs', 'export const x = 1;');
  write('site/data.json', '{"items":[1,2,3]}');
  write('site/img/dot.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>');
  write('site/.secret', 'do not upload');
  write('site/node_modules/x/index.js', 'nope');
  const result = await runJson(['publish', path.join(work, 'site'), '--link', '--json']);
  const files = result.artifact.versions.at(-1).files.map((f) => f.path).sort();
  assert.deepEqual(files, ['app.mjs', 'data.json', 'img/dot.svg', 'index.html']);
  assert.equal(result.artifact.visibility, 'link');

  const { text } = await view(result.artifact.id, { bearer: false });
  const base = viewerData(text).contentSrc.replace(/index\.html$/, '');
  const mjs = await fetch(srv.url + base + 'app.mjs', { headers: { origin: 'null' } });
  assert.equal(mjs.status, 200);
  assert.match(mjs.headers.get('content-type'), /javascript/);
  assert.equal(mjs.headers.get('access-control-allow-origin'), '*');
  const svg = await fetch(srv.url + base + 'img/dot.svg');
  assert.match(svg.headers.get('content-type'), /^image\/svg\+xml/);
  assert.equal((await fetch(srv.url + base + '.secret')).status, 404);
  assert.equal((await fetch(srv.url + base + '../' + 'index.html')).status === 200, false);
});

test('page database: viewer writes through the runtime path, owner reads through the CLI', async () => {
  const poll = fs.readFileSync(path.join(ROOT, 'examples', 'poll.html'), 'utf8');
  const file = write('poll.html', poll);
  const result = await runJson(['publish', file, '--db', '--link', '--json']);
  const id = result.artifact.id;
  assert.equal(result.artifact.capabilities.db, true);
  assert.equal(result.artifact.title, 'Lunch Poll');

  const { text } = await view(id, { bearer: false });
  const base = viewerData(text).contentSrc.replace(/index\.html$/, '');
  const runtime = await fetch(srv.url + base + '_sa/runtime.js');
  assert.equal(runtime.status, 200);
  const js = await runtime.text();
  assert.match(js, /window\.artifact|artifact/);

  // A sandboxed page has origin "null"; preflight then POST like the runtime does.
  const pre = await fetch(srv.url + base + '_sa/db/votes', {
    method: 'OPTIONS',
    headers: { origin: 'null', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
  });
  assert.equal(pre.status, 204);
  const add = await fetch(srv.url + base + '_sa/db/votes', {
    method: 'POST',
    headers: { origin: 'null', 'content-type': 'application/json' },
    body: JSON.stringify({ data: { choice: 'Phở' } }),
  });
  assert.equal(add.status, 201);
  const doc = await add.json();
  assert.equal(doc.updatedBy, 'viewer');

  const listed = await runJson(['db', id, 'list', 'votes']);
  assert.equal(listed.total, 1);
  assert.deepEqual(listed.docs[0].data, { choice: 'Phở' });

  const set = await runJson(['db', id, 'set', 'votes', 'seed', '{"choice":"Bánh mì"}']);
  assert.equal(set.updatedBy, 'owner');
  const viaPage = await (await fetch(srv.url + base + '_sa/db/votes')).json();
  assert.equal(viaPage.total, 2);
});

test('export: the CLI saves the server\'s zip under the name the server gives it', async () => {
  write('zip-site/index.html', '<!doctype html><title>Phương án đổi CIDR</title><link rel="stylesheet" href="css/app.css">');
  write('zip-site/css/app.css', 'body { color: #333 }\n'.repeat(100));
  write('zip-site/img/dot.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]));
  const { artifact } = await runJson(['publish', path.join(work, 'zip-site'), '--json']);
  const r = await run(['export', artifact.id]);
  assert.equal(r.code, 0, r.stderr);
  const name = 'phuong-an-doi-cidr-v1.zip';
  assert.match(r.stdout, new RegExp(`^Saved ${name.replace(/\./g, '\\.')} \\(\\d+(?:\\.\\d)? (?:B|KB)\\) · v1\\n$`));
  const res = await fetch(`${srv.url}/api/artifacts/${artifact.id}/zip`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.match(res.headers.get('content-disposition'), new RegExp(`^attachment; filename="${name.replace(/\./g, '\\.')}";`));
  const saved = fs.readFileSync(path.join(work, name));
  assert.deepEqual(saved.subarray(0, 4), Buffer.from('PK\x03\x04', 'latin1'));
  assert.equal(saved.length, Buffer.from(await res.arrayBuffer()).length);
  assert.ok(saved.includes('phuong-an-doi-cidr-v1/css/app.css'));
  assert.ok(saved.includes('phuong-an-doi-cidr-v1/img/dot.png'));
});

test('MCP server shares the republish memory with the CLI', async () => {
  const page = write('mcp/page.html', '<!doctype html><title>MCP Page</title><p>one</p>');
  const viaCli = await runJson(['publish', page, '--json']);

  const child = spawn(process.execPath, [BIN, 'mcp'], { cwd: work, env });
  const pending = new Map();
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      pending.get(msg.id)?.(msg);
    }
  });
  let nextId = 1;
  const call = (method, params) => new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

  const init = await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
  assert.equal(init.result.serverInfo.name, 'self-artifact');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const tools = await call('tools/list', {});
  assert.deepEqual(tools.result.tools.map((t) => t.name).sort(),
    ['artifact_data', 'delete_artifact', 'list_artifacts', 'publish_artifact', 'read_artifact', 'update_artifact']);

  write('mcp/page.html', '<!doctype html><title>MCP Page</title><p>two</p>');
  const pub = await call('tools/call', { name: 'publish_artifact', arguments: { file_path: page } });
  assert.ok(!pub.result.isError, JSON.stringify(pub.result));
  assert.match(pub.result.content[0].text, new RegExp(viaCli.artifact.id));
  const detail = await (await fetch(`${srv.url}/api/artifacts/${viaCli.artifact.id}`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
  assert.equal(detail.latest, 2);

  const shared = await call('tools/call', { name: 'update_artifact', arguments: { url: viaCli.url, visibility: 'link' } });
  assert.ok(!shared.result.isError, JSON.stringify(shared.result));
  const { res } = await view(viaCli.artifact.id, { bearer: false });
  assert.equal(res.status, 200);

  child.stdin.end();
  await new Promise((resolve) => child.on('close', resolve));
});

test('`self-artifact serve` starts the server from env', async () => {
  const child = spawn(process.execPath, [BIN, 'serve'], {
    env: { PATH: process.env.PATH, ADMIN_TOKEN: TOKEN, PORT: '0', DATA_DIR: path.join(work, 'serve-data') },
  });
  const url = await new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`no listening line: ${out}`)), 10_000);
    child.stdout.on('data', (d) => {
      out += d;
      const m = out.match(/listening on (http:\/\/[^\s]+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
  });
  const health = await fetch(`${url}/healthz`);
  assert.equal(await health.text(), 'ok');
  child.kill('SIGTERM');
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 0);
});
