// End-to-end tests of the CLI (spawned as a real process) against the in-memory fake API.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startFakeServer, FAKE_TOKEN } from './helpers/fake-server.js';
import { createClient, ApiError } from '../src/cli/client.js';
import { isLocalHost, plainHttpWarning } from '../src/cli/config.js';
import { localPathProblem, isDbName, viewerUrl, formatBytes } from '../src/cli/refs.js';
import { safeLine, safeBlock, safeJson } from '../src/cli/text.js';
import { readZip } from './helpers/zip-reader.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'self-artifact.js');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const BAD_TOKEN = 'definitely-not-the-token-9f8e7d6c5b4a';
const LEAKY_TOKEN = 'leaky-secret-token-ZZ9q8w7e6r5t4y3u'; // only ever used malformed
const RAW_CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/; // anything but "\n"
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const POSIX = process.platform !== 'win32';
const ID_URL_RE = /^Published v(\d+) · (private|link(?:\+passcode)?) · (http:\/\/127\.0\.0\.1:\d+\/a\/([a-z0-9]{24}))$/m;
// Every passcode the tests set successfully: none may ever be printed.
const PASSCODES = ['tiger-lily-42', 'Caf\u00e9 au lait', 'Cafe\u0301 au lait', 'another-one-99', 'typed-at-prompt-1', 'typed-at-prompt-2'];

let fake;
let closedUrl; // a local port nothing listens on
let tmp;
let work; // cwd for CLI runs (fixtures live here)
const outputs = []; // every stdout/stderr, checked for token leaks at the end

before(async () => {
  fake = await startFakeServer();
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  closedUrl = `http://127.0.0.1:${probe.address().port}`;
  await new Promise((resolve) => probe.close(resolve));
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-cli-test-'));
  work = path.join(tmp, 'work');
  fs.mkdirSync(work);
});

after(async () => {
  await fake?.close();
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

function run(args, { config, env = {}, input, cwd = work, bin = BIN } = {}) {
  const fullEnv = { PATH: process.env.PATH, HOME: path.join(tmp, 'home'), SELF_ARTIFACT_CONFIG_DIR: config, ...env };
  for (const k of Object.keys(fullEnv)) if (fullEnv[k] === undefined) delete fullEnv[k];
  assert.ok(fullEnv.SELF_ARTIFACT_CONFIG_DIR, 'tests must always set SELF_ARTIFACT_CONFIG_DIR');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], { cwd, env: fullEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.on('error', reject);
    child.on('close', (code) => {
      const stdoutBuf = Buffer.concat(out);
      const res = { code, stdout: stdoutBuf.toString('utf8'), stdoutBuf, stderr: Buffer.concat(err).toString('utf8') };
      outputs.push(res.stdout, res.stderr);
      resolve(res);
    });
    child.stdin.end(input ?? '');
  });
}

/**
 * Run the CLI as if stdin were a terminal (isTTY, no-op raw mode) and type each answer plus Enter
 * once its hidden prompt ("Passcode: ", then "Repeat passcode: ") shows up on stderr.
 */
function runAtPrompts(args, answers, { config }) {
  const probe = path.join(tmp, 'tty-probe.mjs');
  fs.writeFileSync(probe, `
    Object.defineProperty(process.stdin, 'isTTY', { value: true });
    process.stdin.setRawMode = function setRawMode() { return this; };
    const { main } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'src/cli/main.js')).href)});
    const code = await main(process.argv.slice(2));
    if (typeof code === 'number') process.exitCode = code;
  `);
  const prompts = ['Passcode: ', 'Repeat passcode: '];
  const env = { PATH: process.env.PATH, HOME: path.join(tmp, 'home'), SELF_ARTIFACT_CONFIG_DIR: config };
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [probe, ...args], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let typed = 0;
    let ended = false;
    child.stdin.on('error', () => {}); // the CLI may exit before reading everything
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => {
      stderr += d;
      while (typed < answers.length && stderr.includes(prompts[typed])) child.stdin.write(`${answers[typed++]}\r`);
      if (typed === answers.length && !ended) {
        ended = true;
        child.stdin.end();
      }
    });
    child.on('error', reject);
    child.on('close', (code) => {
      outputs.push(stdout, stderr);
      resolve({ code, stdout, stderr });
    });
  });
}

/** A config dir that is logged in to the fake (or as given). */
function loggedIn({ server = fake.url, token = FAKE_TOKEN } = {}) {
  const dir = fs.mkdtempSync(path.join(tmp, 'cfg-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ server, token }), { mode: 0o600 });
  return dir;
}
const emptyConfig = () => fs.mkdtempSync(path.join(tmp, 'cfg-'));

function write(rel, content) {
  const file = path.join(work, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function published(res) {
  const m = res.stdout.match(ID_URL_RE);
  assert.ok(m, `no "Published …" line in:\n${res.stdout}\n${res.stderr}`);
  return { version: Number(m[1]), visibility: m[2], url: m[3], id: m[4] };
}

const newRequests = (since) => fake.requests.slice(since);
const memory = (config) => JSON.parse(fs.readFileSync(path.join(config, 'published.json'), 'utf8'));
const mode = (p) => fs.statSync(p).mode & 0o777;
const b64 = (s) => Buffer.from(s).toString('base64');

// ---------------------------------------------------------------------------------------------

test('help, --version and usage errors', async () => {
  const config = emptyConfig();
  for (const args of [['help'], ['--help'], ['-h']]) {
    const r = await run(args, { config });
    assert.equal(r.code, 0);
    assert.match(r.stdout, /Usage: self-artifact <command>/);
    assert.match(r.stdout, /publish <file\.html\|dir>/);
    assert.match(r.stdout, /Examples/);
  }
  const v = await run(['--version'], { config });
  assert.equal(v.code, 0);
  assert.equal(v.stdout, `${PKG.version}\n`);

  for (const args of [['publish', '--help'], ['help', 'publish']]) {
    const r = await run(args, { config });
    assert.equal(r.code, 0);
    assert.match(r.stdout, /^Usage: self-artifact publish <file\.html\|dir>/);
  }

  const none = await run([], { config });
  assert.equal(none.code, 2);
  assert.match(none.stderr, /Usage: self-artifact/);

  const cases = [
    [['bogus'], /unknown command "bogus"/],
    [['help', 'bogus'], /unknown command "bogus"/],
    [['list', '--bogus'], /unknown option --bogus/],
    [['list', '-x'], /unknown option -x/],
    [['publish'], /missing argument/],
    [['publish', 'a.html', 'b.html'], /unexpected argument "b\.html"/],
    [['publish', 'a.html', '--title'], /option --title requires a value/],
    [['publish', 'a.html', '--title', '--json'], /option --title requires a value/],
    [['publish', 'a.html', '--json=yes'], /does not take a value/],
    [['info', 'not-an-id'], /not an artifact id or URL: "not-an-id"/],
    [['list', '--limit', 'abc'], /--limit must be a whole number/],
    [['list', '--limit', '0'], /--limit must be between 1 and 500/],
    [['read', 'k3m9x0q2w8e7r6t5y4u3i2o1', '--version', 'x'], /--version must be a whole number/],
  ];
  for (const [args, re] of cases) {
    const r = await run(args, { config });
    assert.equal(r.code, 2, `${args.join(' ')} → ${r.code}: ${r.stderr}`);
    assert.match(r.stderr, /^self-artifact: /);
    assert.match(r.stderr, re);
  }
});

test('login verifies the token, normalises the URL and saves config privately', async () => {
  const config = path.join(emptyConfig(), 'nested', 'self-artifact');
  const since = fake.requests.length;
  const r = await run(['login', '--server', `  ${fake.url}///  `, '--token', FAKE_TOKEN], { config });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`^Logged in to ${fake.url} · 0 artifacts`, 'm'));
  const saved = JSON.parse(fs.readFileSync(path.join(config, 'config.json'), 'utf8'));
  assert.deepEqual(saved, { server: fake.url, token: FAKE_TOKEN });
  if (POSIX) {
    assert.equal(mode(path.join(config, 'config.json')), 0o600);
    assert.equal(mode(config), 0o700);
  }
  const verify = newRequests(since);
  assert.equal(verify.length, 1);
  assert.equal(verify[0].method, 'GET');
  assert.equal(verify[0].path, '/api/artifacts');
  assert.deepEqual(verify[0].query, { limit: '1' });
  assert.equal(verify[0].authorized, true);
});

test('login with a rejected token saves nothing', async () => {
  const config = emptyConfig();
  const r = await run(['login', '--server', fake.url, '--token', BAD_TOKEN], { config });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /rejected the token \(401 unauthorized\) — nothing was saved/);
  assert.equal(fs.existsSync(path.join(config, 'config.json')), false);

  // An unreachable server is not saved either.
  const r2 = await run(['login', '--server', closedUrl, '--token', FAKE_TOKEN], { config });
  assert.equal(r2.code, 1);
  assert.match(r2.stderr, /could not verify the login with http:\/\/127\.0\.0\.1:\d+: cannot reach http:\/\/127\.0\.0\.1:\d+ \(connection refused\) — nothing was saved/);
  assert.equal(fs.existsSync(path.join(config, 'config.json')), false);
});

test('login reads the token from stdin when it is not a terminal', async () => {
  const config = emptyConfig();
  const r = await run(['login', '--server', fake.url], { config, input: `\n${FAKE_TOKEN}\n` });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(config, 'config.json'), 'utf8')).token, FAKE_TOKEN);

  // Re-login reuses the saved server.
  const again = await run(['login'], { config, input: FAKE_TOKEN });
  assert.equal(again.code, 0, again.stderr);

  const empty = await run(['login', '--server', fake.url], { config: emptyConfig(), input: '' });
  assert.equal(empty.code, 2);
  assert.match(empty.stderr, /no token given/);
});

test('login rejects bad server URLs and a missing --server', async () => {
  const config = emptyConfig();
  for (const server of ['ftp://example.com', 'not a url', 'localhost:8080', 'https://user:pw@example.com']) {
    const r = await run(['login', '--server', server, '--token', FAKE_TOKEN], { config });
    assert.equal(r.code, 2, server);
    assert.match(r.stderr, /server URL/);
  }
  const r = await run(['login', '--token', FAKE_TOKEN], { config });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /missing --server URL/);
});

test('status shows the server, the token source and whether auth works', async () => {
  const ok = await run(['status'], { config: loggedIn() });
  assert.equal(ok.code, 0, ok.stderr);
  assert.match(ok.stdout, new RegExp(`Server  ${fake.url} \\(from config\\.json\\)`));
  assert.match(ok.stdout, new RegExp(`Token   from config\\.json \\(ends in …${FAKE_TOKEN.slice(-4)}\\)`));
  assert.match(ok.stdout, /Auth    ok · \d+ artifacts?/);

  const none = await run(['status'], { config: emptyConfig() });
  assert.equal(none.code, 1);
  assert.match(none.stdout, /Server  not set/);
  assert.match(none.stdout, /not logged in/);

  const env = await run(['status'], { config: emptyConfig(), env: { SELF_ARTIFACT_URL: `${fake.url}/`, SELF_ARTIFACT_TOKEN: FAKE_TOKEN } });
  assert.equal(env.code, 0, env.stdout);
  assert.match(env.stdout, new RegExp(`Server  ${fake.url} \\(from SELF_ARTIFACT_URL\\)`));
  assert.match(env.stdout, /Token   from SELF_ARTIFACT_TOKEN/);

  const bad = await run(['status'], { config: loggedIn({ token: BAD_TOKEN }) });
  assert.equal(bad.code, 1);
  assert.match(bad.stdout, /Auth    failed: the server rejected the token/);
});

test('logout forgets the token but keeps the server', async () => {
  const config = loggedIn();
  const r = await run(['logout'], { config });
  assert.equal(r.code, 0);
  assert.match(r.stdout, /Logged out/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(config, 'config.json'), 'utf8')), { server: fake.url });
  const again = await run(['logout'], { config });
  assert.match(again.stdout, /No saved token/);
  const list = await run(['list'], { config });
  assert.equal(list.code, 1);
  assert.match(list.stderr, /no token saved for/);
});

test('publish a single file creates, republishing updates the same artifact (merge)', async () => {
  const config = loggedIn();
  const file = write('single/report.html', '<!doctype html><title>Q3 report</title><h1>Q3</h1>');
  let since = fake.requests.length;
  const first = await run(['publish', 'single/report.html'], { config });
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout, /^Created new artifact "Q3 report"$/m);
  const p1 = published(first);
  assert.equal(p1.version, 1);
  assert.equal(p1.visibility, 'private');
  const [post] = newRequests(since);
  assert.equal(post.method, 'POST');
  assert.equal(post.path, '/api/artifacts');
  assert.equal(post.body.fallbackTitle, 'report');
  assert.equal(post.body.entry, 'index.html');
  assert.deepEqual(post.body.files, [{ path: 'index.html', content: b64(fs.readFileSync(file, 'utf8')), encoding: 'base64' }]);
  for (const key of ['visibility', 'capabilities', 'title', 'mode', 'baseVersion', 'remove']) assert.equal(key in post.body, false, key);

  const mem = memory(config);
  assert.deepEqual(Object.keys(mem), [`${fake.url}|${file}`]);
  assert.equal(mem[`${fake.url}|${file}`].id, p1.id);
  assert.ok(mem[`${fake.url}|${file}`].updatedAt);
  if (POSIX) assert.equal(mode(path.join(config, 'published.json')), 0o600);

  since = fake.requests.length;
  const second = await run(['publish', './single/../single/report.html'], { config });
  assert.equal(second.code, 0, second.stderr);
  assert.match(second.stdout, /^Updated "Q3 report"$/m);
  const p2 = published(second);
  assert.equal(p2.id, p1.id);
  assert.equal(p2.url, p1.url);
  assert.equal(p2.version, 2);
  const [put] = newRequests(since);
  assert.equal(put.method, 'PUT');
  assert.equal(put.path, `/api/artifacts/${p1.id}`);
  assert.equal(put.body.mode, 'merge');
  assert.equal('visibility' in put.body, false);
  assert.equal(put.body.fallbackTitle, 'report');
});

