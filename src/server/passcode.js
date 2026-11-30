// Per-artifact passcodes for link sharing. While an artifact is shared by link and has a
// passcode, everyone except the owner must enter it on /a/<id> first. A correct passcode sets
// an unlock cookie scoped to /a/<id>; only then are viewer content URLs (k = v) handed out. All
// content URLs (owner ones too) are signed over the passcode's stamp, so changing or removing it
// cuts off every earlier viewer and every leaked URL.
import crypto from 'node:crypto';
import { getCookies } from './http.js';
import { RateLimiter } from './auth.js';
import { TokenBuckets } from './ratelimit.js';

export const PASSCODE_MIN = 6;
export const PASSCODE_MAX = 128; // Unicode code points
export const UNLOCK_COOKIE = 'sa_unlock';
export const UNLOCK_TTL_SEC = 7 * 24 * 3600;

// scrypt cost: 16 MiB and ~50 ms per hash. Stored with each record so it can change later.
const SCRYPT = { N: 16384, r: 8, p: 1 };
const KEY_LEN = 32;
const SALT_LEN = 16;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

/** What a passcode is compared as: NFC (so composed and decomposed Vietnamese match), trimmed. */
export function normalizePasscode(s) {
  return String(s).normalize('NFC').trim();
}

/** Problem with a normalized passcode, or null when it is acceptable. */
export function passcodeError(s) {
  if (typeof s !== 'string') return 'passcode must be a string';
  if (CONTROL_RE.test(s)) return 'passcode must not contain control characters';
  const n = [...s].length;
  if (n < PASSCODE_MIN || n > PASSCODE_MAX) return `passcode must be ${PASSCODE_MIN} to ${PASSCODE_MAX} characters`;
  return null;
}

const maxmem = ({ N, r }) => 128 * N * r * 2 + 1024 * 1024;

function scrypt(passcode, salt, params) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(Buffer.from(passcode, 'utf8'), salt, KEY_LEN, { ...params, maxmem: maxmem(params) },
      (err, key) => (err ? reject(err) : resolve(key)));
  });
}

/** Hash a normalized, valid passcode → the record stored in meta.json. */
export async function hashPasscode(passcode, now = new Date()) {
  const salt = crypto.randomBytes(SALT_LEN);
  const hash = await scrypt(passcode, salt, SCRYPT);
  return {
    alg: 'scrypt', ...SCRYPT,
    salt: salt.toString('base64url'), hash: hash.toString('base64url'), setAt: now.toISOString(),
  };
}

/** Does `input` (raw, as typed) match the record? Always runs the full hash. */
export async function verifyPasscode(record, input) {
  if (!record) return false;
  const params = { N: record.N, r: record.r, p: record.p };
  const key = await scrypt(normalizePasscode(input), Buffer.from(record.salt, 'base64url'), params);
  const expected = Buffer.from(record.hash, 'base64url');
  return key.length === expected.length && crypto.timingSafeEqual(key, expected);
}

const isPow2 = (n) => Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;

/**
 * Validate a passcode record read from meta.json: null/undefined → null, else a clean copy.
 * Throws on anything malformed, so a damaged record never silently turns into "no passcode".
 */
export function normalizePasscodeRecord(raw) {
  if (raw === null || raw === undefined) return null;
  const bad = (what) => { throw new Error(`meta.json passcode ${what}`); };
  if (typeof raw !== 'object' || Array.isArray(raw)) bad('is not an object');
  if (raw.alg !== 'scrypt') bad('has an unknown algorithm');
  // Bounded so a record can never make one check cost more than 64 MiB / a few hundred ms.
  if (!isPow2(raw.N) || raw.N < 1024 || raw.N > 65536) bad('has an invalid N');
  if (!Number.isInteger(raw.r) || raw.r < 1 || raw.r > 8) bad('has an invalid r');
  if (!Number.isInteger(raw.p) || raw.p < 1 || raw.p > 2) bad('has an invalid p');
  for (const k of ['salt', 'hash']) {
    if (typeof raw[k] !== 'string' || !B64URL_RE.test(raw[k])) bad(`has an invalid ${k}`);
  }
  if (Buffer.from(raw.salt, 'base64url').length < 8) bad('salt is too short');
  if (Buffer.from(raw.hash, 'base64url').length !== KEY_LEN) bad('hash has the wrong length');
  if (typeof raw.setAt !== 'string') bad('has an invalid setAt');
  return { alg: 'scrypt', N: raw.N, r: raw.r, p: raw.p, salt: raw.salt, hash: raw.hash, setAt: raw.setAt };
}

/** Changes whenever a passcode is set, changed or removed ('' = none). */
export function passcodeStamp(meta) {
  return meta && meta.passcode ? meta.passcode.salt : '';
}

function unlockSig(key, meta, exp) {
  return crypto.createHmac('sha256', key)
    .update(`unlock/v1/${meta.id}/${meta.epoch}/${passcodeStamp(meta)}/${exp}`).digest('base64url');
}

const nowSec = () => Math.floor(Date.now() / 1000);

/** Cookie value "v1.<exp>.<sig>" proving the passcode was entered for this artifact. */
export function unlockValue(key, meta, now = nowSec()) {
  const exp = now + UNLOCK_TTL_SEC;
  return `v1.${exp}.${unlockSig(key, meta, exp)}`;
}

