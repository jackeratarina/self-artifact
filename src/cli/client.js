// JSON API client (global fetch, bearer auth). Shared by the CLI and the MCP server.
//
// The token is validated up front and never appears in an error: fetch/undici error text is
// never echoed (it can quote request headers), and server error messages are redacted.
// Response bodies are size-capped (Content-Length and the streamed byte count).

import { VERSION } from './version.js';
import { formatBytes, isDbName, isValidToken, TOKEN_RULE, validatePublishedPath } from './refs.js';

export const DEFAULT_TIMEOUT_MS = 60_000;
export const LONG_TIMEOUT_MS = 300_000; // publishes and file downloads
export const MAX_JSON_BYTES = 32 * 1024 * 1024;
export const MAX_FILE_BYTES = 300 * 1024 * 1024;
const MAX_ERROR_BYTES = 64 * 1024;

export class ApiError extends Error {
  /** @param {string} message @param {{ status?: number, code?: string }} [info] */
  constructor(message, { status = 0, code = 'error' } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

const STATUS_CODES = {
  400: 'bad_request', 401: 'unauthorized', 403: 'forbidden', 404: 'not_found', 409: 'conflict',
  413: 'too_large', 415: 'unsupported_media_type', 429: 'rate_limited', 500: 'internal',
};

// Network failures are described from the error code only; the error text is never echoed.
const NETWORK_ERRORS = {
  ECONNREFUSED: 'connection refused',
  ECONNRESET: 'connection reset',
  EPIPE: 'connection closed',
  ENOTFOUND: 'host not found',
  EAI_AGAIN: 'DNS lookup failed',
  ETIMEDOUT: 'connection timed out',
  EHOSTUNREACH: 'host unreachable',
  ENETUNREACH: 'network unreachable',
  UND_ERR_CONNECT_TIMEOUT: 'connection timed out',
  UND_ERR_SOCKET: 'connection closed unexpectedly',
  UND_ERR_HEADERS_TIMEOUT: 'no response in time',
  UND_ERR_BODY_TIMEOUT: 'the response stalled',
  CERT_HAS_EXPIRED: 'TLS certificate expired',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'self-signed TLS certificate',
  SELF_SIGNED_CERT_IN_CHAIN: 'self-signed TLS certificate in the chain',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'TLS certificate could not be verified',
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'TLS certificate issuer is not trusted',
  ERR_TLS_CERT_ALTNAME_INVALID: 'TLS certificate does not match the host name',
  EPROTO: 'TLS handshake failed (is it really https?)',
  ERR_SSL_WRONG_VERSION_NUMBER: 'TLS handshake failed (is it really https?)',
};

function networkReason(err) {
  const cause = err?.cause;
  const code = typeof cause?.code === 'string' ? cause.code : undefined;
  if (code && Object.hasOwn(NETWORK_ERRORS, code)) return NETWORK_ERRORS[code];
  if (cause?.message === 'bad port') return 'the port is on fetch\'s blocked-port list; run the server on another port';
  if (code && /^[A-Z][A-Z0-9_]{1,40}$/.test(code)) return code;
  return 'network error';
}

const enc = encodeURIComponent;
const encPath = (p) => String(p).split('/').map(enc).join('/');

/** Carries an error thrown by a download's sink (a local write), so it isn't reported as a network error. */
class SinkError extends Error {
  constructor(cause) {
    super(cause?.message, { cause });
  }
}

/** An AbortSignal that times out when arm() is not called again within `ms`; stop() pauses it. */
function idleSignal(ms) {
  const controller = new AbortController();
  let timer = null;
  const stop = () => clearTimeout(timer);
  const arm = () => {
    stop();
    timer = setTimeout(() => controller.abort(new DOMException('The operation timed out.', 'TimeoutError')), ms);
  };
  arm();
  return { signal: controller.signal, arm, stop };
}

/**
 * @param {{ server: string, token?: string|null, fetch?: typeof fetch, timeoutMs?: number,
 *           signal?: AbortSignal, maxJsonBytes?: number, maxFileBytes?: number }} options
 *   server: normalised base URL (no trailing slash). signal: aborts every request (MCP cancel).
 */
export function createClient({
  server, token, fetch: fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, signal,
  maxJsonBytes = MAX_JSON_BYTES, maxFileBytes = MAX_FILE_BYTES,
} = {}) {
  if (!server) throw new ApiError('no server configured', { code: 'not_configured' });
  if (token !== undefined && token !== null && token !== '' && !isValidToken(token)) {
    throw new ApiError(`invalid token: ${TOKEN_RULE}`, { code: 'bad_token' });
  }
  const redact = (text) => (token && token.length >= 8 ? String(text).split(token).join('[redacted]') : String(text));

  const tooLarge = (what, max, status) =>
    new ApiError(`the ${what} from ${server} is larger than ${formatBytes(max)}`, { status, code: 'response_too_large' });

  /** Read a response body, refusing more than `max` bytes. */
  async function readBody(res, max, what) {
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > max) {
      await res.body?.cancel().catch(() => {});
      throw tooLarge(what, max, res.status);
    }
    if (!res.body) return Buffer.alloc(0);
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => {});
        throw tooLarge(what, max, res.status);
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks, total);
  }

  /**
   * Hand a response body to `sink` chunk by chunk (each call awaited), refusing more than `max`
   * bytes. The idle clock only runs while waiting for the server. → the number of bytes
   */
  async function streamBody(res, sink, max, idle) {
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > max) {
      await res.body?.cancel().catch(() => {});
      throw tooLarge('download', max, res.status);
    }
    if (!res.body) return 0;
    const reader = res.body.getReader();
    let total = 0;
    try {
      for (;;) {
        idle.arm();
        const { done, value } = await reader.read().catch((err) => {
          if (err?.name === 'TimeoutError' || err?.name === 'AbortError') throw err;
          throw new ApiError(`the download from ${server} broke off (${networkReason(err)})`, { code: 'network' });
        });
        idle.stop();
        if (done) return total;
        total += value.byteLength;
        if (total > max) throw tooLarge('download', max, res.status);
        try {
          await sink(value);
        } catch (err) {
          throw new SinkError(err);
        }
      }
    } catch (err) {
      await reader.cancel().catch(() => {});
      throw err;
    }
  }

  async function toApiError(res) {
    let body = null;
    try {
      body = JSON.parse((await readBody(res, MAX_ERROR_BYTES, 'error response')).toString('utf8'));
    } catch { /* not JSON, too large, or unreadable: describe by status */ }
    const code = typeof body?.error === 'string' ? body.error : (STATUS_CODES[res.status] || 'http_error');
    let message = (typeof body?.message === 'string' && body.message.trim()) ||
      (typeof body?.error === 'string' && body.error) ||
      `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`;
    if (res.status === 401) message = 'the server rejected the token (401 unauthorized)';
    if (res.status === 429) {
      const retry = res.headers.get('retry-after');
      message = `too many failed attempts (429)${retry && /^\d{1,6}$/.test(retry) ? `; retry in ${retry}s` : ''}`;
    }
    return new ApiError(redact(message), { status: res.status, code: redact(code) });
  }

  /**
   * @param {string} method
   * @param {string} apiPath path starting with /api/
   * @param {{ query?: object, body?: any, raw?: boolean, sink?: (chunk: Uint8Array) => any,
   *           maxBytes?: number, timeout?: number }} [opts]
   *   raw: return the response bytes as a Buffer instead of parsed JSON.
   *   sink: stream the response bytes into sink(chunk) instead (awaited, so a slow disk slows the
   *   download) and return their number; at most `maxBytes` (default maxFileBytes). A streamed
   *   download only times out when no data arrives for `timeout` ms, however long it takes.
   */
  async function request(method, apiPath, { query, body, raw = false, sink, maxBytes = maxFileBytes, timeout = timeoutMs } = {}) {
    let url = server + apiPath;
    if (query) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
      }
      const s = qs.toString();
      if (s) url += `?${s}`;
    }
    const headers = { accept: raw || sink ? '*/*' : 'application/json', 'user-agent': `self-artifact-cli/${VERSION}` };
    if (token) headers.authorization = `Bearer ${token}`;
    let payload;
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const idle = sink ? idleSignal(timeout) : null;
    const signals = [idle ? idle.signal : AbortSignal.timeout(timeout)];
    if (signal) signals.push(signal);

    try {
      const res = await fetchImpl(url, {
        method, headers, body: payload, redirect: 'manual', signal: AbortSignal.any(signals),
      });
      if (res.status >= 300 && res.status < 400) {
        // fetch would turn a redirected POST into a GET and drop the Authorization header.
        await res.body?.cancel().catch(() => {});
        const location = res.headers.get('location');
        let hint = '';
        if (location) {
          try {
            const target = new URL(location, url);
            if (target.protocol === 'http:' || target.protocol === 'https:') {
              const base = target.origin + target.pathname;
              const newServer = base.endsWith(apiPath) ? base.slice(0, -apiPath.length) : target.origin;
              hint = ` — use ${newServer} as the server URL (self-artifact login --server ${newServer})`;
            }
          } catch { /* ignore */ }
        }
        throw new ApiError(`the server redirected the request (${res.status})${hint}`, { status: res.status, code: 'redirect' });
      }
      if (!res.ok) throw await toApiError(res);
      if (sink) return await streamBody(res, sink, maxBytes, idle);
      if (raw) return await readBody(res, maxFileBytes, 'file');
      if (res.status === 204) {
        await res.body?.cancel().catch(() => {});
        return null;
      }
      const text = (await readBody(res, maxJsonBytes, 'response')).toString('utf8');
      if (!text) return null;
      try {
        return JSON.parse(text);
      } catch {
        throw new ApiError(`unexpected non-JSON response from ${server}${apiPath} (is this a self-artifact server?)`, { status: res.status, code: 'bad_response' });
      }
    } catch (err) {
      if (err instanceof SinkError) throw err.cause;
      if (err instanceof ApiError) throw err;
      if (err?.name === 'TimeoutError') {
        throw new ApiError(`request to ${server} timed out after ${Math.round(timeout / 1000)}s`, { code: 'timeout' });
      }
      if (err?.name === 'AbortError') throw new ApiError('request cancelled', { code: 'aborted' });
      throw new ApiError(`cannot reach ${server} (${networkReason(err)})`, { code: 'network' });
    } finally {
      idle?.stop();
    }
  }

  const art = (id) => `/api/artifacts/${enc(id)}`;
  const name = (value, what) => {
    if (!isDbName(value)) throw new ApiError(`invalid ${what} "${value}" (1-64 letters, digits, "_", "." or "-"; not "." or "..")`, { code: 'bad_request' });
    return enc(value);
  };
  const db = (id, col, doc) => `${art(id)}/db${col === undefined ? '' : `/${name(col, 'collection name')}`}${doc === undefined ? '' : `/${name(doc, 'doc id')}`}`;

  return {
    server,
    request,
    me: () => request('GET', '/api/me'),
    /** → { artifacts: ArtifactSummary[], total } */
    listArtifacts: ({ q, limit, offset } = {}) => request('GET', '/api/artifacts', { query: { q, limit, offset } }),
    /** → ArtifactDetail */
    getArtifact: (id) => request('GET', art(id)),
    /** POST PublishBody → PublishResult */
    createArtifact: (body) => request('POST', '/api/artifacts', { body, timeout: LONG_TIMEOUT_MS }),
    /** PUT PublishBody (+ mode/remove/baseVersion) → PublishResult */
    updateArtifact: (id, body) => request('PUT', art(id), { body, timeout: LONG_TIMEOUT_MS }),
    /** PATCH { title?, description?, icon?, visibility?, capabilities?, revokeLinks? } → ArtifactDetail */
    patchArtifact: (id, fields) => request('PATCH', art(id), { body: fields }),
    deleteArtifact: (id) => request('DELETE', art(id)),
    /** → Buffer with the raw file bytes (paths with "." / ".." segments etc. are refused) */
    async downloadFile(id, filePath, { version } = {}) {
      const problem = validatePublishedPath(filePath);
      if (problem) throw new ApiError(`invalid file path "${filePath}": path ${problem}`, { code: 'bad_path' });
      return request('GET', `${art(id)}/files/${encPath(filePath)}`, { query: { version }, raw: true, timeout: LONG_TIMEOUT_MS });
    },
    /**
     * Stream a version (default: latest) as a zip archive into sink(chunk), awaited per chunk;
     * → the number of bytes. maxBytes: refuse a bigger archive (default maxFileBytes).
     */
    downloadZip: (id, { version, maxBytes } = {}, sink) => request('GET', `${art(id)}/zip`, { query: { version }, sink, maxBytes }),
    /** → CoverStatus: the picture on the link-preview card (see cover.js for older servers) */
    getCover: (id) => request('GET', `${art(id)}/cover`),
    /** POST { scene?: string|null, off?: boolean } → CoverStatus: draw a new picture, or { off: true } removes it */
    setCover: (id, body) => request('POST', `${art(id)}/cover`, { body }),
    db: {
      collections: async (id) => request('GET', db(id)),
      list: async (id, col, { limit, offset, where } = {}) => request('GET', db(id, col), {
        query: { limit, offset, where: where === undefined ? undefined : JSON.stringify(where) },
      }),
      get: async (id, col, docId) => request('GET', db(id, col, docId)),
      set: async (id, col, docId, data) => request('PUT', db(id, col, docId), { body: { data } }),
      update: async (id, col, docId, data) => request('PATCH', db(id, col, docId), { body: { data } }),
      add: async (id, col, data) => request('POST', db(id, col), { body: { data } }),
      delete: async (id, col, docId) => request('DELETE', db(id, col, docId)),
      drop: async (id, col) => request('DELETE', db(id, col)),
    },
  };
}