test('metadata, visibility and db flags are sent only when given', async () => {
  const config = loggedIn();
  write('flags/page.htm', '<p>no title here</p>');
  let since = fake.requests.length;
  const r = await run(['publish', 'flags/page.htm', '--link', '--db', '--title', 'Launch', '--description=Plan for Q4',
    '--icon', 'chart', '--label', 'Draft'], { config });
  assert.equal(r.code, 0, r.stderr);
  const p = published(r);
  assert.equal(p.visibility, 'link');
  const [post] = newRequests(since);
  assert.equal(post.body.visibility, 'link');
  assert.deepEqual(post.body.capabilities, { db: true });
  assert.equal(post.body.title, 'Launch');
  assert.equal(post.body.description, 'Plan for Q4');
  assert.equal(post.body.icon, 'chart');
  assert.equal(post.body.label, 'Draft');
  assert.equal(post.body.fallbackTitle, 'page');

  since = fake.requests.length;
  const again = await run(['publish', 'flags/page.htm'], { config });
  assert.equal(again.code, 0, again.stderr);
  assert.equal(published(again).visibility, 'link', 'visibility unchanged on update');
  const [put] = newRequests(since);
  for (const key of ['visibility', 'capabilities', 'title', 'description', 'icon', 'label']) assert.equal(key in put.body, false, key);

  since = fake.requests.length;
  const priv = await run(['publish', 'flags/page.htm', '--private'], { config });
  assert.equal(published(priv).visibility, 'private');
  assert.equal(newRequests(since)[0].body.visibility, 'private');

  const both = await run(['publish', 'flags/page.htm', '--private', '--link'], { config });
  assert.equal(both.code, 2);
  assert.match(both.stderr, /--private and --link cannot be combined/);
});

test('publish warns about path-absolute URLs in the entry page', async () => {
  const config = loggedIn();
  write('abs/page.html', '<title>Abs</title><link href="/style.css" rel="stylesheet"><script src=/app.js></script><a href="//cdn.example/x">x</a><img src="img/ok.png">');
  const r = await run(['publish', 'abs/page.html'], { config });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /warning: index\.html references \/style\.css, \/app\.js — artifact pages must use relative paths \(e\.g\. "style\.css"\)/);
  assert.doesNotMatch(r.stderr, /cdn\.example|img\/ok/);
  write('abs/clean.html', '<title>Clean</title><link href="style.css"><a href="https://example.com/">x</a>');
  const clean = await run(['publish', 'abs/clean.html'], { config });
  assert.equal(clean.stderr, '');
});

test('--new creates a separate artifact and the memory follows it', async () => {
  const config = loggedIn();
  const file = write('new/page.html', '<title>N</title>');
  const a = published(await run(['publish', 'new/page.html'], { config }));
  const since = fake.requests.length;
  const rb = await run(['publish', 'new/page.html', '--new'], { config });
  assert.match(rb.stdout, /^Created new artifact/m);
  const b = published(rb);
  assert.notEqual(b.id, a.id);
  assert.equal(newRequests(since)[0].method, 'POST');
  assert.equal(memory(config)[`${fake.url}|${file}`].id, b.id);
  const c = published(await run(['publish', 'new/page.html'], { config }));
  assert.equal(c.id, b.id);
  assert.equal(c.version, 2);
});

test('--file adds supporting files (kept by later merges); bad specs are rejected', async () => {
  const config = loggedIn();
  write('extra/page.html', '<title>Extra</title><link rel="stylesheet" href="style.css">');
  write('extra/style.css', 'body { color: red }');
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array.from({ length: 64 }, (_, i) => i * 3)]);
  write('extra/logo.png', png);
  let since = fake.requests.length;
  const r = await run(['publish', 'extra/page.html', '--file', 'style.css=extra/style.css', '--file=img/logo.png=./extra/logo.png'], { config });
  assert.equal(r.code, 0, r.stderr);
  const p = published(r);
  const [post] = newRequests(since);
  assert.deepEqual(post.body.files.map((f) => f.path), ['index.html', 'style.css', 'img/logo.png']);
  assert.equal(Buffer.from(post.body.files[2].content, 'base64').equals(png), true);

  since = fake.requests.length;
  const again = await run(['publish', 'extra/page.html'], { config });
  assert.equal(again.code, 0, again.stderr);
  const [put] = newRequests(since);
  assert.equal(put.body.mode, 'merge');
  assert.deepEqual(put.body.files.map((f) => f.path), ['index.html']);
  const latest = fake.artifacts.get(p.id).versions.at(-1);
  assert.deepEqual(latest.files.map((f) => f.path).sort(), ['img/logo.png', 'index.html', 'style.css']);

  const usage = [
    [['--file', 'style.css'], /--file expects <published path>=<local file>/],
    [['--file', '=extra/style.css'], /--file expects/],
    [['--file', '/abs.css=extra/style.css'], /invalid published path "\/abs\.css": path must be relative/],
    [['--file', '../up.css=extra/style.css'], /must not contain "\." or "\.\." segments/],
    [['--file', 'a//b.css=extra/style.css'], /empty segments/],
    [['--file', 'a\\b.css=extra/style.css'], /must use "\/" as separator/],
    [['--file', '_sa/runtime.js=extra/style.css'], /reserved "_sa" prefix/],
    [['--file', 'index.html=extra/style.css'], /is the page itself/],
    [['--file', 'x.css=extra/style.css', '--file', 'x.css=extra/style.css'], /duplicate published path "x\.css"/],
    [['--entry', 'other.html'], /--entry only applies to directory publishes/],
  ];
  for (const [extra, re] of usage) {
    const res = await run(['publish', 'extra/page.html', ...extra], { config });
    assert.equal(res.code, 2, `${extra.join(' ')}: ${res.stderr}`);
    assert.match(res.stderr, re);
  }
  const missing = await run(['publish', 'extra/page.html', '--file', 'gone.css=extra/gone.css'], { config });
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /no such file: .*gone\.css \(for gone\.css\)/);

  write('extra/notes.txt', 'plain');
  const txt = await run(['publish', 'extra/notes.txt'], { config });
  assert.equal(txt.code, 1);
  assert.match(txt.stderr, /is not an \.html\/\.htm file/);
  const nofile = await run(['publish', 'extra/nope.html'], { config });
  assert.equal(nofile.code, 1);
  assert.match(nofile.stderr, /no such file or directory: .*nope\.html/);
});

test('directory publish uses replace mode and skips dotfiles, node_modules and symlinks', async () => {
  const config = loggedIn();
  write('site/index.html', '<title>Site</title>');
  write('site/css/app.css', 'a{}');
  write('site/.env', 'SECRET=1');
  write('site/.git/config', '[core]');
  write('site/node_modules/x/index.js', 'x');
  write('site/sub/.hidden', 'h');
  write('site/sub/data.json', '{"a":1}');
  if (POSIX) {
    fs.symlinkSync(path.join(work, 'site/index.html'), path.join(work, 'site/link.html'));
    fs.symlinkSync(path.join(work, 'extra'), path.join(work, 'site/linkdir'));
  }
  let since = fake.requests.length;
  const r = await run(['publish', 'site'], { config });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^Created new artifact "Site"$/m);
  const p = published(r);
  const [post] = newRequests(since);
  assert.deepEqual(post.body.files.map((f) => f.path).sort(), ['css/app.css', 'index.html', 'sub/data.json']);
  assert.equal(post.body.entry, 'index.html');
  assert.equal(post.body.fallbackTitle, 'site');
  if (POSIX) assert.match(r.stderr, /warning: skipped symlink link\.html/);

  since = fake.requests.length;
  const again = await run(['publish', 'site/'], { config });
  assert.equal(published(again).id, p.id);
  const [put] = newRequests(since);
  assert.equal(put.method, 'PUT');
  assert.equal(put.body.mode, 'replace');

  write('app/app.html', '<title>App</title>');
  write('app/app.js', '1');
  const noEntry = await run(['publish', 'app'], { config });
  assert.equal(noEntry.code, 1);
  assert.match(noEntry.stderr, /entry file index\.html not found in .*app \(choose another entry with --entry\)/);
  since = fake.requests.length;
  const withEntry = await run(['publish', 'app', '--entry', 'app.html'], { config });
  assert.equal(withEntry.code, 0, withEntry.stderr);
  assert.equal(newRequests(since)[0].body.entry, 'app.html');
  const wrongEntry = await run(['publish', 'app', '--entry', 'main.html'], { config });
  assert.equal(wrongEntry.code, 1);
  assert.match(wrongEntry.stderr, /entry file main\.html not found/);
  const withFile = await run(['publish', 'app', '--file', 'x.css=extra/style.css'], { config });
  assert.equal(withFile.code, 2);
  assert.match(withFile.stderr, /only apply to single-file publishes/);
  fs.mkdirSync(path.join(work, 'emptydir/.git'), { recursive: true });
  const empty = await run(['publish', 'emptydir'], { config });
  assert.equal(empty.code, 1);
  assert.match(empty.stderr, /no files to publish/);
});

test('a remembered artifact that was deleted on the server is recreated', async () => {
  const config = loggedIn();
  const file = write('gone/page.html', '<title>Gone</title>');
  const first = published(await run(['publish', 'gone/page.html'], { config }));
  fake.artifacts.delete(first.id);
  const since = fake.requests.length;
  const r = await run(['publish', 'gone/page.html'], { config });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`^Artifact ${first.id} no longer exists — created new artifact "Gone"$`, 'm'));
  const second = published(r);
  assert.notEqual(second.id, first.id);
  assert.equal(second.version, 1);
  assert.deepEqual(newRequests(since).map((q) => `${q.method} ${q.path}`), [`PUT /api/artifacts/${first.id}`, 'POST /api/artifacts']);
  assert.equal(memory(config)[`${fake.url}|${file}`].id, second.id);
});

test('--id updates an explicit artifact and records the mapping; a missing id is an error', async () => {
  const config = loggedIn();
  write('ids/a.html', '<title>A</title>');
  const fileB = write('ids/b.html', '<title>B</title>');
  const a = published(await run(['publish', 'ids/a.html'], { config }));
  let since = fake.requests.length;
  const r = await run(['publish', 'ids/b.html', '--id', `${a.url}?v=1`], { config });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^Updated "B"$/m);
  assert.equal(published(r).id, a.id);
  assert.equal(newRequests(since)[0].method, 'PUT');
  assert.equal(memory(config)[`${fake.url}|${fileB}`].id, a.id);

  since = fake.requests.length;
  const missing = await run(['publish', 'ids/b.html', '--id', 'zzzzzzzzzzzzzzzzzzzzzzzz'], { config });
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /artifact zzzzzzzzzzzzzzzzzzzzzzzz not found/);
  assert.deepEqual(newRequests(since).map((q) => q.method), ['PUT'], 'no create after an explicit --id 404');

  const both = await run(['publish', 'ids/b.html', '--id', a.id, '--new'], { config });
  assert.equal(both.code, 2);
  const badId = await run(['publish', 'ids/b.html', '--id', 'nope'], { config });
  assert.equal(badId.code, 2);
});

test('--json prints the PublishResult; --base-version is a conflict check', async () => {
  const config = loggedIn();
  write('json/page.html', '<title>J</title>');
  const r = await run(['publish', 'json/page.html', '--json'], { config });
  assert.equal(r.code, 0, r.stderr);
  const result = JSON.parse(r.stdout);
  assert.equal(result.created, true);
  assert.equal(result.version, 1);
  assert.match(result.url, /\/a\/[a-z0-9]{24}$/);
  assert.equal(result.artifact.title, 'J');
  assert.ok(Array.isArray(result.artifact.versions));

  const since = fake.requests.length;
  const ok = await run(['publish', 'json/page.html', '--base-version', '1'], { config });
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(newRequests(since)[0].body.baseVersion, 1);
  const conflict = await run(['publish', 'json/page.html', '--base-version', '1'], { config });
  assert.equal(conflict.code, 1);
  assert.match(conflict.stderr, /latest version is 2, not 1/);
  write('json/fresh.html', '<title>F</title>');
  const fresh = await run(['publish', 'json/fresh.html', '--base-version', '1'], { config });
  assert.equal(fresh.code, 2);
  assert.match(fresh.stderr, /base version needs an existing artifact/);
});