/** Valid for the artifact's current epoch and passcode only. */
export function verifyUnlock(key, meta, value, now = nowSec()) {
  const m = /^v1\.(\d{1,12})\.([A-Za-z0-9_-]{43})$/.exec(String(value));
  if (!m || !meta || !meta.passcode || Number(m[1]) <= now) return false;
  const a = Buffer.from(m[2]);
  const b = Buffer.from(unlockSig(key, meta, Number(m[1])));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Passcode checks for one app: unlock state of a request, rate-limited attempts, the cookie.
 *
 * - Wrong passcodes are limited per (artifact, client) and per artifact across all clients. Both
 *   are keyed by the passcode's stamp too, so setting a new passcode starts a fresh budget (wrong
 *   guesses at the old one say nothing about the new one) and the owner can end a lockout.
 * - Every attempt, right or wrong, also takes a token from the client's bucket, so knowing the
 *   passcode doesn't buy unlimited scrypt work.
 * - At most `passcodeChecks.active` checks run at once server-wide (scrypt runs on libuv's
 *   thread pool, which also does all file I/O); up to `passcodeChecks.waiting` more wait, the
 *   rest are turned away as busy.
 */
export function createPasscodes(settings, auth, logger = null) {
  const rl = settings.rateLimits;
  const perClient = new RateLimiter({ max: rl.passcodePerClient.max, windowMs: rl.passcodePerClient.windowMs });
  const perArtifact = new RateLimiter({ max: rl.passcodePerArtifact.max, windowMs: rl.passcodePerArtifact.windowMs });
  const attempts = new TokenBuckets(rl.passcodeAttemptsPerClient);
  const maxActive = Math.max(1, Math.floor(rl.passcodeChecks.active));
  const maxWaiting = Math.floor(rl.passcodeChecks.waiting);
  const key = settings.unlockKey;
  const pausedLogged = new Map(); // artifact budget key → when the pause was logged

  let active = 0;
  const waiting = [];
  function acquire() {
    if (active < maxActive) {
      active++;
      return Promise.resolve(true);
    }
    if (waiting.length >= maxWaiting) return Promise.resolve(false);
    return new Promise((resolve) => waiting.push(resolve));
  }
  function release() {
    const next = waiting.shift();
    if (next) next(true); // the slot passes straight on
    else active--;
  }

  function notePause(meta, artKey, now) {
    const last = pausedLogged.get(artKey);
    if (last !== undefined && now - last < perArtifact.windowMs) return;
    pausedLogged.set(artKey, now);
    logger?.warn(`artifact ${meta.id}: ${perArtifact.max} wrong passcodes within ${Math.round(perArtifact.windowMs / 60000)} min; ` +
      'passcode entry is paused for everyone who has not unlocked it yet (setting a new passcode ends the pause)');
  }

  return {
    perClient,
    perArtifact,
    attempts,
    stats: () => ({ active, waiting: waiting.length }),

    /** Has this request unlocked the artifact (owner checks are the caller's job)? */
    unlocked(req, meta) {
      if (!meta || !meta.passcode) return true;
      return getCookies(req, UNLOCK_COOKIE).some((v) => verifyUnlock(key, meta, v));
    },

    /**
     * One attempt → { ok, retryAfter, reason } with reason 'attempts' (client bucket empty),
     * 'wrong' (too many wrong passcodes) or 'busy' (too many checks queued). The limits are
     * checked once a check slot is held, and a failure is recorded before the (async) hash runs
     * and taken back on success, so concurrent guesses can never exceed them.
     */
    async attempt(req, meta, input) {
      const clientKey = auth.rateKeyOf(req);
      const bucketWait = attempts.wait(clientKey);
      if (bucketWait > 0) return { ok: false, retryAfter: bucketWait, reason: 'attempts' };
      attempts.take(clientKey);
      if (!(await acquire())) return { ok: false, retryAfter: 2, reason: 'busy' };
      try {
        const artKey = `${meta.id}/${passcodeStamp(meta)}`;
        const client = `${artKey}|${clientKey}`;
        const wait = Math.max(perClient.retryAfter(client), perArtifact.retryAfter(artKey));
        if (wait > 0) return { ok: false, retryAfter: wait, reason: 'wrong' };
        const t = Date.now();
        perClient.fail(client, t);
        perArtifact.fail(artKey, t);
        let ok = false;
        try {
          ok = await verifyPasscode(meta.passcode, input);
        } finally {
          if (ok) {
            perClient.forgive(client, t);
            perArtifact.forgive(artKey, t);
          } else if (perArtifact.retryAfter(artKey) > 0) {
            notePause(meta, artKey, Date.now());
          }
        }
        return { ok, retryAfter: 0, reason: null };
      } finally {
        release();
      }
    },

    /** Set-Cookie for a successful unlock, scoped to /a/<id> (covers /raw and /og.png). */
    cookie(req, meta) {
      return `${UNLOCK_COOKIE}=${unlockValue(key, meta)}; Path=/a/${meta.id}; Max-Age=${UNLOCK_TTL_SEC}; HttpOnly; ` +
        `SameSite=Lax${auth.isHttps(req) ? '; Secure' : ''}`;
    },

    sweep(now = Date.now()) {
      perClient.sweep(now);
      perArtifact.sweep(now);
      attempts.sweep(now);
      for (const [k, t] of pausedLogged) if (now - t >= perArtifact.windowMs) pausedLogged.delete(k);
    },
  };
}
