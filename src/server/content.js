// Artifact content under capability URLs: /c/<id>/<version>/<exp>.<k>.<sig>/<path>
// This is the ONLY place that serves artifact bytes with their real content type, always with
// the sandbox CSP set by applyContentHeaders() (opaque origin, no access to the app).
import fsp from 'node:fs/promises';
import { pipeline } from 'node:stream';
import {
  HttpError, notFound, methodNotAllowed, decodeSegment, headerValue, send, escapeHtml, HTML_NO_STORE, HTML_FILE_CACHE,
} from './http.js';
import { isHtmlType } from './mime.js';
import { ID_RE, VERSION_RE } from './validate.js';
import { verifyCap } from './tokens.js';
import { renderRuntime } from './runtime.js';
import { handleDbRequest } from './db.js';
import { LINK_SHIM_VERSION, injectLinkShim } from './linkshim.js';

const PREFLIGHT_HEADERS = {
  'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type',
  'Access-Control-Max-Age': '600',
};

export function etagMatches(header, etag) {
  if (typeof header !== 'string') return false;
  if (header.trim() === '*') return true;
  return header.split(',').some((t) => {
    let tag = t.trim();
    if (tag.startsWith('W/')) tag = tag.slice(2);
    return tag === etag;
  });
}

/**
 * Parse a Range header for a representation of `size` bytes.
 * Returns null (ignore → 200 full), 'unsatisfiable' (→ 416) or { start, end } (inclusive).
 * Only a single "bytes=" range is honoured; multi-range or malformed headers are ignored.
 */