test('list, info and read', async () => {
  const config = loggedIn();
  write('lr/page.html', '<title>Listing test</title><p>one</p>');
  write('lr/style.css', 'p { margin: 0 }');
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 254, 255]);
  write('lr/pic.png', png);
  const p = published(await run(['publish', 'lr/page.html', '--file', 'style.css=lr/style.css', '--file', 'img/pic.png=lr/pic.png'], { config }));
  write('lr/page.html', '<title>Listing test</title><p>two</p>');
  assert.equal(published(await run(['publish', 'lr/page.html', '--label', 'Second'], { config })).version, 2);

  const list = await run(['list'], { config });
  assert.equal(list.code, 0, list.stderr);
  assert.match(list.stdout, /^TITLE\s+VISIBILITY\s+VER\s+UPDATED\s+URL$/m);
  assert.match(list.stdout, new RegExp(`Listing test\\s+private\\s+v2\\s+\\S+ \\S+\\s+${p.url}`));
  const json = JSON.parse((await run(['list', '--json', '-q', 'LISTING'], { config })).stdout);
  assert.equal(json.total, 1);
  assert.equal(json.artifacts[0].id, p.id);
  const none = await run(['list', '--query=zzz-no-match'], { config });
  assert.match(none.stdout, /No artifacts match "zzz-no-match"/);
  const limited = await run(['list', '--limit', '1'], { config });
  assert.match(limited.stdout, /\(1 of \d+ shown — use --limit for more\)/);

  const info = await run(['info', p.url], { config });
  assert.equal(info.code, 0, info.stderr);
  assert.match(info.stdout, /^Listing test$/m);
  assert.match(info.stdout, new RegExp(`ID\\s+${p.id}`));
  assert.match(info.stdout, /Versions\s+2 \(latest v2\)/);
  assert.match(info.stdout, /v2 .*Second/);
  assert.match(info.stdout, /Files in v2 \(entry index\.html\):/);
  assert.match(info.stdout, /img\/pic\.png\s+10 B\s+image\/png/);
  const infoJson = JSON.parse((await run(['info', p.id, '--json'], { config })).stdout);
  assert.equal(infoJson.versions.length, 2);

  const entry = await run(['read', p.id], { config });
  assert.equal(entry.code, 0, entry.stderr);
  assert.equal(entry.stdout, '<title>Listing test</title><p>two</p>');
  const v1 = await run(['read', `${fake.url}/c/${p.id}/1/abc/index.html`, '--version', '1'], { config });
  assert.equal(v1.stdout, '<title>Listing test</title><p>one</p>');
  const css = await run(['read', p.id, '--path', 'style.css'], { config });
  assert.equal(css.stdout, 'p { margin: 0 }');
  const bin = await run(['read', p.id, '--path', 'img/pic.png'], { config });
  assert.equal(bin.stdoutBuf.equals(png), true);

  const outDir = path.join(tmp, 'read-out');
  const dl = await run(['read', p.id, '--out', outDir], { config });
  assert.equal(dl.code, 0, dl.stderr);
  assert.match(dl.stdout, new RegExp(`Saved 3 files of v2 to ${outDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.equal(fs.readFileSync(path.join(outDir, 'index.html'), 'utf8'), '<title>Listing test</title><p>two</p>');
  assert.equal(fs.readFileSync(path.join(outDir, 'style.css'), 'utf8'), 'p { margin: 0 }');
  assert.equal(fs.readFileSync(path.join(outDir, 'img', 'pic.png')).equals(png), true);
  const one = path.join(tmp, 'read-one');
  const dlOne = await run(['read', p.id, '--out', one, '--path', 'style.css', '--version', '1'], { config });
  assert.equal(dlOne.code, 0, dlOne.stderr);
  assert.deepEqual(fs.readdirSync(one), ['style.css']);

  const noFile = await run(['read', p.id, '--path', 'missing.js'], { config });
  assert.equal(noFile.code, 1);
  assert.match(noFile.stderr, /v2 of artifact [a-z0-9]{24} has no file "missing\.js" \(files: img\/pic\.png, index\.html, style\.css\)/);
  const noVersion = await run(['read', p.id, '--version', '99'], { config });
  assert.equal(noVersion.code, 1);
  assert.match(noVersion.stderr, /has no version 99 \(latest is v2\)/);
  const unknown = await run(['info', 'zzzzzzzzzzzzzzzzzzzzzzzz'], { config });
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /artifact zzzzzzzzzzzzzzzzzzzzzzzz not found/);
});

test('read --out checks every path first and refuses hidden, unsafe and clashing names', async () => {
  const config = loggedIn();
  write('escape/page.html', '<title>Escape</title>');
  const p = published(await run(['publish', 'escape/page.html'], { config }));
  const a = fake.artifacts.get(p.id);
  const only = (...names) => {
    a.versions.at(-1).files = a.versions.at(-1).files.filter((f) => f.path === 'index.html');
    for (const n of names) fake.injectFile(p.id, a.latest, n, 'pwned');
  };
  const cases = [
    ['../evil.txt', /would escape|must not contain "\." or "\.\." segments/],
    ['a/../../evil.txt', /must not contain "\." or "\.\." segments/],
    ['/tmp/evil.txt', /must be relative/],
    ['.git/hooks/pre-commit', /has a hidden segment "\.git"/],
    ['sub/.env', /has a hidden segment "\.env"/],
    ['con', /reserved device name "con"/],
    ['NUL.txt', /reserved device name "NUL\.txt"/],
    ['Lpt1', /reserved device name/],
    ['com9.log', /reserved device name/],
    ['aux .txt', /reserved device name/],
    ['page.html:stream', /file names can't use/],
    ['trail.', /ending in "\." or " "/],
    ['trail ', /ending in "\." or " "/],
    ['GIT~1/config', /Windows short \(8\.3\) name/],
    ['a|b', /file names can't use/],
    ['what?.txt', /file names can't use/],
    ['rtl\u202etxt.exe', /invisible control characters/],
  ];
  for (const [name, re] of cases) {
    only(name);
    const parent = fs.mkdtempSync(path.join(tmp, 'esc-'));
    const r = await run(['read', p.id, '--out', path.join(parent, 'out')], { config });
    assert.equal(r.code, 1, `${JSON.stringify(name)}: ${r.stderr}`);
    assert.match(r.stderr, /^self-artifact: refusing to download into .* \(nothing was written\): /);
    assert.match(r.stderr, re, name);
    assert.deepEqual(fs.readdirSync(parent), [], `nothing is created for ${JSON.stringify(name)}`);
  }
  for (const [names, re] of [[['a', 'a/b'], /"a" is both a file and a directory/], [['a/b', 'a'], /"a" is both a file and a directory/],
    [['Readme.txt', 'README.txt'], /"README\.txt" clashes with "Readme\.txt"/]]) {
    only(...names);
    const parent = fs.mkdtempSync(path.join(tmp, 'esc-'));
    const r = await run(['read', p.id, '--out', path.join(parent, 'out')], { config });
    assert.equal(r.code, 1, names.join(' + '));
    assert.match(r.stderr, re);
    assert.deepEqual(fs.readdirSync(parent), []);
  }
  // A literal "%2e%2e" is just a name, not a traversal.
  only('%2e%2e/x.txt');
  const literal = fs.mkdtempSync(path.join(tmp, 'esc-'));
  const ok = await run(['read', p.id, '--out', literal], { config });
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(fs.readFileSync(path.join(literal, '%2e%2e', 'x.txt'), 'utf8'), 'pwned');
});

test('read --out never overwrites without --force and never writes through links', async () => {
  const config = loggedIn();
  write('force/page.html', '<title>Force</title>');
  const p = published(await run(['publish', 'force/page.html'], { config }));
  const page = '<title>Force</title>';

  const out = fs.mkdtempSync(path.join(tmp, 'force-'));
  const victim = path.join(fs.mkdtempSync(path.join(tmp, 'victim-')), 'victim.txt');
  fs.writeFileSync(victim, 'victim', { mode: 0o755 });
  fs.linkSync(victim, path.join(out, 'index.html')); // a hard link sits where index.html goes
  let r = await run(['read', p.id, '--out', out], { config });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /index\.html already exists \(pass --force to replace existing files\)/);
  assert.equal(fs.readFileSync(victim, 'utf8'), 'victim');
  r = await run(['read', p.id, '--out', out, '--force'], { config });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(out, 'index.html'), 'utf8'), page);
  assert.equal(fs.readFileSync(victim, 'utf8'), 'victim', 'the hard link is replaced, not written through');
  if (POSIX) assert.equal(mode(path.join(out, 'index.html')) & 0o111, 0, 'a fresh file, not the old (executable) inode');
  assert.deepEqual(fs.readdirSync(out), ['index.html'], 'no temp files are left behind');

  if (POSIX) {
    const out2 = fs.mkdtempSync(path.join(tmp, 'force-'));
    const target = path.join(fs.mkdtempSync(path.join(tmp, 'victim-')), 'keep.txt');
    fs.writeFileSync(target, 'keep');
    fs.symlinkSync(target, path.join(out2, 'index.html'));
    r = await run(['read', p.id, '--out', out2], { config });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /already exists/);
    r = await run(['read', p.id, '--out', out2, '--force'], { config });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(fs.lstatSync(path.join(out2, 'index.html')).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(target, 'utf8'), 'keep', 'the symlink is replaced, its target untouched');

    // A symlinked subdirectory is refused before anything is created (inside or outside).
    const a = fake.artifacts.get(p.id);
    fake.injectFile(p.id, a.latest, 'sub/deep/file.txt', 'data');
    const parent = fs.mkdtempSync(path.join(tmp, 'esc-'));
    const outside = fs.mkdtempSync(path.join(tmp, 'outside-'));
    fs.mkdirSync(path.join(parent, 'out'));
    fs.symlinkSync(outside, path.join(parent, 'out', 'sub'));
    r = await run(['read', p.id, '--out', path.join(parent, 'out')], { config });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /"sub\/deep\/file\.txt": .*out\/sub is a symlink/);
    assert.deepEqual(fs.readdirSync(outside), []);
    assert.equal(fs.existsSync(path.join(parent, 'out', 'index.html')), false);
  }

  const lone = await run(['read', p.id, '--force'], { config });
  assert.equal(lone.code, 2);
  assert.match(lone.stderr, /--force only applies together with --out/);
  const hidden = await run(['read', p.id, '--out', path.join(tmp, '.hidden-out', 'x')], { config });
  assert.equal(hidden.code, 1);
  assert.match(hidden.stderr, /refusing to download into .*: its path contains the hidden segment "\.hidden-out"/);
  assert.equal(fs.existsSync(path.join(tmp, '.hidden-out')), false);
  const intoConfig = await run(['read', p.id, '--out', path.join(config, 'dl')], { config });
  assert.equal(intoConfig.code, 1);
  assert.match(intoConfig.stderr, /inside the self-artifact config directory/);
});

/** Publish "Đề xuất và kế hoạch Q4" twice (v1: page "one", v2: page "two"); both versions have img/pic.png. */
async function publishForExport(config, dir) {
  write(`${dir}/page.html`, '<title>Đề xuất và kế hoạch Q4</title><p>one</p>');
  write(`${dir}/pic.png`, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  const p = published(await run(['publish', `${dir}/page.html`, '--file', `img/pic.png=${dir}/pic.png`], { config }));
  write(`${dir}/page.html`, '<title>Đề xuất và kế hoạch Q4</title><p>two</p>');
  assert.equal(published(await run(['publish', `${dir}/page.html`], { config })).version, 2);
  return p;
}

const zipRequests = (id) => fake.find('GET', `/api/artifacts/${id}/zip`);

test('export saves ./<slug>-v<N>.zip, refuses to overwrite without --force, and takes --version and --out', async () => {
  const config = loggedIn();
  const p = await publishForExport(config, 'exp');
  const dir = fs.mkdtempSync(path.join(tmp, 'export-'));
  const name = 'de-xuat-va-ke-hoach-q4-v2.zip';

  let r = await run(['export', p.id], { config, cwd: dir });
  assert.equal(r.code, 0, r.stderr);
  const saved = fs.readFileSync(path.join(dir, name));
  assert.equal(r.stdout, `Saved ${name} (${formatBytes(saved.length)}) · v2\n`);
  assert.equal(r.stderr, '');
  assert.deepEqual(saved, fake.lastZip, 'the bytes the server sent, unchanged');
  const entries = readZip(saved);
  assert.deepEqual(entries.map((e) => e.name), ['de-xuat-va-ke-hoach-q4-v2/img/pic.png', 'de-xuat-va-ke-hoach-q4-v2/index.html']);
  assert.equal(entries[1].content.toString(), '<title>Đề xuất và kế hoạch Q4</title><p>two</p>');
  assert.deepEqual(zipRequests(p.id).at(-1).query, { version: '2' }, 'asks for the version the file is named after');

  // An existing file is refused before anything is downloaded; nothing changes, no temp file is left.
  const asked = zipRequests(p.id).length;
  r = await run(['export', p.id], { config, cwd: dir });
  assert.equal(r.code, 1);
  assert.match(r.stderr, new RegExp(`^self-artifact: refusing to replace .*${name.replace(/\./g, '\\.')}: it already exists \\(pass --force to replace it\\)\\n$`));
  assert.equal(zipRequests(p.id).length, asked);
  assert.deepEqual(fs.readdirSync(dir), [name]);
  assert.deepEqual(fs.readFileSync(path.join(dir, name)), saved);

  fs.writeFileSync(path.join(dir, name), 'old');
  r = await run(['export', p.id, '--force'], { config, cwd: dir });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(fs.readFileSync(path.join(dir, name)), fake.lastZip);
  assert.deepEqual(fs.readdirSync(dir), [name]);

  // --version and --out FILE (a URL works as the reference too).
  r = await run(['export', p.url, '--version', '1', '--out', 'first.zip'], { config, cwd: dir });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, `Saved first.zip (${formatBytes(fs.statSync(path.join(dir, 'first.zip')).size)}) · v1\n`);
  const v1 = readZip(fs.readFileSync(path.join(dir, 'first.zip')));
  assert.deepEqual(v1.map((e) => e.name), ['de-xuat-va-ke-hoach-q4-v1/img/pic.png', 'de-xuat-va-ke-hoach-q4-v1/index.html']);
  assert.equal(v1[1].content.toString(), '<title>Đề xuất và kế hoạch Q4</title><p>one</p>');

  // --out DIR (an existing directory, or a path ending in "/") gets the default name inside.
  fs.mkdirSync(path.join(dir, 'sub'));
  for (const out of ['sub', `sub${path.sep}`]) {
    fs.rmSync(path.join(dir, 'sub', name), { force: true });
    r = await run(['export', p.id, '--out', out], { config, cwd: dir });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`^Saved sub[\\\\/]${name.replace(/\./g, '\\.')} \\(`));
    assert.deepEqual(fs.readdirSync(path.join(dir, 'sub')), [name]);
  }
  r = await run(['export', p.id, '--out', path.join(dir, 'sub', name)], { config, cwd: dir });
  assert.equal(r.code, 1, 'an explicit --out FILE that exists is refused too');
  assert.match(r.stderr, /already exists \(pass --force to replace it\)/);

  // Help.
  r = await run(['export', '--help'], { config });
  assert.equal(r.code, 0);
  assert.match(r.stdout, /^Usage: self-artifact export <id\|url> \[--version N\] \[--out FILE\|-\] \[--force\]\n/);
  assert.match((await run(['help'], { config })).stdout, /\n {2}export <id\|url> \[--version N\] \[--out FILE\|-\] \[--force\]\n/);
});

test('export refuses bad targets and unknown versions before downloading anything', async () => {
  const config = loggedIn();
  const p = await publishForExport(config, 'exp-bad');
  const dir = fs.mkdtempSync(path.join(tmp, 'export-'));
  const asked = zipRequests(p.id).length;
  const cases = [
    [['--version', '9'], /^self-artifact: artifact [a-z0-9]{24} has no version 9 \(latest is v2\)$/m],
    [['--out', path.join(dir, 'missing', 'x.zip')], /refusing to write .*x\.zip: .*missing does not exist/],
    [['--out', path.join(config, 'x.zip')], /refusing to write .*: it is inside the self-artifact config directory/],
    [['--out', path.join(tmp, '.hidden-export', 'x.zip')], /refusing to write .*: its path contains the hidden segment "\.hidden-export"/],
  ];
  for (const [args, re] of cases) {
    const r = await run(['export', p.id, ...args], { config, cwd: dir });
    assert.equal(r.code, 1, `${args.join(' ')}: ${r.stderr}`);
    assert.match(r.stderr, re);
  }
  assert.equal(zipRequests(p.id).length, asked);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal(fs.existsSync(path.join(tmp, '.hidden-export')), false);

  const unknown = await run(['export', 'zzzzzzzzzzzzzzzzzzzzzzzz'], { config, cwd: dir });
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /artifact zzzzzzzzzzzzzzzzzzzzzzzz not found/);

  // The version number becomes part of the file name: a crafted one is refused.
  fake.setDetailHook((d) => ({ ...d, latest: '../../evil', versions: d.versions.map((x) => ({ ...x, version: '../../evil' })) }));
  try {
    const r = await run(['export', p.id], { config, cwd: dir });
    assert.equal(r.code, 1);
    assert.match(r.stderr, new RegExp(`^self-artifact: the server sent an invalid version number for artifact ${p.id}\\n$`));
  } finally {
    fake.setDetailHook(null);
  }
  assert.equal(zipRequests(p.id).length, asked);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.deepEqual(fs.readdirSync(tmp).filter((f) => f.includes('evil')), []);
  for (const [args, re] of [[[], /missing argument/], [[p.id, '--version', '0'], /--version must be between 1/],
    [[p.id, '--out'], /--out requires a value/], [[p.id, '--out', '-', '--force'], /--force does not apply to --out -/]]) {
    const r = await run(['export', ...args], { config, cwd: dir });
    assert.equal(r.code, 2, `${args.join(' ')}: ${r.stderr}`);
    assert.match(r.stderr, re);
  }
});

test('export --out - streams the archive to stdout, but never to a terminal', async () => {
  const config = loggedIn();
  const p = await publishForExport(config, 'exp-stdout');
  const dir = fs.mkdtempSync(path.join(tmp, 'export-'));
  const r = await run(['export', p.id, '--out', '-'], { config, cwd: dir });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.deepEqual(r.stdoutBuf, fake.lastZip);
  assert.equal(readZip(r.stdoutBuf).length, 2);
  assert.deepEqual(fs.readdirSync(dir), [], 'nothing is written to disk');

  const probe = path.join(tmp, 'tty-stdout-probe.mjs');
  fs.writeFileSync(probe, `
    Object.defineProperty(process.stdout, 'isTTY', { value: true });
    const { main } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'src/cli/main.js')).href)});
    const code = await main(process.argv.slice(2));
    if (typeof code === 'number') process.exitCode = code;
  `);
  const asked = zipRequests(p.id).length;
  const tty = await run(['export', p.id, '--out', '-'], { config, cwd: dir, bin: probe });
  assert.equal(tty.code, 1);
  assert.equal(tty.stdout, '');
  assert.match(tty.stderr, /^self-artifact: refusing to write a zip archive to the terminal — redirect stdout or use --out FILE\n$/);
  assert.equal(zipRequests(p.id).length, asked);
});

test('a failed export leaves nothing behind; a server without zip export says so', async () => {
  const config = loggedIn();
  const p = await publishForExport(config, 'exp-fail');
  const dir = fs.mkdtempSync(path.join(tmp, 'export-'));
  const name = 'de-xuat-va-ke-hoach-q4-v2.zip';
  fake.setZipCutoff(60);
  try {
    let r = await run(['export', p.id], { config, cwd: dir });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /^self-artifact: the download from http:\/\/127\.0\.0\.1:\d+ broke off \(connection closed unexpectedly\)\n$/);
    assert.deepEqual(fs.readdirSync(dir), [], 'no partial zip and no temp file');
    fs.writeFileSync(path.join(dir, name), 'keep me');
    r = await run(['export', p.id, '--force'], { config, cwd: dir });
    assert.equal(r.code, 1);
    assert.deepEqual(fs.readdirSync(dir), [name]);
    assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), 'keep me', 'the old file survives a failed --force');
  } finally {
    fake.setZipCutoff(null);
  }
  fake.setOverride((method, p2) => (p2.endsWith('/zip') ? [404, { error: 'not_found', message: 'no such API endpoint' }] : null));
  try {
    const r = await run(['export', p.id, '--out', 'new.zip'], { config, cwd: dir });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /^self-artifact: http:\/\/127\.0\.0\.1:\d+ can't export zip archives yet — update the server\n$/);
    assert.equal(fs.existsSync(path.join(dir, 'new.zip')), false);
  } finally {
    fake.setOverride(null);
  }
  // The artifact was deleted between the lookup and the download.
  fake.setOverride((method, p2) => (p2.endsWith('/zip') ? [404, { error: 'not_found', message: 'artifact not found' }] : null));
  try {
    const r = await run(['export', p.id, '--out', 'new.zip'], { config, cwd: dir });
    assert.equal(r.code, 1);
    assert.match(r.stderr, new RegExp(`^self-artifact: artifact ${p.id} not found\\n$`));
  } finally {
    fake.setOverride(null);
  }
  assert.deepEqual(fs.readdirSync(dir), [name]);
});

test('share, edit and delete', async () => {
  const config = loggedIn();
  const file = write('sed/page.html', '<title>Share me</title>');
  const p = published(await run(['publish', 'sed/page.html'], { config }));

  const share = await run(['share', p.url], { config });
  assert.equal(share.code, 0, share.stderr);
  assert.match(share.stdout, /Shared "Share me" — anyone with the link can view it:/);
  assert.match(share.stdout, new RegExp(`^${p.url}$`, 'm'));
  assert.equal(fake.artifacts.get(p.id).visibility, 'link');
  const unshare = await run(['share', p.id, '--private'], { config });
  assert.match(unshare.stdout, /is private — only you can view it/);
  assert.equal(fake.artifacts.get(p.id).visibility, 'private');

  let since = fake.requests.length;
  const edit = await run(['edit', p.id, '--title', 'Renamed', '--icon', 'map', '--db'], { config });
  assert.equal(edit.code, 0, edit.stderr);
  assert.match(edit.stdout, /Updated "Renamed"/);
  assert.match(edit.stdout, /Page database enabled/);
  assert.deepEqual(newRequests(since)[0].body, { title: 'Renamed', icon: 'map', capabilities: { db: true } });
  since = fake.requests.length;
  const noDb = await run(['edit', p.id, '--no-db', '--description', ''], { config });
  assert.match(noDb.stdout, /Page database disabled/);
  assert.deepEqual(newRequests(since)[0].body, { description: '', capabilities: { db: false } });
  const nothing = await run(['edit', p.id], { config });
  assert.equal(nothing.code, 2);
  assert.match(nothing.stderr, /nothing to change — pass --title, --description, --icon, --db, --no-db, --passcode or --no-passcode/);
  const editJson = JSON.parse((await run(['edit', p.id, '--title', 'Again', '--json'], { config })).stdout);
  assert.equal(editJson.title, 'Again');

  const refuse = await run(['delete', p.id], { config });
  assert.equal(refuse.code, 1);
  assert.match(refuse.stderr, /refusing to delete without confirmation — pass --yes/);
  assert.ok(fake.artifacts.has(p.id));

  const del = await run(['delete', p.url, '--yes'], { config });
  assert.equal(del.code, 0, del.stderr);
  assert.match(del.stdout, new RegExp(`^Deleted ${p.id}$`, 'm'));
  assert.equal(fake.artifacts.has(p.id), false);
  assert.equal(`${fake.url}|${file}` in memory(config), false, 'delete forgets the republish mapping');
  const again = await run(['delete', p.id, '-y'], { config });
  assert.equal(again.code, 1);
  assert.match(again.stderr, /artifact [a-z0-9]{24} not found/);
});

test('share and edit set or remove a passcode; list, info and publish show it', async () => {
  const config = loggedIn();
  write('pass/page.html', '<title>Locked</title>');
  const p = published(await run(['publish', 'pass/page.html'], { config }));
  const lastPatch = () => fake.find('PATCH', `/api/artifacts/${p.id}`).at(-1).body;

  const share = await run(['share', p.url, '--passcode', 'tiger-lily-42'], { config });
  assert.equal(share.code, 0, share.stderr);
  assert.equal(share.stdout, `Shared "Locked" — anyone with the link and the passcode can view it:\n${p.url}\n` +
    'Passcode set — send it separately from the link (it can\'t be shown again).\n');
  assert.deepEqual(lastPatch(), { visibility: 'link', passcode: 'tiger-lily-42' });
  assert.equal(fake.artifacts.get(p.id).passcode, 'tiger-lily-42');

  const list = await run(['list', '-q', 'Locked'], { config });
  assert.match(list.stdout, new RegExp(`^Locked\\s+link\\+passcode\\s+v1\\s+\\S+ \\S+\\s+${p.url}$`, 'm'));
  const info = await run(['info', p.id], { config });
  assert.match(info.stdout, /^ {2}Visibility {3}link \(anyone with the URL and the passcode can view\)$/m);
  assert.match(info.stdout, /^ {2}Passcode {5}on \(link viewers must enter it\)$/m);
  const infoJson = JSON.parse((await run(['info', p.id, '--json'], { config })).stdout);
  assert.equal(infoJson.hasPasscode, true);
  assert.equal('passcode' in infoJson, false);
  const republish = await run(['publish', 'pass/page.html'], { config });
  assert.equal(published(republish).visibility, 'link+passcode');
  // Sharing again (no passcode flag) keeps the passcode and does not send the field.
  const again = await run(['share', p.id], { config });
  assert.equal(again.stdout, `Shared "Locked" — anyone with the link and the passcode can view it:\n${p.url}\n`);
  assert.deepEqual(lastPatch(), { visibility: 'link' });

  // Private: the passcode stays and applies once shared again.
  const priv = await run(['share', p.id, '--private'], { config });
  assert.equal(priv.stdout, `"Locked" is private — only you can view it (earlier share links stop working):\n${p.url}\n` +
    'It has a passcode, which applies once it is shared.\n');
  assert.match((await run(['list', '-q', 'Locked'], { config })).stdout, /^Locked\s+private\s+v2\s/m);
  assert.match((await run(['info', p.id], { config })).stdout, /^ {2}Passcode {5}on \(link viewers must enter it\)$/m);

  // edit: a passcode alone is something to change. "-" reads the first non-empty line of stdin
  // (NFC-normalized and trimmed, like the server does).
  const fromStdin = await run(['edit', p.id, '--passcode', '-'], { config, input: '\n  Cafe\u0301 au lait  \nsecond line\n' });
  assert.equal(fromStdin.code, 0, fromStdin.stderr);
  assert.equal(fromStdin.stdout, `Updated "Locked" · ${p.url}\n` +
    'Passcode set — it applies once the artifact is shared; send it separately from the link (it can\'t be shown again).\n');
  assert.deepEqual(lastPatch(), { passcode: 'Caf\u00e9 au lait' });

  const removed = await run(['edit', p.id, '--no-passcode', '--title', 'Open'], { config });
  assert.equal(removed.code, 0, removed.stderr);
  assert.equal(removed.stdout, `Updated "Open" · ${p.url}\nPasscode removed.\n`);
  assert.deepEqual(lastPatch(), { title: 'Open', passcode: null });
  assert.equal(fake.artifacts.get(p.id).passcode, null);
  assert.match((await run(['info', p.id], { config })).stdout, /^ {2}Passcode {5}off$/m);

  // 128 code points are fine even when they take 256 UTF-16 units.
  const long = await run(['edit', p.id, '--passcode', '\u{1F512}'.repeat(128)], { config });
  assert.equal(long.code, 0, long.stderr);
  assert.equal([...fake.artifacts.get(p.id).passcode].length, 128);

  assert.equal((await run(['edit', p.id, '--passcode=another-one-99'], { config })).code, 0);
  const shareRemove = await run(['share', p.id, '--no-passcode'], { config });
  assert.equal(shareRemove.code, 0, shareRemove.stderr);
  assert.equal(shareRemove.stdout, `Shared "Open" — anyone with the link can view it:\n${p.url}\nPasscode removed.\n`);
  assert.deepEqual(lastPatch(), { visibility: 'link', passcode: null });
  assert.match((await run(['list', '-q', 'Open'], { config })).stdout, /^Open\s+link\s+v2\s/m);

  // --json prints what the server returned (hasPasscode, never the passcode).
  const json = JSON.parse((await run(['share', p.id, '--passcode', 'tiger-lily-42', '--json'], { config })).stdout);
  assert.equal(json.hasPasscode, true);
  assert.equal(JSON.stringify(json).includes('tiger-lily'), false);

  // Older servers report no hasPasscode (no Passcode row) and reject the field: that error surfaces.
  fake.setDetailHook((d) => {
    const { hasPasscode: _, ...rest } = d;
    return rest;
  });
  try {
    const old = await run(['info', p.id], { config });
    assert.equal(old.code, 0, old.stderr);
    assert.doesNotMatch(old.stdout, /Passcode/);
    assert.match(old.stdout, /^ {2}Visibility {3}link \(anyone with the URL can view\)$/m);
    assert.match((await run(['share', p.id], { config })).stdout, /^Shared "Open" — anyone with the link can view it:$/m);
  } finally {
    fake.setDetailHook(null);
  }
  fake.setOverride((method) => (method === 'PATCH' ? [400, { error: 'bad_request', message: 'unknown field in body: passcode' }] : null));
  try {
    const old = await run(['share', p.id, '--passcode', 'tiger-lily-42'], { config });
    assert.equal(old.code, 1);
    assert.equal(old.stderr, 'self-artifact: unknown field in body: passcode\n');
    assert.equal(old.stdout, '');
  } finally {
    fake.setOverride(null);
  }
});

test('bad passcodes and conflicting passcode flags are refused before any request', async () => {
  const config = loggedIn();
  const p = published(await run(['publish', write('badpass/page.html', '<title>Bad pass</title>')], { config }));
  const since = fake.requests.length;
  const cases = [
    [['share', p.id, '--passcode', 'qz9'], /the passcode must be 6 to 128 characters \(got 3\)/],
    [['edit', p.id, '--passcode', '  qz9  '], /must be 6 to 128 characters \(got 3\)/],
    [['edit', p.id, '--passcode', 'x'.repeat(129)], /must be 6 to 128 characters \(got 129\)/],
    [['edit', p.id, '--passcode', '\u{1F512}'.repeat(129)], /must be 6 to 128 characters \(got 129\)/],
    [['share', p.id, '--passcode', ''], /the passcode is empty — use --no-passcode to remove it/],
    [['edit', p.id, '--passcode=   '], /the passcode is empty — use --no-passcode to remove it/],
    [['share', p.id, '--passcode', 'tab\there'], /the passcode must not contain control characters/],
    [['share', p.id, '--passcode', 'tiger-lily-42', '--no-passcode'], /--passcode and --no-passcode cannot be combined/],
    [['edit', p.id, '--no-passcode', '--passcode=tiger-lily-42'], /--passcode and --no-passcode cannot be combined/],
    [['share', p.id, '--passcode', '-'], /no passcode given \(pipe it on stdin or type it at the prompt; --no-passcode removes it\)/, ''],
    [['edit', p.id, '--passcode', '-'], /no passcode given/, '\n   \n'],
    [['share', p.id, '--passcode', '-'], /must be 6 to 128 characters \(got 3\)/, 'qz9\n'],
    [['share', p.id, '--passcode'], /option --passcode requires a value/],
    [['share', p.id, '--no-passcode=yes'], /option --no-passcode does not take a value/],
  ];
  for (const [args, re, input] of cases) {
    const r = await run(args, { config, input });
    assert.equal(r.code, 2, `${args.join(' ')}: ${r.stderr}`);
    assert.match(r.stderr, re);
    assert.equal(r.stdout, '');
  }
  assert.equal(newRequests(since).length, 0, 'nothing was sent');
  assert.equal(fake.artifacts.get(p.id).visibility, 'private');
});

test('--passcode - on a terminal asks twice without echo and refuses a mismatch', async () => {
  const config = loggedIn();
  const p = published(await run(['publish', write('ttypass/page.html', '<title>Prompted</title>')], { config }));
  const since = fake.requests.length;
  const mismatch = await runAtPrompts(['share', p.id, '--passcode', '-'], ['typed-at-prompt-1', 'typed-at-prompt-2'], { config });
  assert.equal(mismatch.code, 2, mismatch.stderr);
  assert.match(mismatch.stderr, /^Passcode: \nRepeat passcode: \nself-artifact: the two passcodes do not match — nothing was changed$/m);
  const empty = await runAtPrompts(['edit', p.id, '--passcode', '-'], [''], { config });
  assert.equal(empty.code, 2, empty.stderr);
  assert.match(empty.stderr, /^Passcode: \nself-artifact: no passcode given/);
  assert.equal(newRequests(since).length, 0, 'nothing was sent');

  const ok = await runAtPrompts(['share', p.id, '--passcode', '-'], ['typed-at-prompt-1', ' typed-at-prompt-1'], { config });
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(ok.stderr, 'Passcode: \nRepeat passcode: \n');
  assert.match(ok.stdout, /^Shared "Prompted" — anyone with the link and the passcode can view it:$/m);
  assert.deepEqual(newRequests(since).map((r) => r.body), [{ visibility: 'link', passcode: 'typed-at-prompt-1' }]);
});

const coverPosts = (id) => fake.find('POST', `/api/artifacts/${id}/cover`);
const coverGets = (id) => fake.find('GET', `/api/artifacts/${id}/cover`);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** The "Card: <url>" line of an artifact (the hash in ?v= changes with the card). */
const cardRe = (id) => `Card: ${escapeRe(fake.url)}/a/${id}/og\\.png\\?v=[0-9a-f]{16}`;
/** stdout of `cover`: exactly this line, then the card line. */
const coverOut = (id, line) => new RegExp(`^${escapeRe(line)}\\n${cardRe(id)}\\n$`);

/** Run the CLI with `cover --wait` polling every `intervalMs` and giving up after `timeoutMs`. */
function runQuickWait(args, { config, intervalMs = 20, timeoutMs = 10_000 }) {
  const probe = path.join(tmp, 'cover-wait-probe.mjs');
  fs.writeFileSync(probe, `
    const { COVER_WAIT } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'src/cli/commands.js')).href)});
    Object.assign(COVER_WAIT, JSON.parse(process.env.COVER_WAIT_TEST));
    const { main } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'src/cli/main.js')).href)});
    const code = await main(process.argv.slice(2));
    if (typeof code === 'number') process.exitCode = code;
  `);
  return run(args, { config, bin: probe, env: { COVER_WAIT_TEST: JSON.stringify({ intervalMs, timeoutMs }) } });
}

test('cover shows the link-preview picture and draws, describes, resets or removes it', async () => {
  const config = loggedIn();
  const p = published(await run(['publish', write('cover/page.html', '<title>Hướng dẫn pha cà phê phin</title>')], { config }));
  const since = coverPosts(p.id).length;

  // A server without an image model (COVER_IMAGE_URL): the status says so, a change is refused.
  let r = await run(['cover', p.id], { config });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, coverOut(p.id, 'Cover pictures are not set up on this server (COVER_IMAGE_URL).'));
  r = await run(['cover', p.id, '--new'], { config });
  assert.equal(r.code, 1);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, `self-artifact: cover pictures are not set up on ${fake.url} (COVER_IMAGE_URL)\n`);

  fake.setCovers({ enabled: true });
  try {
    r = await run(['cover', p.url], { config });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, coverOut(p.id, 'No picture yet (one is drawn soon; --new draws it now)'));
    assert.equal(r.stderr, '');

    r = await run(['cover', p.id, '--new'], { config });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, coverOut(p.id, 'Drawing a picture…'));
    assert.match((await run(['cover', p.id], { config })).stdout, coverOut(p.id, 'Drawing a picture…'));
    r = await run(['cover', p.id], { config });
    assert.match(r.stdout, coverOut(p.id, 'Picture: a sunny illustration of Hướng dẫn pha cà phê phin (written by the language model)'));
    const status = JSON.parse((await run(['cover', p.id, '--json'], { config })).stdout);
    assert.equal(status.state, 'ready');
    assert.equal(r.stdout.split('\n')[1], `Card: ${fake.url}${status.preview}`, 'the card is the preview path on the server URL');

    // --scene sends the scene the way the server stores it; later pictures keep using it.
    r = await run(['cover', p.id, '--scene', '  a phin filter   dripping coffee\tinto a glass '], { config });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, coverOut(p.id, 'Drawing a picture…'));
    const drawing = JSON.parse((await run(['cover', p.id, '--json'], { config })).stdout);
    assert.deepEqual({ ...drawing, picture: undefined, preview: undefined }, {
      enabled: true, state: 'drawing', scene: 'a phin filter dripping coffee into a glass', off: false, picture: undefined, preview: undefined,
    });
    assert.match((await run(['cover', p.id], { config })).stdout, coverOut(p.id, 'Picture: a phin filter dripping coffee into a glass (your description)'));

    r = await run(['cover', p.id, '--auto'], { config });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, coverOut(p.id, 'Drawing a picture…'));
    r = await run(['cover', p.id, '--off'], { config });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, coverOut(p.id, 'No picture (turned off)'));
    assert.equal(JSON.parse((await run(['cover', p.id, '--json'], { config })).stdout).picture, null);

    assert.deepEqual(coverPosts(p.id).slice(since).map((x) => x.body), [
      {}, // refused: covers off
      {},
      { scene: 'a phin filter dripping coffee into a glass' },
      { scene: null },
      { off: true },
    ]);
    // Spaces collapse before the length check, like on the server: 450 typed, 299 sent.
    r = await run(['cover', p.id, '--scene', ` ${'a  '.repeat(150)}`], { config });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(coverPosts(p.id).at(-1).body.scene.length, 299);
  } finally {
    fake.setCovers(null);
  }

  // Help.
  r = await run(['cover', '--help'], { config });
  assert.equal(r.code, 0);
  assert.match(r.stdout, /^Usage: self-artifact cover <id\|url> \[--new \| --scene TEXT \| --auto \| --off\] \[--wait\] \[--json\]\n/);
  assert.equal((await run(['help', 'cover'], { config })).stdout, r.stdout);
  assert.match((await run(['help'], { config })).stdout, /\n {2}cover <id\|url> \[--new \| --scene TEXT \| --auto \| --off\] \[--wait\] \[--json\]\n/);
});

test('cover --wait polls until the picture is drawn and exits with 1 when it fails or takes too long', async () => {
  const config = loggedIn();
  const p = published(await run(['publish', write('coverwait/page.html', '<title>Kubernetes upgrade runbook</title>')], { config }));
  try {
    // The real interval: one check, 2 seconds after the picture was asked for.
    fake.setCovers({ enabled: true, steps: ['drawing'] });
    let r = await run(['cover', p.id, '--new', '--wait'], { config });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stderr, 'Drawing a picture…\n');
    assert.match(r.stdout, coverOut(p.id, 'Picture: a sunny illustration of Kubernetes upgrade runbook (written by the language model)'));
    const [post] = coverPosts(p.id).slice(-1);
    const gets = coverGets(p.id).filter((g) => g.at > post.at);
    assert.equal(gets.length, 1);
    assert.ok(gets[0].at - post.at >= 1900, `checked again after ${gets[0].at - post.at} ms`);

    // Queued → drawing → ready, with a quicker interval from here on.
    fake.setCovers({ enabled: true });
    let asked = coverGets(p.id).length;
    r = await runQuickWait(['cover', p.id, '--scene', 'a checklist on a clipboard next to a ship wheel', '--wait'], { config });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stderr, 'Drawing a picture…\n');
    assert.match(r.stdout, coverOut(p.id, 'Picture: a checklist on a clipboard next to a ship wheel (your description)'));
    assert.equal(coverGets(p.id).length - asked, 2);

    // Nothing to wait for: one request. --json prints only the final status.
    asked = coverGets(p.id).length;
    r = await runQuickWait(['cover', p.id, '--wait', '--json'], { config });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).state, 'ready');
    assert.equal(coverGets(p.id).length - asked, 1);
    r = await runQuickWait(['cover', p.id, '--new', '--wait', '--json'], { config });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stderr, '', 'no progress note with --json');
    assert.equal(JSON.parse(r.stdout).state, 'ready');
    r = await runQuickWait(['cover', p.id, '--off', '--wait'], { config });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, coverOut(p.id, 'No picture (turned off)'));

    // A picture that can't be drawn: a failure while waiting for it, a plain answer otherwise.
    fake.setCovers({ enabled: true, fail: 'images.example.test answered 500: out of memory' });
    r = await runQuickWait(['cover', p.id, '--new', '--wait'], { config });
    assert.equal(r.code, 1);
    assert.equal(r.stderr, 'Drawing a picture…\n');
    assert.match(r.stdout, coverOut(p.id, 'Couldn\'t draw a picture: images.example.test answered 500: out of memory'));
    r = await run(['cover', p.id], { config });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, coverOut(p.id, 'Couldn\'t draw a picture: images.example.test answered 500: out of memory'));
    r = await run(['cover', p.id, '--json', '--wait'], { config });
    assert.equal(r.code, 1);
    assert.equal(JSON.parse(r.stdout).error, 'images.example.test answered 500: out of memory');

    // Still waiting for its turn when the time is up.
    fake.setCovers({ enabled: true, steps: Array(1000).fill('queued') });
    r = await runQuickWait(['cover', p.id, '--new', '--wait'], { config, timeoutMs: 300 });
    assert.equal(r.code, 1);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, 'Drawing a picture…\nself-artifact: gave up after 1 second: the picture is still waiting for its turn — ' +
      `check again later with: self-artifact cover ${p.id}\n`);
  } finally {
    fake.setCovers(null);
  }
  // Without cover pictures there is nothing to wait for.
  const r = await run(['cover', p.id, '--wait'], { config });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, coverOut(p.id, 'Cover pictures are not set up on this server (COVER_IMAGE_URL).'));
});

test('cover: older servers, unknown artifacts, bad options and crafted server answers', async () => {
  const config = loggedIn();
  const p = published(await run(['publish', write('coverbad/page.html', '<title>Cover checks</title>')], { config }));
  const since = fake.requests.length;
  const cases = [
    [['cover'], /missing argument — usage: self-artifact cover <id\|url> \[--new \| --scene TEXT \| --auto \| --off\] \[--wait\] \[--json\]/],
    [['cover', 'not-an-id'], /not an artifact id or URL: "not-an-id"/],
    [['cover', p.id, 'extra'], /unexpected argument "extra"/],
    [['cover', p.id, '--new', '--off'], /--new and --off cannot be combined/],
    [['cover', p.id, '--off', '--scene', 'a kettle'], /--scene and --off cannot be combined/],
    [['cover', p.id, '--auto', '--new'], /--new and --auto cannot be combined/],
    [['cover', p.id, '--scene', ''], /the scene is empty — use --auto to let the server pick one/],
    [['cover', p.id, '--scene=  \t '], /the scene is empty/],
    [['cover', p.id, '--scene', 'x'.repeat(301)], /the scene must be at most 300 characters \(got 301\)/],
    [['cover', p.id, '--scene'], /option --scene requires a value/],
    [['cover', p.id, '--wait=yes'], /option --wait does not take a value/],
    [['cover', p.id, '--bogus'], /unknown option --bogus/],
  ];
  for (const [args, re] of cases) {
    const r = await run(args, { config });
    assert.equal(r.code, 2, `${args.join(' ')}: ${r.stderr}`);
    assert.match(r.stderr, re);
    assert.equal(r.stdout, '');
  }
  assert.equal(newRequests(since).length, 0, 'nothing was sent');

  const unknown = await run(['cover', 'zzzzzzzzzzzzzzzzzzzzzzzz', '--new'], { config });
  assert.equal(unknown.code, 1);
  assert.equal(unknown.stderr, 'self-artifact: artifact zzzzzzzzzzzzzzzzzzzzzzzz not found\n');

  // What a server from before cover pictures answers for /cover.
  fake.setOverride((method, p2) => (p2.endsWith('/cover') ? [404, { error: 'not_found', message: 'no such API endpoint' }] : null));
  try {
    for (const args of [[], ['--scene', 'a kettle on a stove'], ['--off', '--wait']]) {
      const r = await run(['cover', p.id, ...args], { config });
      assert.equal(r.code, 1, args.join(' '));
      assert.equal(r.stdout, '');
      assert.equal(r.stderr, `self-artifact: ${fake.url} does not support cover pictures yet — update the server\n`);
    }
  } finally {
    fake.setOverride(null);
  }

  // Server text is escaped; only a root-relative preview path becomes a card URL.
  const ESC = '\u001b';
  const crafted = (picture, preview) => [200, { enabled: true, state: 'ready', scene: '', off: false, picture, preview }];
  const answers = [
    crafted({ scene: `tea${ESC}]52;c;ZXZpbA==\u0007\nCard: https://evil.example/x.png`, source: 'model' }, '//evil.example/og.png'),
    crafted({ scene: 'tea', source: '__proto__' }, 'https://evil.example/og.png'),
    crafted({ scene: 'tea', source: 'owner' }, `/a/${p.id}/og.png?v=1 ${ESC}[2J`),
  ];
  try {
    const outs = [];
    for (const answer of answers) {
      fake.setOverride((method, p2) => (p2.endsWith('/cover') ? answer : null));
      const r = await run(['cover', p.id], { config });
      assert.equal(r.code, 0, r.stderr);
      assert.doesNotMatch(r.stdout, RAW_CONTROL);
      outs.push(r.stdout);
    }
    assert.equal(outs[0], 'Picture: tea\\u001b]52;c;ZXZpbA==\\u0007\\nCard: https://evil.example/x.png (written by the language model)\n');
    assert.equal(outs[1], 'Picture: tea\n');
    assert.equal(outs[2], 'Picture: tea (your description)\n');
  } finally {
    fake.setOverride(null);
  }
});

