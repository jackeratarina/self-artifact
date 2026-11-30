// Test harness for the HTTP server: temp DATA_DIR, port 0, silent logs, small fetch helpers.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { loadConfig, startServer } from '../../src/server/index.js';

export const TOKEN = 'test-admin-token-0123456789abcdef';

export function tempDir(prefix = 'sa-server-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * Start a server. `env` = extra environment variables for loadConfig, `overrides` = config
 * fields spread on top (e.g. { log: fn, assetsDir }).
 */
export async function startTestServer(env = {}, overrides = {}) {
  const dataDir = env.DATA_DIR || tempDir();
  const config = loadConfig({ ADMIN_TOKEN: TOKEN, PORT: '0', ...env, DATA_DIR: dataDir });
  const srv = await startServer({ ...config, log: false, ...overrides });
  const base = srv.url;
  const auth = { authorization: `Bearer ${TOKEN}` };

  async function request(method, p, { body, json, headers = {}, bearer = true, redirect = 'manual' } = {}) {
    const h = { ...(bearer ? auth : {}), ...headers };
    let payload = body;
    if (json !== undefined) {
      payload = JSON.stringify(json);
      h['content-type'] ??= 'application/json';
    }
    const res = await fetch(base + p, { method, headers: h, body: payload, redirect });
    const text = await res.text();
    let data = null;
    if ((res.headers.get('content-type') || '').startsWith('application/json') && text) data = JSON.parse(text);
    return { status: res.status, headers: res.headers, text, body: data, res };
  }

  return {
    ...srv,
    dataDir,
    base,
    token: TOKEN,
    auth,
    request,
    get: (p, opts) => request('GET', p, opts),
    /** POST /api/artifacts with a JSON PublishBody; asserts nothing. */
    publish: (body, opts) => request('POST', '/api/artifacts', { json: body, ...opts }),
    update: (id, body, opts) => request('PUT', `/api/artifacts/${id}`, { json: body, ...opts }),
    patch: (id, body, opts) => request('PATCH', `/api/artifacts/${id}`, { json: body, ...opts }),
    raw: (opts) => rawRequest(base, opts),
    async stop({ keepData = false } = {}) {
      await srv.close();
      if (!keepData) fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/** A PublishBody file entry (utf8 strings are base64-encoded unless encoding is given). */
export function file(p, content, extra = {}) {
  if (extra.encoding === 'utf8') return { path: p, content, ...extra };
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  return { path: p, content: buf.toString('base64'), ...extra };
}

export function viewerData(html) {
  const m = /<script type="application\/json" id="sa-data">([\s\S]*?)<\/script>/.exec(html);
  if (!m) throw new Error('no sa-data block in page');
  return JSON.parse(m[1]);
}

/** HTTP request with an exact, unnormalized request target (fetch would resolve ../ etc.). */
export function rawRequest(base, { method = 'GET', path: target, headers = {}, body } = {}) {
  const u = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: u.hostname, port: u.port, method, path: target, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

export function contentKey(token = TOKEN) {
  return crypto.createHmac('sha256', token).update('self-artifact:content').digest();
}

/** Session key as derived by the server (SESSION_SECRET || ADMIN_TOKEN, fingerprint of token + password). */
export function sessionKey(token = TOKEN, { password = '', secret = '' } = {}) {
  const fingerprint = crypto.createHash('sha256').update(`${token}\0${password}`).digest('hex');
  return crypto.createHmac('sha256', secret || token).update(`self-artifact:session:${fingerprint}`).digest();
}

/** Build a capability segment with a valid signature for arbitrary inputs (`stamp`: passcode salt). */
export function forgeCap({ id, version, exp, k, epoch, stamp = '', token = TOKEN }) {
  const sig = crypto.createHmac('sha256', contentKey(token)).update(`${id}/${version}/${exp}/${k}/${epoch}${stamp ? `/${stamp}` : ''}`)
    .digest('base64url').slice(0, 32);
  return `${exp}.${k}.${sig}`;
}

/** Unlock-cookie key as derived by the server. */
export function unlockKey(token = TOKEN, secret = '') {
  return crypto.createHmac('sha256', secret || token).update('self-artifact:unlock').digest();
}

export function sessionCookieValue({ exp, token = TOKEN, password = '', secret = '' }) {
  const payload = `v1.${exp}`;
  return `${payload}.${crypto.createHmac('sha256', sessionKey(token, { password, secret })).update(payload).digest('base64url')}`;
}

/** Split "/c/<id>/<n>/<cap>/<path>" into parts. */
export function parseContentSrc(src) {
  const m = /^(?:https?:\/\/[^/]+)?\/c\/([a-z0-9]{24})\/(\d+)\/([^/]+)\/(.*)$/.exec(src);
  if (!m) throw new Error(`not a content URL: ${src}`);
  return { id: m[1], version: Number(m[2]), cap: m[3], path: m[4], prefix: `/c/${m[1]}/${m[2]}/${m[3]}/` };
}

export const PAGE_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
  "font-src 'self'; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; " +
  "form-action 'self'; object-src 'none'";

export const CONTENT_CSP =
  'sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads';