export function parseRange(header, size) {
  if (typeof header !== 'string') return null;
  const m = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header);
  if (!m) return null;
  const [, a, b] = m;
  if (a === '' && b === '') return null;
  if (a === '') {
    const suffix = Number(b);
    if (suffix === 0 || size === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(a);
  let end = b === '' ? size - 1 : Number(b);
  if (b !== '' && end < start) return null;
  if (start >= size) return 'unsatisfiable';
  end = Math.min(end, size - 1);
  return { start, end };
}

function ifRangeAllows(req, etag) {
  const v = headerValue(req, 'if-range');
  if (v === undefined) return true;
  return v.trim() === etag; // strong comparison; HTTP dates never match (no Last-Modified)
}

function sendExpired(app, res, id) {
  const href = `${app.settings.contentUrl ? app.settings.publicUrl : ''}/a/${id}`;
  const html = '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1"><title>Link expired</title>' +
    '<style>body{font:16px/1.5 system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;' +
    'background:#f6f6f4;color:#1f1f1f}main{max-width:28rem;padding:24px;text-align:center}a{color:#2456c9}' +
    '@media (prefers-color-scheme:dark){body{background:#1b1b1a;color:#ececec}a{color:#8fb0ff}}</style></head>' +
    '<body><main><h1>This link has expired</h1><p>Content links are temporary. ' +
    `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">Open the artifact page</a> to get a fresh one.</p>` +
    '</main></body></html>';
  send(res, 403, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': HTML_NO_STORE }, html);
}

/** Open a blob for reading, checking that it exists with the size its file record says. */
export async function openBlob(app, meta, file) {
  let fh;
  try {
    fh = await fsp.open(app.store.blobPath(meta.id, file.sha256), 'r');
  } catch (err) {
    if (err.code === 'ENOENT' && !app.store.get(meta.id)) throw notFound('artifact not found');
    if (err.code === 'ENOENT') app.logger.error(`blob ${file.sha256} of artifact ${meta.id} is missing`);
    throw err;
  }
  try {
    const st = await fh.stat();
    if (st.size !== file.size) throw new Error(`blob ${file.sha256} of artifact ${meta.id} has the wrong size`);
    return fh;
  } catch (err) {
    await fh.close().catch(() => {});
    throw err;
  }
}

/** Stream a blob to the response (headers already decided by the caller). */
export async function streamBlob(app, req, res, meta, file, status, headers, range) {
  const length = range ? range.end - range.start + 1 : file.size;
  headers['Content-Length'] = String(length);
  if (req.method === 'HEAD' || length === 0) {
    res.writeHead(status, headers);
    res.end();
    return;
  }
  const fh = await openBlob(app, meta, file);
  const stream = fh.createReadStream(range ? { start: range.start, end: range.end } : {});
  res.writeHead(status, headers);
  pipeline(stream, res, (err) => {
    if (err && !res.destroyed) res.destroy();
  });
}

async function serveFile(app, req, res, meta, file) {
  const html = isHtmlType(file.type);
  // HTML gets the link script (linkshim.js), so its bytes and ETag differ from the stored file.
  const etag = html ? `"${file.sha256}-${LINK_SHIM_VERSION}"` : `"${file.sha256}"`;
  const cacheControl = html ? HTML_FILE_CACHE : 'private, max-age=3600';
  const cacheHeaders = { 'Cache-Control': cacheControl, ETag: etag, 'Accept-Ranges': 'bytes' };
  if (etagMatches(headerValue(req, 'if-none-match'), etag)) {
    res.writeHead(304, cacheHeaders);
    res.end();
    return;
  }
  const body = html ? injectLinkShim(await readBlob(app, meta, file)) : null;
  const size = body ? body.length : file.size;
  const headers = { 'Content-Type': file.type, ...cacheHeaders };
  const rangeHeader = headerValue(req, 'range');
  let range = null;
  if (rangeHeader !== undefined && ifRangeAllows(req, etag)) {
    const r = parseRange(rangeHeader, size);
    if (r === 'unsatisfiable') {
      send(res, 416, { ...cacheHeaders, 'Content-Range': `bytes */${size}`, 'Content-Type': 'text/plain; charset=utf-8' },
        'Range not satisfiable\n');
      return;
    }
    if (r) {
      range = r;
      headers['Content-Range'] = `bytes ${r.start}-${r.end}/${size}`;
    }
  }
  const status = range ? 206 : 200;
  if (!body) {
    await streamBlob(app, req, res, meta, file, status, headers, range);
    return;
  }
  const part = range ? body.subarray(range.start, range.end + 1) : body;
  headers['Content-Length'] = String(part.length);
  res.writeHead(status, headers);
  res.end(req.method === 'HEAD' ? undefined : part);
}

export async function readBlob(app, meta, file) {
  const fh = await openBlob(app, meta, file);
  try {
    return await fh.readFile();
  } finally {
    await fh.close().catch(() => {});
  }
}

/** Map of path → file for a version (cached per version object). */
const fileIndex = new WeakMap();
function findFile(version, p) {
  let idx = fileIndex.get(version);
  if (!idx) {
    idx = new Map(version.files.map((f) => [f.path, f]));
    fileIndex.set(version, idx);
  }
  return idx.get(p);
}

export async function handleContent(app, req, res, ctx) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, PREFLIGHT_HEADERS);
    res.end();
    return;
  }
  const parts = ctx.path.slice('/c/'.length).split('/');
  if (parts.length < 3) throw notFound();
  const [id, versionRaw, cap, ...rest] = parts;
  if (!ID_RE.test(id) || !VERSION_RE.test(versionRaw)) throw notFound();
  const isDb = rest.length >= 2 && decodeSegment(rest[0]) === '_sa' && decodeSegment(rest[1]) === 'db';
  if (isDb) ctx.kind = 'content-db';

  const version = Number(versionRaw);
  const meta = app.store.get(id);
  const ver = meta ? meta.versions.find((v) => v.version === version) : undefined;
  const grant = ver ? verifyCap(app.settings, meta, version, cap) : null;
  if (!grant) {
    if (isDb) throw new HttpError(403, 'expired', 'This link has expired; reload the page to get a fresh one');
    sendExpired(app, res, id);
    return;
  }

  if (isDb) {
    if (!meta.capabilities.db) throw new HttpError(404, 'db_disabled', 'the page database is not enabled for this artifact');
    // Anyone with a link can call these, so they are rate limited per client and per artifact.
    const kind = req.method === 'GET' || req.method === 'HEAD' ? 'read' : 'write';
    const wait = app.dbLimiter.hit(kind, app.auth.rateKeyOf(req), id);
    if (wait > 0) {
      throw new HttpError(429, 'rate_limited', 'too many database requests; slow down and retry later', {
        headers: { 'Retry-After': String(wait), 'Access-Control-Expose-Headers': 'Retry-After' },
      });
    }
    await handleDbRequest(app, req, res, {
      id, segments: rest.slice(2), query: ctx.query, actor: grant.k === 'o' ? 'owner' : 'viewer',
    });
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') throw methodNotAllowed(['GET', 'HEAD', 'OPTIONS']);

  if (rest.length === 0) { // ".../<cap>" → ".../<cap>/" so relative URLs resolve under the capability
    const location = `${ctx.path}/${ctx.search ? `?${ctx.search}` : ''}`;
    send(res, 301, { Location: location, 'Content-Type': 'text/plain; charset=utf-8' }, 'Moved\n');
    return;
  }

  const segs = rest.map(decodeSegment);
  if (segs.some((s) => s === null)) throw notFound();

  if (segs[0] === '_sa') {
    if (segs.length === 2 && segs[1] === 'runtime.js') {
      const body = renderRuntime({
        id, version, isOwner: grant.k === 'o', dbEnabled: meta.capabilities.db, basePath: `/c/${id}/${version}/${cap}/_sa/`,
      });
      send(res, 200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' }, body);
      return;
    }
    throw notFound();
  }

  let filePath = segs.join('/');
  if (filePath === '' || filePath.endsWith('/')) filePath += 'index.html';
  const file = findFile(ver, filePath);
  if (!file) throw notFound();
  await serveFile(app, req, res, meta, file);
}