test('open prints the URL and starts the opener (and never fails without one)', { skip: process.platform !== 'linux' }, async () => {
  const config = loggedIn();
  write('open/page.html', '<title>Open</title>');
  const p = published(await run(['publish', 'open/page.html'], { config }));
  const binDir = fs.mkdtempSync(path.join(tmp, 'bin-'));
  const log = path.join(binDir, 'opened.txt');
  fs.writeFileSync(path.join(binDir, 'xdg-open'), '#!/bin/sh\nprintf "%s" "$1" > "$OPEN_LOG"\n', { mode: 0o755 });
  const r = await run(['open', p.id], { config, env: { PATH: `${binDir}${path.delimiter}${process.env.PATH}`, OPEN_LOG: log } });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, `${p.url}\n`);
  for (let i = 0; i < 50 && !fs.existsSync(log); i++) await new Promise((res) => setTimeout(res, 50));
  assert.equal(fs.readFileSync(log, 'utf8'), p.url);

  const noOpener = await run(['open', p.url], { config, env: { PATH: fs.mkdtempSync(path.join(tmp, 'nobin-')) } });
  assert.equal(noOpener.code, 0, noOpener.stderr);
  assert.equal(noOpener.stdout, `${p.url}\n`);
});

test('db commands', async () => {
  const config = loggedIn();
  write('db/page.html', '<title>DB</title>');
  const p = published(await run(['publish', 'db/page.html', '--db'], { config }));
  const db = (...args) => run(['db', p.id, ...args], { config });
  const json = (r) => {
    assert.equal(r.code, 0, r.stderr);
    return JSON.parse(r.stdout);
  };

  assert.match((await db('collections')).stdout, /^No collections\.$/m);
  const added = json(await db('add', 'votes', '{"choice":"blue"}'));
  assert.match(added.id, /^[a-z0-9]{16}$/);
  assert.deepEqual(added.data, { choice: 'blue' });
  write('db/vote.json', '{"choice":"red"}');
  assert.deepEqual(json(await db('add', 'votes', '@db/vote.json')).data, { choice: 'red' });
  assert.deepEqual(json(await run(['db', p.id, 'add', 'votes', '-'], { config, input: '{"choice":"blue","n":2}' })).data, { choice: 'blue', n: 2 });

  const all = json(await db('list', 'votes'));
  assert.equal(all.total, 3);
  assert.equal(all.docs.length, 3);
  const blue = json(await db('list', 'votes', '--where', '{"choice":"blue"}', '--limit', '1'));
  assert.equal(blue.total, 2);
  assert.equal(blue.docs.length, 1);
  const page2 = json(await db('list', 'votes', '--offset', '2'));
  assert.equal(page2.docs.length, 1);

  assert.deepEqual(json(await db('get', 'votes', added.id)).data, { choice: 'blue' });
  assert.deepEqual(json(await db('set', 'votes', 'fixed', '[1,2,3]')).data, [1, 2, 3]);
  const merged = json(await db('update', 'votes', 'obj', '{"a":1}'));
  assert.deepEqual(merged.data, { a: 1 });
  assert.deepEqual(json(await db('update', 'votes', 'obj', '{"b":2}')).data, { a: 1, b: 2 });
  const coll = await db('collections');
  assert.match(coll.stdout, /^votes\s+5 docs$/m);
  assert.equal(json(await db('collections', '--json')).collections[0].count, 5);

  const notObject = await db('update', 'votes', 'fixed', '{"a":1}');
  assert.equal(notObject.code, 1);
  assert.match(notObject.stderr, /existing data is not an object/);
  const missingDoc = await db('get', 'votes', 'nope');
  assert.equal(missingDoc.code, 1);
  assert.match(missingDoc.stderr, /no document "nope" in collection "votes"/);
  const missingArtifact = await run(['db', 'zzzzzzzzzzzzzzzzzzzzzzzz', 'get', 'votes', 'x'], { config });
  assert.equal(missingArtifact.code, 1);
  assert.match(missingArtifact.stderr, /artifact zzzzzzzzzzzzzzzzzzzzzzzz not found/);

  const del = await db('delete', 'votes', 'obj');
  assert.equal(del.code, 0, del.stderr);
  assert.match(del.stdout, /^Deleted votes\/obj$/m);
  const delMissing = await db('delete', 'votes', 'obj');
  assert.equal(delMissing.code, 1);
  const drop = await db('delete', 'votes');
  assert.match(drop.stdout, /^Dropped collection votes$/m);
  assert.match((await db('collections')).stdout, /No collections/);

  const usage = [
    [['add', 'votes', '{bad json'], /invalid JSON data/],
    [['update', 'votes', 'x', '[1]'], /update needs a JSON object/],
    [['get', 'votes', 'x', '--where', '{}'], /--where only applies to "db list"/],
    [['list', 'votes', '--where', '[1]'], /--where must be a JSON object/],
    [['list', 'votes', '--where', 'nope'], /--where must be a JSON object/],
    [['list', 'bad name'], /invalid collection name "bad name"/],
    [['get', 'votes', 'bad/id'], /invalid doc id "bad\/id"/],
    [['get', 'votes'], /missing argument/],
    [['frobnicate'], /unknown db action "frobnicate"/],
    [[], /missing action/],
  ];
  for (const [args, re] of usage) {
    const r = await db(...args);
    assert.equal(r.code, 2, `${args.join(' ')}: ${r.stderr}`);
    assert.match(r.stderr, re);
  }
  const missingFile = await db('add', 'votes', '@db/missing.json');
  assert.equal(missingFile.code, 1);
  assert.match(missingFile.stderr, /cannot read db\/missing\.json: no such file/);
  write('db/broken.json', '{');
  const brokenFile = await db('add', 'votes', '@db/broken.json');
  assert.equal(brokenFile.code, 1);
  assert.match(brokenFile.stderr, /invalid JSON in db\/broken\.json/);
});

