// In-memory fake of the self-artifact JSON API (docs/SPEC.md "JSON API" + database endpoints),
// good enough to test the CLI / MCP client behaviour. Not a reference implementation.

import http from 'node:http';
import crypto from 'node:crypto';
import { Writable } from 'node:stream';
import { planZip, writeZip, slugify } from '../../src/server/zip.js';

export const FAKE_TOKEN = 'fake-admin-token-Q7xK2mP9vL4nR8tW';

/** A zip download; sent chunked without Content-Length, the way the real server streams it. */
class ZipBody {
  constructor(bytes) {
    this.bytes = bytes;
  }
}

async function zipVersion(a, v) {
  const chunks = [];
  const out = new Writable({ write(chunk, _encoding, callback) { chunks.push(chunk); callback(); } });
  const files = v.files.map((f) => ({ path: f.path, size: f.size, type: f.type, read: async () => a.blobs.get(f.sha256) }));
  await writeZip(out, planZip(files, { folder: `${slugify(a.title)}-v${v.version}`, date: new Date(v.createdAt) }));
  return Buffer.concat(chunks);
}

const EXT_TYPES = {
  html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript',
  json: 'application/json', map: 'application/json', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv',
  xml: 'application/xml', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', webp: 'image/webp', ico: 'image/x-icon', woff2: 'font/woff2', pdf: 'application/pdf',
  wasm: 'application/wasm', zip: 'application/zip',
};

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;

function randomId(length) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  return Array.from(crypto.randomBytes(length), (b) => alphabet[b % 36]).join('');
}

function badPath(p) {
  return typeof p !== 'string' || p.length < 1 || p.length > 512 || p.startsWith('/') || p.includes('\\') ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f]/.test(p) || p.split('/').some((s) => s === '' || s === '.' || s === '..') ||
    p === '_sa' || p.startsWith('_sa/');
}

function contentType(path, given) {
  if (typeof given === 'string' && /^[\w.+-]+\/[\w.+-]+(\s*;.*)?$/.test(given)) return given;
  const dot = path.lastIndexOf('.');
  let type = (dot !== -1 && EXT_TYPES[path.slice(dot + 1).toLowerCase()]) || 'application/octet-stream';
  if (/^text\/|json|javascript|svg|xml/.test(type)) type += '; charset=utf-8';
  return type;
}

function extractTitle(buf) {
  const m = buf.subarray(0, 64 * 1024).toString('utf8').match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!m) return undefined;
  const t = m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
  return t || undefined;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * Start the fake on 127.0.0.1 (random port).
 * @param {{ token?: string, publicUrl?: string }} [options]
 * @returns {Promise<{ url: string, publicUrl: string, token: string, artifacts: Map, requests: object[],
 *   injectFile: Function, close: () => Promise<void> }>}
 */
