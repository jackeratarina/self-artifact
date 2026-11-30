// Owner authentication: bearer token, session cookies, CSRF rule, failed-auth rate limiting.
import crypto from 'node:crypto';
import net from 'node:net';
import { HttpError, UNSAFE_METHODS, getCookies, headerValue } from './http.js';

export const SESSION_COOKIE = 'sa_session';
export const SESSION_TTL_SEC = 30 * 24 * 3600;

const COMPARE_KEY = crypto.randomBytes(32);

/** Constant-time string comparison (HMAC both sides so lengths never leak or throw). */
export function safeEqual(a, b) {
  const ha = crypto.createHmac('sha256', COMPARE_KEY).update(String(a)).digest();
  const hb = crypto.createHmac('sha256', COMPARE_KEY).update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

const nowSec = () => Math.floor(Date.now() / 1000);

// ---------------------------------------------------------------------------------------------
// Rate limiter: N failures per window per client → blocked until the oldest failure expires.

export class RateLimiter {
  constructor({ max = 10, windowMs = 15 * 60 * 1000, maxKeys = 50000 } = {}) {
    this.max = max;
    this.windowMs = windowMs;
    this.maxKeys = maxKeys;
    this.hits = new Map();
  }

  recent(key, now) {
    const list = this.hits.get(key);
    if (!list) return [];
    const fresh = list.filter((t) => now - t < this.windowMs);
    if (fresh.length === 0) this.hits.delete(key);
    else if (fresh.length !== list.length) this.hits.set(key, fresh);
    return fresh;
  }

  /** Seconds until key may try again; 0 when not blocked. */
  retryAfter(key, now = Date.now()) {
    const list = this.recent(key, now);
    if (list.length < this.max) return 0;
    const oldestRelevant = list[list.length - this.max];
    return Math.max(1, Math.ceil((oldestRelevant + this.windowMs - now) / 1000));
  }

  fail(key, now = Date.now()) {
    const list = this.recent(key, now);
    list.push(now);
    if (list.length > this.max) list.splice(0, list.length - this.max);
    this.hits.delete(key);
    this.hits.set(key, list); // re-insert: Map order = least recently failed first
    while (this.hits.size > this.maxKeys) this.hits.delete(this.hits.keys().next().value);
  }

  /** Take back one failure recorded at time `t` (an attempt that turned out to succeed). */
  forgive(key, t) {
    const list = this.hits.get(key);
    if (!list) return;
    const i = list.lastIndexOf(t);
    if (i !== -1) list.splice(i, 1);
    if (list.length === 0) this.hits.delete(key);
  }

  sweep(now = Date.now()) {
    for (const key of [...this.hits.keys()]) this.recent(key, now);
  }
}

function stripZone(ip) {
  const i = ip.indexOf('%');
  return i === -1 ? ip : ip.slice(0, i);
}

/** Rate-limit key: IPv4 address, or the /64 prefix of an IPv6 address. */
export function rateKey(ip) {
  let s = stripZone(String(ip || 'unknown')).toLowerCase();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (mapped) return mapped[1];
  if (net.isIPv4(s) || !net.isIPv6(s)) return s;
  if (s.includes('.')) { // embedded IPv4 tail
    const cut = s.lastIndexOf(':');
    const [a, b, c, d] = s.slice(cut + 1).split('.').map(Number);
    s = `${s.slice(0, cut + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  let groups;
  if (s.includes('::')) {
    const [head, tail] = s.split('::');
    const h = head ? head.split(':') : [];
    const t = tail ? tail.split(':') : [];
    groups = [...h, ...new Array(8 - h.length - t.length).fill('0'), ...t];
  } else {
    groups = s.split(':');
  }
  return groups.slice(0, 4).map((g) => parseInt(g || '0', 16).toString(16)).join(':') + '::/64';
}

// ---------------------------------------------------------------------------------------------

export function createAuth(settings) {
  const rl = settings.rateLimits;
  // Failed logins + failed bearer auth, per client key (IPv4 address or IPv6 /64).
  const limiter = new RateLimiter(rl ? { max: rl.loginPerIp.max, windowMs: rl.loginPerIp.windowMs } : {});
  // Failed /api/login attempts from all clients together (rotating addresses does not help).
  const loginBudget = new RateLimiter(rl ? { max: rl.loginGlobal.max, windowMs: rl.loginGlobal.windowMs, maxKeys: 1 }
    : { max: 100, maxKeys: 1 });
  const hmac64 = (data) => crypto.createHmac('sha256', settings.sessionKey).update(data).digest('base64url');

  function clientIp(req) {
    if (settings.trustProxy) {
      const cf = headerValue(req, 'cf-connecting-ip');
      if (typeof cf === 'string' && net.isIP(cf.trim())) return cf.trim();
      const xff = headerValue(req, 'x-forwarded-for');
      if (typeof xff === 'string') {
        const first = xff.split(',')[0].trim();
        if (net.isIP(first)) return first;
      }
    }
    return req.socket?.remoteAddress || 'unknown';
  }

  // Hosts of the https base URLs (PUBLIC_URL, CONTENT_URL), recomputed if publicUrl changes.
  let secureHostsKey = null;
  let secureHosts = new Set();
  function httpsHosts() {
    const key = `${settings.publicUrl}|${settings.contentUrl}`;
    if (key !== secureHostsKey) {
      secureHosts = new Set();
      for (const base of [settings.publicUrl, settings.contentUrl]) {
        if (!base) continue;
        try {
          const u = new URL(base);
          if (u.protocol === 'https:') secureHosts.add(u.host.toLowerCase());
        } catch { /* validated at startup */ }
      }
      secureHostsKey = key;
    }
    return secureHosts;
  }

  /**
   * Is the browser talking HTTPS to us? TLS socket, trusted X-Forwarded-Proto, or the request
   * is addressed to the host of an https PUBLIC_URL / CONTENT_URL (a TLS-terminating proxy such
   * as a Cloudflare tunnel in front of us, even without TRUST_PROXY).
   */
  function isHttps(req) {
    if (req.socket?.encrypted) return true;
    if (settings.trustProxy) {
      const proto = headerValue(req, 'x-forwarded-proto');
      if (typeof proto === 'string' && proto.split(',')[0].trim().toLowerCase() === 'https') return true;
    }
    const host = headerValue(req, 'host');
    if (typeof host === 'string' && host !== '') {
      const hosts = httpsHosts();
      if (hosts.size > 0 && hosts.has(host.trim().toLowerCase().replace(/:443$/, ''))) return true;
    }
    return false;
  }

  function sessionValue() {
    const payload = `v1.${nowSec() + SESSION_TTL_SEC}`;
    return `${payload}.${hmac64(payload)}`;
  }

  function verifySession(value) {
    const m = /^v1\.(\d{1,12})\.([A-Za-z0-9_-]{43})$/.exec(value);
    if (!m || Number(m[1]) <= nowSec()) return false;
    return safeEqual(m[2], hmac64(`v1.${m[1]}`));
  }

  function hasValidSession(req) {
    return getCookies(req, SESSION_COOKIE).some(verifySession);
  }

  function cookie(req, value, maxAge) {
    return `${SESSION_COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${isHttps(req) ? '; Secure' : ''}`;
  }

  /** Bearer credential of a request: null when absent (non-Bearer schemes are ignored). */
  function bearerOf(req) {
    const h = headerValue(req, 'authorization');
    if (typeof h !== 'string' || !/^bearer(\s|$)/i.test(h)) return null;
    return h.slice(6).trim();
  }

  /**
   * Who is asking? { owner, via: 'bearer'|'cookie'|null, invalidBearer, retryAfter }.
   * A presented bearer token is checked against the rate limiter first (blocked → retryAfter
   * > 0, token not even compared), and a wrong one is recorded as a failure.
   * Call at most once per request (memoize).
   */
  function identify(req) {
    const bearer = bearerOf(req);
    if (bearer !== null) {
      const key = rateKey(clientIp(req));
      const wait = limiter.retryAfter(key);
      if (wait > 0) return { owner: false, via: 'bearer', invalidBearer: false, retryAfter: wait };
      if (bearer && safeEqual(bearer, settings.adminToken)) return { owner: true, via: 'bearer', invalidBearer: false, retryAfter: 0 };
      limiter.fail(key);
      return { owner: false, via: 'bearer', invalidBearer: true, retryAfter: 0 };
    }
    if (hasValidSession(req)) return { owner: true, via: 'cookie', invalidBearer: false, retryAfter: 0 };
    return { owner: false, via: null, invalidBearer: false, retryAfter: 0 };
  }

  /** Login secret check (ADMIN_TOKEN or ADMIN_PASSWORD), both always compared. */
  function checkSecret(secret) {
    const tokenOk = safeEqual(secret, settings.adminToken);
    const passwordOk = settings.adminPassword ? safeEqual(secret, settings.adminPassword) : false;
    return tokenOk || passwordOk;
  }

  /** Seconds until this client may attempt a login (per-client limit and global budget). */
  function loginRetryAfter(req) {
    return Math.max(limiter.retryAfter(rateKey(clientIp(req))), loginBudget.retryAfter('*'));
  }

  /**
   * One login attempt, fully synchronous: rate-limit check, secret comparison and failure
   * recording happen with no await in between, so concurrent guesses cannot all slip through
   * before the first failure is recorded. → { ok, retryAfter }
   */
  function attemptLogin(req, secret) {
    const key = rateKey(clientIp(req));
    const wait = Math.max(limiter.retryAfter(key), loginBudget.retryAfter('*'));
    if (wait > 0) return { ok: false, retryAfter: wait };
    if (checkSecret(secret)) return { ok: true, retryAfter: 0 };
    limiter.fail(key);
    loginBudget.fail('*');
    return { ok: false, retryAfter: 0 };
  }

  function csrfOk(req) {
    return headerValue(req, 'x-sa-csrf') === '1';
  }

  /** Throw unless the identity is the owner; enforces the CSRF rule for cookie auth. */
  function assertOwner(req, ident) {
    if (ident.retryAfter > 0) throw rateLimited(ident.retryAfter);
    if (!ident.owner) {
      throw new HttpError(401, 'unauthorized', ident.invalidBearer ? 'invalid token' : 'authentication required',
        { headers: { 'WWW-Authenticate': 'Bearer realm="self-artifact"' } });
    }
    if (ident.via === 'cookie' && UNSAFE_METHODS.has(req.method) && !csrfOk(req)) {
      throw new HttpError(403, 'csrf', 'missing X-SA-CSRF header');
    }
  }

  return {
    limiter,
    loginBudget,
    loginRetryAfter,
    attemptLogin,
    clientIp,
    rateKeyOf: (req) => rateKey(clientIp(req)),
    isHttps,
    identify,
    checkSecret,
    csrfOk,
    assertOwner,
    loginCookie: (req) => cookie(req, sessionValue(), SESSION_TTL_SEC),
    logoutCookie: (req) => cookie(req, '', 0),
    verifySession,
  };
}

export function rateLimited(retryAfter) {
  return new HttpError(429, 'rate_limited', 'too many failed attempts, try again later',
    { headers: { 'Retry-After': String(retryAfter) } });
}