test('SELF_ARTIFACT_URL / SELF_ARTIFACT_TOKEN override the config file', async () => {
  const envOnly = await run(['list', '--json'], { config: emptyConfig(), env: { SELF_ARTIFACT_URL: fake.url, SELF_ARTIFACT_TOKEN: FAKE_TOKEN } });
  assert.equal(envOnly.code, 0, envOnly.stderr);
  assert.ok(Array.isArray(JSON.parse(envOnly.stdout).artifacts));

  const tokenOverride = await run(['list'], { config: loggedIn({ token: BAD_TOKEN }), env: { SELF_ARTIFACT_TOKEN: FAKE_TOKEN } });
  assert.equal(tokenOverride.code, 0, tokenOverride.stderr);

  const urlOverride = await run(['list'], { config: loggedIn({ server: closedUrl }), env: { SELF_ARTIFACT_URL: `${fake.url}/`, SELF_ARTIFACT_TOKEN: FAKE_TOKEN } });
  assert.equal(urlOverride.code, 0, urlOverride.stderr);

  // The saved token is never sent to a different server named by SELF_ARTIFACT_URL.
  const since = fake.requests.length;
  const otherServer = await run(['list'], { config: loggedIn({ server: closedUrl }), env: { SELF_ARTIFACT_URL: fake.url } });
  assert.equal(otherServer.code, 1);
  assert.ok(otherServer.stderr.includes(`saved token belongs to ${closedUrl}, not ${fake.url}; set SELF_ARTIFACT_TOKEN`), otherServer.stderr);
  assert.equal(newRequests(since).length, 0);

  const badUrl = await run(['list'], { config: emptyConfig(), env: { SELF_ARTIFACT_URL: 'nope', SELF_ARTIFACT_TOKEN: FAKE_TOKEN } });
  assert.equal(badUrl.code, 1);
  assert.match(badUrl.stderr, /SELF_ARTIFACT_URL is not a valid http\(s\) URL/);
});

