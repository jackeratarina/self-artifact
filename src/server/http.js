// HTTP helpers: errors, request parsing, body reading with limits, response helpers, header sets.

export const CONTENT_CSP =
  'sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads';

export const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const STATUS_CODES = {
  400: 'bad_request',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  405: 'method_not_allowed',
  409: 'conflict',
  413: 'too_large',
  415: 'unsupported_media_type',
  416: 'range_not_satisfiable',
  429: 'rate_limited',
  500: 'internal',
};

export class HttpError extends Error {
  constructor(status, code, message, { headers } = {}) {
    super(message || code || 'error');
    this.status = status;
    this.code = code || STATUS_CODES[status] || 'error';
    this.headers = headers || null;
  }
}

export const badRequest = (message) => new HttpError(400, 'bad_request', message);
export const notFound = (message = 'not found') => new HttpError(404, 'not_found', message);
export const tooLarge = (message) => new HttpError(413, 'too_large', message);
export const methodNotAllowed = (allow) =>
  new HttpError(405, 'method_not_allowed', 'method not allowed', { headers: { Allow: allow.join(', ') } });

// ---------------------------------------------------------------------------------------------
// Request target parsing. We deliberately do NOT use the WHATWG URL parser for the path, because
// it would silently resolve "." / ".." (and "%2e%2e") segments. Routing works on the raw path.

export function parseTarget(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 16384) return null;
  let s = raw;
  if (!s.startsWith('/')) {
    const m = /^https?:\/\/[^/?#]*/i.exec(s); // absolute-form (proxies)
    if (!m) return null;
    s = s.slice(m[0].length);
    if (s === '' || s.startsWith('?')) s = '/' + s;
    if (!s.startsWith('/')) return null;
  }
  const hash = s.indexOf('#');
  if (hash !== -1) s = s.slice(0, hash);
  const q = s.indexOf('?');
  const path = q === -1 ? s : s.slice(0, q);
  const search = q === -1 ? '' : s.slice(q + 1);
  return { path, search, query: new URLSearchParams(search) };
}

const BAD_SEGMENT_CHARS = /[\u0000-\u001f\u007f/\\]/;

/**
 * Percent-decode one path segment. Returns null for undecodable input or for anything that
 * could act as path syntax after decoding ("/", "\", control chars, "." and "..").
 */
export function decodeSegment(seg) {
  let d;
  try {
    d = decodeURIComponent(seg);
  } catch {
    return null;
  }
  if (d === '.' || d === '..' || BAD_SEGMENT_CHARS.test(d)) return null;
  return d;
}

/** Encode a published path for use in a URL (each segment percent-encoded). */
export function encodePath(p) {
  return p.split('/').map(encodeURIComponent).join('/');
}