export async function startFakeServer({ token = FAKE_TOKEN, publicUrl } = {}) {
  const artifacts = new Map();
  const requests = [];
  const zips = []; // every zip archive served, in order
  let clock = Date.parse('2026-11-19T03:00:00.000Z');
  const tick = () => new Date((clock += 1000)).toISOString();
  let base;

  const latestOf = (a) => a.versions.find((v) => v.version === a.latest);
  const urlOf = (a) => `${publicUrl || base}/a/${a.id}`;
  const summary = (a) => ({
    id: a.id, title: a.title, description: a.description, icon: a.icon, visibility: a.visibility,
    capabilities: { ...a.capabilities }, createdAt: a.createdAt, updatedAt: a.updatedAt, latest: a.latest,
    versionCount: a.versions.length, size: latestOf(a)?.size ?? 0, url: urlOf(a), hasPasscode: Boolean(a.passcode),
  });
  const detail = (a) => {
    const d = {
      ...summary(a),
      versions: a.versions.map((v) => ({
        version: v.version, createdAt: v.createdAt, label: v.label, entry: v.entry, size: v.size,
        files: v.files.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256, type: f.type })),
      })),
    };
    return control.detail ? control.detail(d) : d;
  };

  function setVisibility(a, v) {
    if (v !== 'private' && v !== 'link') throw new HttpError(400, 'bad_request', 'visibility must be "private" or "link"');
    if (a.visibility === 'link' && v === 'private') a.epoch += 1;
    a.visibility = v;
  }

  // Like the server: NFC + trim, then 6-128 code points without control characters; null or ""
  // removes it (→ null). The value is kept on the artifact (for tests) but never returned.
  function checkPasscode(value) {
    if (value === null || value === '') return null;
    if (typeof value !== 'string') throw new HttpError(400, 'bad_request', 'passcode must be a string');
    const code = value.normalize('NFC').trim();
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f-\u009f]/.test(code)) throw new HttpError(400, 'bad_request', 'passcode must not contain control characters');
    const n = [...code].length;
    if (n < 6 || n > 128) throw new HttpError(400, 'bad_request', 'passcode must be 6 to 128 characters');
    return code;
  }

  function publish(existing, body) {
    if (!isObject(body)) throw new HttpError(400, 'bad_request', 'expected a JSON object');
    const files = body.files ?? [];
    if (!Array.isArray(files)) throw new HttpError(400, 'bad_request', 'files must be an array');
    const uploaded = [];
    const seen = new Set();
    for (const f of files) {
      if (!isObject(f) || badPath(f.path)) throw new HttpError(400, 'bad_request', `invalid file path ${JSON.stringify(f?.path)}`);
      if (seen.has(f.path)) throw new HttpError(400, 'bad_request', `duplicate path ${f.path}`);
      seen.add(f.path);
      const encoding = f.encoding ?? 'base64';
      if (encoding !== 'base64' && encoding !== 'utf8') throw new HttpError(400, 'bad_request', 'bad encoding');
      if (typeof f.content !== 'string') throw new HttpError(400, 'bad_request', 'content must be a string');
      const buf = Buffer.from(f.content, encoding === 'utf8' ? 'utf8' : 'base64');
      uploaded.push({ path: f.path, buf, type: contentType(f.path, f.contentType) });
    }
    if (!existing && !uploaded.length) throw new HttpError(400, 'bad_request', 'at least one file is required');
    const mode = existing ? (body.mode ?? 'merge') : 'replace';
    if (mode !== 'merge' && mode !== 'replace') throw new HttpError(400, 'bad_request', 'mode must be merge or replace');
    if (existing && body.baseVersion !== undefined && body.baseVersion !== existing.latest) {
      throw new HttpError(409, 'conflict', `latest version is ${existing.latest}, not ${body.baseVersion}`);
    }
    const set = new Map();
    if (existing && mode === 'merge') {
      for (const f of latestOf(existing).files) set.set(f.path, f);
      for (const r of body.remove ?? []) set.delete(r);
    }
    const blobs = existing ? existing.blobs : new Map();
    for (const u of uploaded) {
      const hash = sha256(u.buf);
      blobs.set(hash, u.buf);
      set.set(u.path, { path: u.path, sha256: hash, size: u.buf.length, type: u.type });
    }
    const entry = str(body.entry) ?? 'index.html';
    if (!set.has(entry)) throw new HttpError(400, 'bad_request', `entry ${entry} is not in the file set`);
    const entryUpload = uploaded.find((u) => u.path === entry);
    const title = str(body.title) ?? (entryUpload && extractTitle(entryUpload.buf)) ?? existing?.title ??
      str(body.fallbackTitle) ?? 'Untitled';

    const now = tick();
    const a = existing ?? {
      id: randomId(24), createdAt: now, epoch: 1, versions: [], blobs, description: '', icon: '',
      visibility: 'private', capabilities: { db: false }, db: { rev: 0, collections: {} }, passcode: null,
      cover: { scene: '', off: false, picture: null, pending: [], error: null, drawn: 0 },
    };
    const version = (existing?.latest ?? 0) + 1;
    const fileList = [...set.values()].sort((x, y) => (x.path < y.path ? -1 : 1));
    a.versions.push({
      version, createdAt: now, label: str(body.label) ?? '', entry,
      size: fileList.reduce((s, f) => s + f.size, 0), files: fileList,
    });
    a.latest = version;
    a.title = title;
    a.updatedAt = now;
    if (body.description !== undefined) a.description = str(body.description) ?? '';
    if (body.icon !== undefined) a.icon = str(body.icon) ?? '';
    if (body.visibility !== undefined) setVisibility(a, body.visibility);
    if (isObject(body.capabilities) && typeof body.capabilities.db === 'boolean') a.capabilities.db = body.capabilities.db;
    artifacts.set(a.id, a);
    return { artifact: detail(a), version, url: urlOf(a), created: !existing };
  }

  function patch(a, body) {
    if (!isObject(body)) throw new HttpError(400, 'bad_request', 'expected a JSON object');
    const passcode = body.passcode === undefined ? undefined : checkPasscode(body.passcode);
    if (body.title !== undefined) a.title = str(body.title) ?? 'Untitled';
    if (body.description !== undefined) a.description = str(body.description) ?? '';
    if (body.icon !== undefined) a.icon = str(body.icon) ?? '';
    if (body.visibility !== undefined) setVisibility(a, body.visibility);
    if (body.capabilities !== undefined) {
      if (!isObject(body.capabilities)) throw new HttpError(400, 'bad_request', 'capabilities must be an object');
      if (typeof body.capabilities.db === 'boolean') a.capabilities.db = body.capabilities.db;
    }
    if (passcode !== undefined) a.passcode = passcode;
    if (body.revokeLinks) a.epoch += 1;
    a.updatedAt = tick();
    return detail(a);
  }

  // Cover pictures (GET/POST /api/artifacts/<id>/cover), off until setCovers({ enabled: true }).
  // A requested picture is "drawn" over the answers that follow: each shows the next of `steps`
  // (the POST's answer the first one), after the last one the picture is ready, or failed with
  // the error `fail`.
  const COVER_DEFAULTS = { enabled: false, steps: ['queued', 'drawing'], fail: null };
  const covers = { ...COVER_DEFAULTS };

  function coverStatus(a) {
    const c = a.cover;
    let state = 'missing';
    if (!covers.enabled) state = 'disabled';
    else if (c.off) state = 'off';
    else if (c.pending.length) state = c.pending[0];
    else if (c.error) state = 'failed';
    else if (c.picture) state = 'ready';
    const status = { enabled: covers.enabled, state, scene: c.scene, off: c.off, picture: c.picture && !c.off ? { ...c.picture } : null };
    if (state === 'failed') status.error = c.error;
    status.preview = `/a/${a.id}/og.png?v=${sha256(`${a.id}|${a.title}|${c.drawn}|${c.off}`).slice(0, 16)}`;
    return status;
  }

  function finishPicture(a) {
    const c = a.cover;
    if (covers.fail) {
      c.error = covers.fail;
      return;
    }
    c.drawn += 1;
    c.picture = {
      scene: c.scene || `a sunny illustration of ${a.title}`, source: c.scene ? 'owner' : 'model',
      width: 512, height: 512, createdAt: tick(), current: true,
    };
  }

  /** After an answer: on to the next step, or the finished picture. */
  function drawStep(a) {
    const c = a.cover;
    if (!c.pending.length) return;
    c.pending.shift();
    if (!c.pending.length) finishPicture(a);
  }

  function coverRoute(a, method, body) {
    if (method === 'GET') {
      const status = coverStatus(a);
      drawStep(a);
      return [200, status];
    }
    if (method !== 'POST') throw new HttpError(405, 'bad_request', 'method not allowed');
    const b = body ?? {};
    if (!isObject(b)) throw new HttpError(400, 'bad_request', 'request body must be a JSON object');
    const unknown = Object.keys(b).find((k) => k !== 'scene' && k !== 'off');
    if (unknown) throw new HttpError(400, 'bad_request', `unknown field in body: ${unknown}`);
    let scene;
    if ('scene' in b) {
      if (b.scene !== null && typeof b.scene !== 'string') throw new HttpError(400, 'bad_request', 'scene must be a string (or null for an automatic one)');
      scene = String(b.scene ?? '').replace(/\s+/g, ' ').trim();
      if (scene.length > 300) throw new HttpError(400, 'bad_request', 'scene is too long (max 300 characters)');
    }
    if ('off' in b && typeof b.off !== 'boolean') throw new HttpError(400, 'bad_request', 'off must be true or false');
    if (!covers.enabled) throw new HttpError(409, 'covers_off', 'cover pictures are not set up on this server (see COVER_IMAGE_URL)');
    const c = a.cover;
    if (scene !== undefined) c.scene = scene;
    c.off = b.off === true;
    c.error = null;
    c.pending = c.off ? [] : [...covers.steps];
    if (c.off) c.picture = null;
    else if (!c.pending.length) finishPicture(a);
    const status = coverStatus(a);
    drawStep(a);
    return [202, status];
  }

  function dbRoute(a, method, segments, query, body) {
    const db = a.db;
    const doc = (id, d) => ({ id, data: d.data, createdAt: d.createdAt, updatedAt: d.updatedAt, updatedBy: d.updatedBy });
    const [col, docId, extra] = segments;
    if (extra !== undefined) throw new HttpError(404, 'not_found', 'not found');
    if (col === undefined) {
      if (method !== 'GET') throw new HttpError(405, 'bad_request', 'method not allowed');
      return [200, {
        collections: Object.entries(db.collections).map(([name, docs]) => ({ name, count: Object.keys(docs).length })),
        rev: db.rev,
      }];
    }
    if (!NAME_RE.test(col)) throw new HttpError(400, 'bad_request', 'invalid collection name');
    if (docId !== undefined && !NAME_RE.test(docId)) throw new HttpError(400, 'bad_request', 'invalid doc id');
    const docs = db.collections[col];
    const sorted = () => Object.entries(docs || {}).sort(([ia, x], [ib, y]) =>
      (x.createdAt < y.createdAt ? -1 : x.createdAt > y.createdAt ? 1 : ia < ib ? -1 : 1));
    const write = (id, data) => {
      if (!(body && 'data' in body)) throw new HttpError(400, 'bad_request', 'body must be { data }');
      const now = tick();
      db.collections[col] ||= {};
      const prev = db.collections[col][id];
      db.collections[col][id] = { data, createdAt: prev?.createdAt ?? now, updatedAt: now, updatedBy: 'owner' };
      db.rev += 1;
      return doc(id, db.collections[col][id]);
    };
    if (docId === undefined) {
      if (method === 'GET') {
        let where;
        if (query.where !== undefined) {
          try { where = JSON.parse(query.where); } catch { throw new HttpError(400, 'bad_request', 'where must be JSON'); }
          if (!isObject(where)) throw new HttpError(400, 'bad_request', 'where must be an object');
        }
        const all = sorted().filter(([, d]) => !where || (isObject(d.data) &&
          Object.entries(where).every(([k, v]) => JSON.stringify(d.data[k]) === JSON.stringify(v))));
        const limit = Math.min(Number(query.limit ?? 100), 1000);
        const offset = Number(query.offset ?? 0);
        return [200, { docs: all.slice(offset, offset + limit).map(([id, d]) => doc(id, d)), total: all.length, rev: db.rev }];
      }
      if (method === 'POST') return [201, write(randomId(16), body?.data)];
      if (method === 'DELETE') {
        delete db.collections[col];
        db.rev += 1;
        return [204, null];
      }
      throw new HttpError(405, 'bad_request', 'method not allowed');
    }
    const existing = docs?.[docId];
    if (method === 'GET') {
      if (!existing) throw new HttpError(404, 'not_found', undefined);
      return [200, doc(docId, existing)];
    }
    if (method === 'PUT') return [200, write(docId, body?.data)];
    if (method === 'PATCH') {
      if (!isObject(body?.data)) throw new HttpError(400, 'bad_request', 'data must be an object');
      if (existing && !isObject(existing.data)) throw new HttpError(400, 'bad_request', 'existing data is not an object');
      return [200, write(docId, { ...(existing?.data || {}), ...body.data })];
    }
    if (method === 'DELETE') {
      if (!existing) throw new HttpError(404, 'not_found', undefined);
      delete docs[docId];
      db.rev += 1;
      return [204, null];
    }
    throw new HttpError(405, 'bad_request', 'method not allowed');
  }

  async function route(req, u, raw) {
    const method = req.method;
    const pathname = u.pathname;
    const query = Object.fromEntries(u.searchParams);
    if (pathname === '/healthz') return [200, 'ok'];
    const owner = req.headers.authorization === `Bearer ${token}`;
    if (pathname === '/api/me') return [200, { owner, publicUrl: publicUrl || base, version: 'fake' }];
    if (!pathname.startsWith('/api/')) throw new HttpError(404, 'not_found', 'not found');
    if (!owner) throw new HttpError(401, 'unauthorized', 'missing or invalid token');

    let body;
    if (raw.length) {
      try { body = JSON.parse(raw.toString('utf8')); } catch { throw new HttpError(400, 'bad_request', 'invalid JSON'); }
    }
    if (pathname === '/api/artifacts') {
      if (method === 'GET') {
        const q = (query.q || '').toLowerCase();
        const all = [...artifacts.values()]
          .filter((a) => !q || [a.title, a.description, a.id].some((s) => String(s).toLowerCase().includes(q)))
          .sort((x, y) => (x.updatedAt < y.updatedAt ? 1 : -1));
        const limit = Math.min(Number(query.limit ?? 100), 500);
        const offset = Number(query.offset ?? 0);
        return [200, { artifacts: all.slice(offset, offset + limit).map(summary), total: all.length }];
      }
      if (method === 'POST') return [201, publish(null, body)];
      throw new HttpError(405, 'bad_request', 'method not allowed');
    }
    const m = pathname.match(/^\/api\/artifacts\/([^/]+)(?:\/(.*))?$/);
    if (!m) throw new HttpError(404, 'not_found', 'not found');
    const a = artifacts.get(m[1]);
    if (!a) throw new HttpError(404, 'not_found', 'artifact not found');
    const rest = m[2];
    if (rest === undefined) {
      if (method === 'GET') return [200, detail(a)];
      if (method === 'PUT') return [200, publish(a, body)];
      if (method === 'PATCH') return [200, patch(a, body)];
      if (method === 'DELETE') {
        artifacts.delete(a.id);
        return [204, null];
      }
      throw new HttpError(405, 'bad_request', 'method not allowed');
    }
    if (rest === 'cover') return coverRoute(a, method, body);
    if (rest.startsWith('files/')) {
      if (method !== 'GET') throw new HttpError(405, 'bad_request', 'method not allowed');
      const filePath = rest.slice('files/'.length).split('/').map(decodeURIComponent).join('/');
      const version = query.version !== undefined ? Number(query.version) : a.latest;
      const v = a.versions.find((x) => x.version === version);
      if (!v) throw new HttpError(404, 'not_found', 'version not found');
      const f = v.files.find((x) => x.path === filePath);
      if (!f) throw new HttpError(404, 'not_found', 'file not found');
      return [200, a.blobs.get(f.sha256), 'application/octet-stream'];
    }
    if (rest === 'zip') {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'bad_request', 'method not allowed');
      if (query.version !== undefined && !/^[1-9]\d{0,8}$/.test(query.version)) {
        throw new HttpError(400, 'bad_request', 'version must be a positive integer');
      }
      const version = query.version !== undefined ? Number(query.version) : a.latest;
      const v = a.versions.find((x) => x.version === version);
      if (!v) throw new HttpError(404, 'not_found', 'version not found');
      const bytes = await zipVersion(a, v);
      zips.push(bytes);
      const name = `${slugify(a.title)}-v${v.version}.zip`;
      return [200, new ZipBody(bytes), 'application/zip', { 'content-disposition': `attachment; filename="${name}"` }];
    }
    if (rest === 'db' || rest.startsWith('db/')) {
      const segments = rest.split('/').slice(1).filter((s) => s !== '').map(decodeURIComponent);
      return dbRoute(a, method, segments, query, body);
    }
    throw new HttpError(404, 'not_found', 'not found');
  }

  const control = { delayMs: 0, override: null, detail: null, zipCutoff: null };
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://fake.invalid');
    const raw = await readBody(req);
    if (control.delayMs) await new Promise((resolve) => setTimeout(resolve, control.delayMs));
    let parsed = null;
    try { parsed = raw.length ? JSON.parse(raw.toString('utf8')) : null; } catch { /* recorded as null */ }
    requests.push({
      method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams),
      authorized: req.headers.authorization === `Bearer ${token}`, body: parsed,
      userAgent: req.headers['user-agent'], at: Date.now(),
    });
    let status;
    let payload;
    let type;
    let headers = {};
    try {
      const forced = control.override?.(req.method, u.pathname);
      if (forced) [status, payload, type, headers = {}] = forced;
      else [status, payload, type, headers = {}] = await route(req, u, raw);
    } catch (err) {
      if (err instanceof HttpError) {
        status = err.status;
        payload = err.message === undefined ? { error: err.code } : { error: err.code, message: err.message };
      } else {
        status = 500;
        payload = { error: 'internal', message: String(err?.message || err) };
      }
    }
    if (status === 204) {
      res.writeHead(204);
      res.end();
    } else if (payload instanceof ZipBody) {
      res.writeHead(status, { 'content-type': type, ...headers });
      if (control.zipCutoff !== null) {
        res.write(payload.bytes.subarray(0, control.zipCutoff));
        setTimeout(() => res.destroy(), 20); // the connection drops halfway through
      } else {
        const half = payload.bytes.length >> 1;
        res.write(payload.bytes.subarray(0, half));
        res.end(payload.bytes.subarray(half));
      }
    } else if (Buffer.isBuffer(payload)) {
      res.writeHead(status, {
        'content-type': type || 'application/octet-stream', 'content-disposition': 'attachment',
        'content-length': payload.length, ...headers,
      });
      res.end(payload);
    } else if (typeof payload === 'string') {
      res.writeHead(status, { 'content-type': type || 'text/plain; charset=utf-8', ...headers });
      res.end(payload);
    } else {
      const text = JSON.stringify(payload);
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text), ...headers });
      res.end(text);
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;

  return {
    url: base,
    get publicUrl() { return publicUrl || base; },
    token,
    artifacts,
    requests,
    /** Delay every response by `ms` (0 = off), e.g. to test cancellation. */
    setDelay(ms) { control.delayMs = ms; },
    /**
     * Answer requests with `fn(method, path)` → [status, payload, type?, headers?] when it returns
     * one (payload: object → JSON, string, Buffer); null restores normal routing.
     */
    setOverride(fn) { control.override = fn; },
    /** Rewrite every ArtifactDetail before it is sent (e.g. a crafted `url`); null = off. */
    setDetailHook(fn) { control.detail = fn; },
    /** Send only the first `bytes` of zip downloads, then drop the connection; null = off. */
    setZipCutoff(bytes) { control.zipCutoff = bytes; },
    /**
     * Cover pictures: { enabled, steps, fail } (see coverRoute); options left out get their
     * defaults, so null turns them off again (a picture then takes "queued", "drawing", ready).
     */
    setCovers(options) { Object.assign(covers, COVER_DEFAULTS, options || {}); },
    /** The last zip archive served (also when it was cut off). */
    get lastZip() { return zips.at(-1); },
    /** Store a db doc directly, e.g. as if a page viewer had written it. */
    putDoc(id, collection, docId, data, updatedBy = 'viewer') {
      const db = artifacts.get(id).db;
      const now = tick();
      db.collections[collection] ||= {};
      db.collections[collection][docId] = { data, createdAt: now, updatedAt: now, updatedBy };
      db.rev += 1;
    },
    /** Requests matching method and a path prefix (or RegExp). */
    find(method, pathMatch) {
      return requests.filter((r) => r.method === method &&
        (pathMatch instanceof RegExp ? pathMatch.test(r.path) : r.path.startsWith(pathMatch)));
    },
    /** Add a file to an existing version without validation (to test client-side safety checks). */
    injectFile(id, version, filePath, content) {
      const a = artifacts.get(id);
      const v = a.versions.find((x) => x.version === version);
      const buf = Buffer.from(content);
      const hash = sha256(buf);
      a.blobs.set(hash, buf);
      v.files.push({ path: filePath, sha256: hash, size: buf.length, type: 'text/plain; charset=utf-8' });
    },
    close() {
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