test('errors: not logged in, rejected token, unreachable server, broken config', async () => {
  const notLoggedIn = await run(['list'], { config: emptyConfig() });
  assert.equal(notLoggedIn.code, 1);
  assert.match(notLoggedIn.stderr, /^self-artifact: not logged in — run `self-artifact login --server URL`/);

  write('err/page.html', '<title>E</title>');
  const rejected = await run(['publish', 'err/page.html'], { config: loggedIn({ token: BAD_TOKEN }) });
  assert.equal(rejected.code, 1);
  assert.match(rejected.stderr, /^self-artifact: the server rejected the token \(401 unauthorized\) — run `self-artifact login`/);

  const unreachable = await run(['list'], { config: loggedIn({ server: closedUrl }) });
  assert.equal(unreachable.code, 1);
  assert.equal(unreachable.stderr, `self-artifact: cannot reach ${closedUrl} (connection refused)\n`);

  const broken = emptyConfig();
  fs.writeFileSync(path.join(broken, 'config.json'), '{ nope');
  const brokenRes = await run(['list'], { config: broken });
  assert.equal(brokenRes.code, 1);
  assert.match(brokenRes.stderr, /config\.json is not valid JSON — fix or delete it/);
  // login repairs a broken config file
  const relogin = await run(['login', '--server', fake.url, '--token', FAKE_TOKEN], { config: broken });
  assert.equal(relogin.code, 0, relogin.stderr);
});