export function headerValue(req, name) {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

export function mediaType(req) {
  const ct = headerValue(req, 'content-type');
  if (typeof ct !== 'string') return '';
  return ct.split(';')[0].trim().toLowerCase();
}

export function hasBody(req) {
  const len = headerValue(req, 'content-length');
  if (len !== undefined) return Number(len) > 0;
  return headerValue(req, 'transfer-encoding') !== undefined;
}

export function getCookies(req, name) {
  const header = headerValue(req, 'cookie');
  if (typeof header !== 'string') return [];
  const out = [];
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    let value = part.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) value = value.slice(1, -1);
    out.push(value);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Request bodies

const DISCARD_CAP = 64 * 1024 * 1024; // how much of an oversized body we drain before hanging up

/**
 * Keep reading (and dropping) the rest of a rejected request body so the client can read our
 * error response on a live connection; give up and close the socket after DISCARD_CAP bytes.
 */
function discardRest(req) {
  let dropped = 0;
  req.on('data', (chunk) => {
    dropped += chunk.length;
    if (dropped > DISCARD_CAP) req.socket?.destroy();
  });
  req.on('error', () => {});
  req.resume();
}

export function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = headerValue(req, 'content-length');
    if (declared !== undefined && Number(declared) > limit) {
      discardRest(req);
      reject(tooLarge(`request body too large (limit ${formatBytes(limit)})`));
      return;
    }
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (err, value) => {
      if (done) return;
      done = true;
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('close', onClose);
      if (err) reject(err);
      else resolve(value);
    };
    const onData = (chunk) => {
      size += chunk.length;
      if (size > limit) {
        chunks.length = 0;
        finish(tooLarge(`request body too large (limit ${formatBytes(limit)})`));
        discardRest(req);
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => finish(null, Buffer.concat(chunks, size));
    const onError = () => finish(new HttpError(400, 'bad_request', 'request body could not be read'));
    const onClose = () => {
      if (!req.complete) finish(new HttpError(400, 'bad_request', 'request body incomplete'));
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('close', onClose);
  });
}

export function formatBytes(n) {
  if (n >= 1024 * 1024) return `${+(n / (1024 * 1024)).toFixed(2)} MB`;
  if (n >= 1024) return `${+(n / 1024).toFixed(2)} KB`;
  return `${n} bytes`;
}

export function parseJsonBuffer(buf) {
  let text = buf.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  try {
    return JSON.parse(text);
  } catch {
    throw badRequest('request body is not valid JSON');
  }
}

/**
 * Read a JSON object body. Requires Content-Type: application/json when a body is present.
 * With allowEmpty, a request without a body yields {}.
 */
export async function readJson(req, limit, { allowEmpty = false } = {}) {
  if (!hasBody(req)) {
    if (allowEmpty) return {};
    throw badRequest('a JSON request body is required');
  }
  if (mediaType(req) !== 'application/json') {
    throw new HttpError(415, 'unsupported_media_type', 'expected Content-Type: application/json');
  }
  const buf = await readBody(req, limit);
  if (buf.length === 0) {
    if (allowEmpty) return {};
    throw badRequest('a JSON request body is required');
  }
  const value = parseJsonBuffer(buf);
  if (!isPlainObject(value)) throw badRequest('request body must be a JSON object');
  return value;
}

export function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// ---------------------------------------------------------------------------------------------
// Responses

export function send(res, status, headers, body) {
  let buf = null;
  if (body !== undefined && body !== null) buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  const h = { ...headers };
  if (buf && status !== 204 && status !== 304) h['Content-Length'] = buf.length;
  res.writeHead(status, h);
  if (buf && status !== 204 && status !== 304) res.end(buf);
  else res.end();
}

export function sendJson(res, status, value, headers = {}) {
  send(res, status, { 'Content-Type': 'application/json; charset=utf-8', ...headers }, JSON.stringify(value));
}

export function sendNoContent(res, headers = {}) {
  res.writeHead(204, headers);
  res.end();
}

export function redirect(res, status, location, headers = {}) {
  send(res, status, { Location: location, 'Content-Type': 'text/plain; charset=utf-8', ...headers },
    `Redirecting to ${location}\n`);
}

export function jsonError(err) {
  return { error: err.code, message: err.message };
}

/**
 * Cache-Control for HTML responses. `no-transform` keeps proxies from rewriting the markup:
 * behind Cloudflare, HTML otherwise gets the Web Analytics beacon injected and email addresses
 * rewritten (Email Obfuscation), artifacts included. Other types stay compressible at the edge.
 */
export const HTML_NO_STORE = 'no-store, no-transform';
export const HTML_FILE_CACHE = 'private, max-age=3600, no-transform';

/** Security headers for everything that is not artifact content (pages, API, assets). */
export function applyPageHeaders(res, settings) {
  res.setHeader('Content-Security-Policy', settings.pageCsp);
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Cache-Control', 'no-store');
}

/** Headers on every /c/ response (artifact content: opaque origin, CORS for sibling fetches). */
export function applyContentHeaders(res) {
  res.setHeader('Content-Security-Policy', CONTENT_CSP);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Cache-Control', 'no-store');
}

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** Parse a non-negative integer query parameter. Missing/empty → def; invalid → 400. */
export function intParam(query, name, def, { max = Infinity, min = 0 } = {}) {
  const raw = query.get(name);
  if (raw === null || raw === '') return def;
  if (!/^\d{1,15}$/.test(raw)) throw badRequest(`${name} must be a non-negative integer`);
  const n = Number(raw);
  if (n < min) throw badRequest(`${name} must be >= ${min}`);
  return Math.min(n, max);
}