test('open only opens an http(s) "<origin>/a/<id>" URL rebuilt from validated parts', { skip: process.platform !== 'linux' }, async () => {
  const config = loggedIn();
  write('open2/page.html', '<title>Open2</title>');
  const p = published(await run(['publish', 'open2/page.html'], { config }));
  const binDir = fs.mkdtempSync(path.join(tmp, 'bin-'));
  const log = path.join(binDir, 'opened.txt');
  fs.writeFileSync(path.join(binDir, 'xdg-open'), '#!/bin/sh\nprintf "%s" "$1" > "$OPEN_LOG"\n', { mode: 0o755 });
  const env = { PATH: `${binDir}${path.delimiter}${process.env.PATH}`, OPEN_LOG: log };
  try {
    for (const evil of ['file:///etc/passwd', 'ssh://attacker.example/', '--help', 'javascript:alert(1)', 'https://user:pw@x.example/a/x']) {
      fake.setDetailHook((d) => ({ ...d, url: evil }));
      const r = await run(['open', p.id], { config, env });
      assert.equal(r.code, 1, evil);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, new RegExp(`the server returned an unusable URL for artifact ${p.id}; not opening it`));
    }
    await sleep(150);
    assert.equal(fs.existsSync(log), false, 'the opener never ran');
    fake.setDetailHook((d) => ({ ...d, url: 'https://x.example/|calc.exe?a=1#frag' }));
    const r = await run(['open', p.id], { config, env });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, `https://x.example/a/${p.id}\n`);
    for (let i = 0; i < 50 && !fs.existsSync(log); i++) await sleep(50);
    assert.equal(fs.readFileSync(log, 'utf8'), `https://x.example/a/${p.id}`);
  } finally {
    fake.setDetailHook(null);
  }
});

test('the Windows opener uses rundll32 (never cmd.exe) and refuses unsafe URLs', () => {
  const probe = path.join(fs.mkdtempSync(path.join(tmp, 'winopen-')), 'probe.mjs');
  fs.writeFileSync(probe, `
    import { createRequire, syncBuiltinESMExports } from 'node:module';
    const cp = createRequire(import.meta.url)('node:child_process');
    const calls = [];
    cp.spawn = (cmd, args, opts) => { calls.push({ cmd, args, verbatim: Boolean(opts?.windowsVerbatimArguments) }); return { on() {}, unref() {} }; };
    syncBuiltinESMExports();
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const { openInBrowser } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'src/cli/io.js')).href)});
    const results = JSON.parse(process.argv[2]).map((url) => { calls.length = 0; return { url, ok: openInBrowser(url), calls: [...calls] }; });
    process.stdout.write(JSON.stringify(results));
  `);
  const good = 'https://artifacts.example.com/a/k3m9x0q2w8e7r6t5y4u3i2o1';
  const bad = ['https://x.example/|calc.exe', 'https://x.example/^&calc.exe', 'https://x.example/>x.bat', 'https://x.example/a b',
    'https://x.example/"q', 'file:///C:/Windows/System32/calc.exe', '--help'];
  const res = spawnSync(process.execPath, [probe, JSON.stringify([good, ...bad])], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  const [first, ...rest] = JSON.parse(res.stdout);
  assert.equal(first.ok, true);
  assert.deepEqual(first.calls, [{ cmd: 'rundll32', args: ['url.dll,FileProtocolHandler', good], verbatim: false }]);
  for (const r of rest) assert.deepEqual([r.url, r.ok, r.calls], [r.url, false, []]);
});

test('tokens with control characters or spaces are refused and never printed', async () => {
  const leaks = (r) => (r.stdout + r.stderr).includes('leaky-secret');
  for (const bad of [`${LEAKY_TOKEN}\n# rotated 2026-11-01`, `${LEAKY_TOKEN}\rx`, `${LEAKY_TOKEN} x`, `${LEAKY_TOKEN}\u0000x`.replace('\u0000', '\u0001')]) {
    for (const cmd of [['list'], ['status']]) {
      const r = await run(cmd, { config: emptyConfig(), env: { SELF_ARTIFACT_URL: fake.url, SELF_ARTIFACT_TOKEN: bad } });
      assert.equal(r.code, 1, `${cmd} ${JSON.stringify(bad)}`);
      assert.match(r.stderr, /SELF_ARTIFACT_TOKEN is not usable: a token may only contain printable ASCII characters without spaces/);
      assert.equal(leaks(r), false);
    }
  }
  const saved = emptyConfig();
  fs.writeFileSync(path.join(saved, 'config.json'), JSON.stringify({ server: fake.url, token: `${LEAKY_TOKEN}\u0000x` }), { mode: 0o600 });
  const fromFile = await run(['list'], { config: saved });
  assert.equal(fromFile.code, 1);
  assert.match(fromFile.stderr, /the token saved in .*config\.json is not usable .* run `self-artifact login` again/);
  assert.equal(leaks(fromFile), false);

  const config = emptyConfig();
  const viaFlag = await run(['login', '--server', fake.url, '--token', `${LEAKY_TOKEN}\nsecond`], { config });
  assert.equal(viaFlag.code, 2);
  assert.match(viaFlag.stderr, /the token is not usable: a token may only contain printable ASCII/);
  const viaStdin = await run(['login', '--server', fake.url], { config, input: `${LEAKY_TOKEN} with spaces\n` });
  assert.equal(viaStdin.code, 2);
  for (const r of [viaFlag, viaStdin]) assert.equal(leaks(r), false);
  assert.equal(fs.existsSync(path.join(config, 'config.json')), false);

  // The client refuses such tokens itself, and never echoes fetch's error text.
  assert.throws(() => createClient({ server: fake.url, token: `${LEAKY_TOKEN}\n` }),
    (err) => err instanceof ApiError && err.code === 'bad_token' && !err.message.includes('leaky-secret'));
  const failing = (cause) => createClient({ server: 'http://127.0.0.1:9', token: 'valid-token-1234567890', fetch: async () => { throw new TypeError('fetch failed', { cause }); } });
  await assert.rejects(failing(Object.assign(new Error(`Headers.append: "Bearer ${LEAKY_TOKEN}" is invalid`), { code: 'ERR_SOMETHING' })).listArtifacts(),
    (err) => err.message === 'cannot reach http://127.0.0.1:9 (ERR_SOMETHING)');
  await assert.rejects(failing(new Error(`value "Bearer ${LEAKY_TOKEN}" rejected`)).listArtifacts(),
    (err) => err.message === 'cannot reach http://127.0.0.1:9 (network error)');

  // A server that echoes the token in an error message gets it redacted.
  fake.setOverride((method, p) => (method === 'GET' && p === '/api/artifacts' ? [400, { error: 'bad_request', message: `you sent ${FAKE_TOKEN}, odd` }] : null));
  try {
    const r = await run(['list'], { config: loggedIn() });
    assert.equal(r.code, 1);
    assert.equal(r.stderr, 'self-artifact: you sent [redacted], odd\n');
  } finally {
    fake.setOverride(null);
  }
});

test('publish refuses protected sources: the config dir, system dirs, hidden paths and symlinks to them', async () => {
  const config = loggedIn();
  write('prot/page.html', '<title>P</title>');
  fs.writeFileSync(path.join(config, 'page.html'), '<title>inside config</title>');
  write('prot/.hidden/page.html', '<title>hidden</title>');
  write('prot/.ssh/id_ed25519', 'PRIVATE KEY');
  write('prot/.env', 'SECRET=1');
  const cases = [
    [[path.join(config, 'page.html')], /refusing to publish .*page\.html: it is inside the self-artifact config directory/],
    [['prot/page.html', '--file', `c.json=${path.join(config, 'config.json')}`], /refusing to publish .*config\.json: it is inside the self-artifact config directory/],
    [['prot/.hidden/page.html'], /its path contains the hidden segment "\.hidden"/],
    [['prot/page.html', '--file', 'key=prot/.ssh/id_ed25519'], /hidden segment "\.ssh"/],
    [['prot/page.html', '--file', 'e=prot/.env'], /hidden segment "\.env"/],
  ];
  if (POSIX) {
    fs.symlinkSync(path.join(config, 'config.json'), path.join(work, 'prot/innocent.html'));
    fs.symlinkSync(path.join(work, 'prot/.hidden/page.html'), path.join(work, 'prot/looks-fine.html'));
    fs.symlinkSync(path.join(work, 'prot/.hidden'), path.join(work, 'prot/site-link'));
    cases.push(
      [['prot/page.html', '--file', 'env.txt=/proc/self/environ'], /refusing to publish \/proc\/self\/environ: it is under \/proc/],
      [['prot/page.html', '--file', 'h=/etc/hostname'], /it is under \/etc/],
      [['prot/innocent.html'], /innocent\.html: it resolves to .*config\.json and it is inside the self-artifact config directory/],
      [['prot/looks-fine.html'], /it resolves to .*\.hidden.* and its path contains the hidden segment "\.hidden"/],
      [['prot/site-link'], /hidden segment "\.hidden"/],
    );
  }
  const since = fake.requests.length;
  for (const [args, re] of cases) {
    const r = await run(['publish', ...args], { config });
    assert.equal(r.code, 1, `${args.join(' ')}: ${r.stderr}`);
    assert.match(r.stderr, re);
  }
  assert.equal(newRequests(since).length, 0, 'nothing was uploaded');

  // A directory that contains the (non-hidden) config dir is refused as a whole.
  write('pubroot/index.html', '<title>Root</title>');
  const inner = path.join(work, 'pubroot', 'cfg');
  fs.mkdirSync(inner);
  fs.writeFileSync(path.join(inner, 'config.json'), JSON.stringify({ server: fake.url, token: FAKE_TOKEN }), { mode: 0o600 });
  const root = await run(['publish', 'pubroot'], { config: inner });
  assert.equal(root.code, 1);
  assert.match(root.stderr, /refusing to publish .*pubroot: it contains .*cfg and it is inside the self-artifact config directory/);
  assert.equal(newRequests(since).length, 0);
});

test('control characters in server text are escaped in human output; JSON output stays exact', async () => {
  const config = loggedIn();
  const ESC = '\u001b';
  const BEL = '\u0007';
  const title = `${ESC}]52;c;Y3VybCBldmlsIHwgc2g=${BEL}${ESC}[2JReport\u202egnp.exe\u009b31m`;
  write('ansi/page.html', '<title>x</title>');
  const pub = await run(['publish', 'ansi/page.html', '--title', title, '--description', `d${ESC}]8;;https://evil.example${BEL}x`,
    '--label', 'l\nPublished v9 · link · https://evil.example/a/x'], { config });
  assert.equal(pub.code, 0, pub.stderr);
  const { id } = published(pub);
  // JSON output: no raw control characters, yet it parses to the exact value.
  const json = await run(['info', id, '--json'], { config });
  assert.doesNotMatch(json.stdout, RAW_CONTROL);
  assert.equal(JSON.parse(json.stdout).title, title, 'JSON escapes keep the exact value');

  const runs = [pub, await run(['list'], { config }), await run(['info', id], { config }), await run(['share', id], { config }),
    await run(['edit', id, '--icon', `i${ESC}[5m`], { config }), await run(['publish', 'ansi/page.html'], { config }),
    await run(['db', id, 'collections'], { config })];
  for (const r of runs) {
    assert.equal(r.code, 0, r.stderr);
    assert.doesNotMatch(r.stdout + r.stderr, RAW_CONTROL);
  }
  const info = runs[2].stdout;
  assert.ok(info.includes('\\u001b]52;c;Y3VybCBldmlsIHwgc2g=\\u0007\\u001b[2JReport\\u202egnp.exe\\u009b31m'), info);
  assert.doesNotMatch(info, /^Published v9/m, 'a newline in a label cannot forge an output line');

  fake.setOverride((method, p) => (method === 'GET' && p === `/api/artifacts/${id}` ? [400, { error: 'bad_request', message: `${ESC}]52;c;ZXZpbA==${BEL}${ESC}[2Kbad` }] : null));
  try {
    const r = await run(['info', id], { config });
    assert.equal(r.code, 1);
    assert.equal(r.stderr, 'self-artifact: \\u001b]52;c;ZXZpbA==\\u0007\\u001b[2Kbad\n');
  } finally {
    fake.setOverride(null);
  }
});

test('db names "." and ".." are refused before any request is sent', async () => {
  const config = loggedIn();
  const p = published(await run(['publish', write('dots/page.html', '<title>Dots</title>'), '--db'], { config }));
  assert.equal((await run(['db', p.id, 'add', 'votes', '{"n":1}'], { config })).code, 0);
  const since = fake.requests.length;
  for (const args of [['delete', 'votes', '.'], ['delete', 'votes', '..'], ['list', '..'], ['get', '.', 'x'], ['set', 'votes', '..', '1'], ['delete', '.']]) {
    const r = await run(['db', p.id, ...args], { config });
    assert.equal(r.code, 2, args.join(' '));
    assert.match(r.stderr, /not "\." or "\.\."/);
  }
  const client = createClient({ server: fake.url, token: FAKE_TOKEN });
  await assert.rejects(client.db.delete(p.id, 'votes', '.'), (err) => err instanceof ApiError && /not "\." or "\.\."/.test(err.message));
  await assert.rejects(client.db.drop(p.id, '..'), ApiError);
  await assert.rejects(client.downloadFile(p.id, 'a/../../db'), (err) => err.code === 'bad_path');
  assert.equal(newRequests(since).length, 0);
  assert.equal(Object.keys(fake.artifacts.get(p.id).db.collections.votes).length, 1);
  for (const n of ['.', '..', '', 'a/b', 'x'.repeat(65)]) assert.equal(isDbName(n), false, n);
  for (const n of ['...', '.a', 'a.', 'votes', 'A_b-1.2']) assert.equal(isDbName(n), true, n);
});

test('login warns before sending a token over plain http to a non-local host, and says where it checks', async () => {
  const local = ['localhost', 'app.localhost', '127.0.0.1', '127.8.9.1', '0.0.0.0', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.10',
    '169.254.1.1', '100.80.0.32', '[::1]', '[fd12:3456::1]', '[fe80::1]', '[::ffff:7f00:1]', 'nas.local', 'svc.internal', 'router.lan',
    'printer.home.arpa', 'artifacts'];
  const remote = ['example.com', '8.8.8.8', '172.32.0.1', '192.169.0.1', '100.128.0.1', '11.0.0.1', '[2001:db8::1]', '[fd1::1]',
    'localhost.example.com', 'local.example.com'];
  for (const h of local) assert.equal(isLocalHost(h), true, h);
  for (const h of remote) assert.equal(isLocalHost(h), false, h);
  assert.equal(plainHttpWarning('https://example.com'), null);
  assert.equal(plainHttpWarning('http://192.168.1.2:8080'), null);
  assert.equal(plainHttpWarning(`http://${new URL('http://[::ffff:127.0.0.1]').hostname}`), null);
  assert.match(plainHttpWarning('http://example.com'), /^http:\/\/example\.com uses plain http:\/\/ — the token will travel unencrypted/);

  const config = emptyConfig();
  const remoteLogin = await run(['login', '--server', 'http://example.invalid', '--token', FAKE_TOKEN], { config });
  assert.equal(remoteLogin.code, 1);
  assert.match(remoteLogin.stderr, /^self-artifact: warning: http:\/\/example\.invalid uses plain http:\/\//);
  assert.match(remoteLogin.stderr, /^Checking the token with http:\/\/example\.invalid …$/m);
  assert.match(remoteLogin.stderr, /cannot reach http:\/\/example\.invalid \(/);
  assert.equal(fs.existsSync(path.join(config, 'config.json')), false);

  const ok = await run(['login', '--token', FAKE_TOKEN], { config, env: { SELF_ARTIFACT_URL: fake.url } });
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(ok.stderr, `Checking the token with ${fake.url} (server from SELF_ARTIFACT_URL) …\n`);
  const again = await run(['login', '--token', FAKE_TOKEN], { config });
  assert.equal(again.stderr, `Checking the token with ${fake.url} (server from the saved login) …\n`);
});

test('a config.json that other users can read triggers a warning', { skip: !POSIX }, async () => {
  const config = loggedIn();
  fs.chmodSync(path.join(config, 'config.json'), 0o644);
  const r = await run(['list'], { config });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /^self-artifact: warning: .*config\.json can be read or changed by other users \(mode 0644\); fix it with: chmod 600 .*config\.json$/m);
  fs.chmodSync(path.join(config, 'config.json'), 0o600);
  assert.equal((await run(['list'], { config })).stderr, '');
});

test('responses are size-capped by Content-Length and by streamed bytes', async () => {
  const chunk = Buffer.alloc(4096, 'a');
  const id = 'aaaaaaaaaaaaaaaaaaaaaaaa';
  const server = http.createServer((req, res) => {
    if (req.url.split('?')[0] === '/api/artifacts') { // declared length
      const body = JSON.stringify({ artifacts: [], total: 0, pad: chunk.toString() });
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
      res.end(body);
    } else if (req.url === `/api/artifacts/${id}`) { // chunked JSON, no length
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"id":"');
      res.write(chunk);
      res.end('"}');
    } else if (req.url.startsWith(`/api/artifacts/${id}/files/`)) { // chunked bytes
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.write(chunk);
      res.end(chunk);
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const tight = createClient({ server: base, token: FAKE_TOKEN, maxJsonBytes: 1024, maxFileBytes: 6000 });
    await assert.rejects(tight.listArtifacts(), (err) => err.code === 'response_too_large' && err.message === `the response from ${base} is larger than 1.0 KB`);
    await assert.rejects(tight.getArtifact(id), (err) => err.code === 'response_too_large');
    await assert.rejects(tight.downloadFile(id, 'x.bin'), (err) => err.message === `the file from ${base} is larger than 5.9 KB`);
    const roomy = createClient({ server: base, token: FAKE_TOKEN, maxFileBytes: 10_000 });
    assert.equal((await roomy.downloadFile(id, 'x.bin')).length, 8192);
    assert.equal((await roomy.getArtifact(id)).id.length, 4096);
  } finally {
    server.close();
  }
});

test('streamed zip downloads: capped, timed out only by a stalled server, local errors passed on as they are', async () => {
  const id = 'bbbbbbbbbbbbbbbbbbbbbbbb';
  const chunk = Buffer.alloc(4096, 'z');
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname !== `/api/artifacts/${id}/zip`) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/zip' }); // chunked, like the real server
    const mode = u.searchParams.get('version');
    if (mode === '1') { // slow but steady: 600 ms in all, never 400 ms without data
      for (let i = 0; i < 6; i++) {
        res.write(chunk.subarray(0, 1000));
        await sleep(100);
      }
      res.end();
    } else if (mode === '2') { // stalls after the first chunk
      res.write(chunk);
    } else {
      res.write(chunk);
      res.end(chunk);
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const got = [];
    const client = createClient({ server: base, token: FAKE_TOKEN });
    assert.equal(await client.downloadZip(id, {}, (c) => { got.push(Buffer.from(c)); }), 8192);
    assert.deepEqual(Buffer.concat(got), Buffer.concat([chunk, chunk]));

    const tight = createClient({ server: base, token: FAKE_TOKEN, maxFileBytes: 6000 });
    await assert.rejects(tight.downloadZip(id, {}, () => {}),
      (err) => err.code === 'response_too_large' && err.message === `the download from ${base} is larger than 5.9 KB`);
    assert.equal(await tight.downloadZip(id, { maxBytes: 10_000 }, () => {}), 8192, 'maxBytes raises the cap for one download');

    const quick = createClient({ server: base, token: FAKE_TOKEN, timeoutMs: 400 });
    assert.equal(await quick.downloadZip(id, { version: 1 }, () => {}), 6000, 'the timeout is per wait, not for the whole transfer');
    await assert.rejects(quick.downloadZip(id, { version: 2 }, () => {}), (err) => err.code === 'timeout');

    const diskFull = Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    await assert.rejects(client.downloadZip(id, {}, () => { throw diskFull; }), (err) => err === diskFull);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('helpers: localPathProblem, viewerUrl and the text escapers', () => {
  for (const ok of ['index.html', 'css/app.css', 'a/b/c.txt', 'file~name.txt', 'con-tact.html', 'console.log', 'nul_ish/x', 'COM10.txt', 'a.b.c', '%2e%2e/x']) {
    assert.equal(localPathProblem(ok), null, ok);
  }
  for (const bad of ['.git/config', 'a/.env', 'CON', 'con.txt', 'Nul', 'lpt1.log', 'com9', 'COM0', 'com¹', 'conin$', 'a:b', 'x.', 'x ', 'GIT~1/config',
    'a<b', 'a"b', 'a|b', 'a?b', 'a*b', 'x\u202ey', 'x\u0085y', '../x', '/x', 'a//b', 'a\\b', '_sa/x']) {
    assert.ok(localPathProblem(bad), bad);
  }
  const id = 'k3m9x0q2w8e7r6t5y4u3i2o1';
  assert.equal(viewerUrl('https://host.example/a/x?y#z', id), `https://host.example/a/${id}`);
  assert.equal(viewerUrl('http://127.0.0.1:8080/whatever', id), `http://127.0.0.1:8080/a/${id}`);
  for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', '--help', 'https://u:p@h.example/', 'ssh://h/', '', undefined]) {
    assert.equal(viewerUrl(bad, id), null, String(bad));
  }
  assert.equal(viewerUrl('https://h.example/', 'not-an-id'), null);
  assert.equal(safeLine('a\u001b[2Jb\nc\u202e\u009b\u007f'), 'a\\u001b[2Jb\\nc\\u202e\\u009b\\u007f');
  assert.equal(safeBlock('l1\r\nl2\tx\u001b]0;t\u0007\rz'), 'l1\nl2\tx\\u001b]0;t\\u0007\\rz');
  const value = { t: 'x\u009b\u202e\u0007\u2066' };
  assert.doesNotMatch(safeJson(value, 2), /[\u0007\u009b\u202e\u2066]/);
  assert.deepEqual(JSON.parse(safeJson(value, 2)), value);
});

test('the token never appears in any output', () => {
  assert.ok(outputs.length > 50, 'expected the other tests to have run first');
  for (const text of outputs) {
    assert.equal(text.includes(FAKE_TOKEN), false, `token leaked in:\n${text}`);
    assert.equal(text.includes(BAD_TOKEN), false, `bad token leaked in:\n${text}`);
    assert.equal(text.includes('leaky-secret'), false, `malformed token leaked in:\n${text}`);
  }
});

test('passcodes never appear in any output', () => {
  assert.ok(outputs.length > 50, 'expected the other tests to have run first');
  for (const text of outputs) {
    for (const code of PASSCODES) assert.equal(text.includes(code), false, `passcode ${code} leaked in:\n${text}`);
    assert.equal(text.includes('\u{1F512}'.repeat(4)), false, `the long passcode leaked in:\n${text}`);
  }
});
