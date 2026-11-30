// Configuration: environment parsing (loadConfig) and derived runtime settings (resolveSettings).
import crypto from 'node:crypto';
import path from 'node:path';

const MIB = 1024 * 1024;

function envValue(env, name) {
  const v = env[name];
  return v === undefined || v === null || v === '' ? undefined : String(v);
}

function parseNumber(name, raw, def, { integer = false, min = 0, max = Infinity, allowZero = false } = {}) {
  if (raw === undefined) return def;
  const n = Number(String(raw).trim());
  const ok = Number.isFinite(n) && (!integer || Number.isInteger(n)) && n <= max &&
    (allowZero ? n >= min : n > min);
  if (!ok) {
    const kind = integer ? 'an integer' : 'a number';
    const range = allowZero ? `>= ${min}` : `> ${min}`;
    throw new Error(`${name} must be ${kind} ${range}${max !== Infinity ? ` and <= ${max}` : ''}, got: ${raw}`);
  }
  return n;
}

function parseBaseUrl(name, raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`${name} must be an absolute http(s) URL, got: ${raw}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`${name} must use http or https, got: ${raw}`);
  }
  if (u.username || u.password || u.search || u.hash) {
    throw new Error(`${name} must not contain credentials, a query string or a fragment, got: ${raw}`);
  }
  return u.href.replace(/\/+$/, '');
}

function checkAdminToken(token) {
  if (typeof token !== 'string' || token.length === 0) {
    throw new Error('ADMIN_TOKEN is required (at least 24 characters), e.g. generate one with: openssl rand -hex 24');
  }
  if (token.length < 24) {
    throw new Error(`ADMIN_TOKEN is too short (${token.length} characters); it must be at least 24 characters`);
  }
  if (!/^[\x21-\x7e]+$/.test(token)) {
    throw new Error('ADMIN_TOKEN must contain only printable ASCII characters (no spaces)');
  }
}

function checkAdminPassword(password) {
  if (password === null || password === undefined || password === '') return;
  if (typeof password !== 'string' || password.length < 12) {
    throw new Error('ADMIN_PASSWORD is too short; it must be at least 12 characters (or leave it unset and sign in with ADMIN_TOKEN)');
  }
}

/** Default request rate limits for the page database (/c/.../_sa/db) and failed logins. */
export const DEFAULT_RATE_LIMITS = {
  dbWritePerIp: { rate: 10, burst: 30 }, // token buckets: tokens per second, bucket size
  dbWritePerArtifact: { rate: 30, burst: 60 },
  dbReadPerIp: { rate: 30, burst: 90 },
  dbReadPerArtifact: { rate: 100, burst: 200 },
  loginPerIp: { max: 10, windowMs: 15 * 60 * 1000 }, // failures per window per client
  loginGlobal: { max: 100, windowMs: 15 * 60 * 1000 }, // failed /api/login attempts per window, all clients
  passcodePerClient: { max: 10, windowMs: 15 * 60 * 1000 }, // wrong passcodes per artifact per client
  passcodePerArtifact: { max: 50, windowMs: 15 * 60 * 1000 }, // wrong passcodes per artifact, all clients
  passcodeAttemptsPerClient: { rate: 0.2, burst: 10 }, // every passcode attempt, right or wrong
  passcodeChecks: { active: 2, waiting: 32 }, // concurrent scrypt checks server-wide, and how many may wait
};

function resolveRateLimits(overrides) {
  const out = {};
  for (const [name, def] of Object.entries(DEFAULT_RATE_LIMITS)) {
    const o = overrides && typeof overrides === 'object' ? overrides[name] : undefined;
    out[name] = { ...def, ...(o && typeof o === 'object' ? o : {}) };
    for (const [k, v] of Object.entries(out[name])) {
      if (!Number.isFinite(v) || v <= 0) throw new Error(`rateLimits.${name}.${k} must be a positive number`);
    }
  }
  return out;
}

/**
 * Read the server configuration from environment variables (see docs/SPEC.md).
 * Throws an Error with a readable message when something is invalid.
 */
export function loadConfig(env = process.env) {
  const adminToken = envValue(env, 'ADMIN_TOKEN');
  checkAdminToken(adminToken);
  const adminPassword = envValue(env, 'ADMIN_PASSWORD') ?? null;
  checkAdminPassword(adminPassword);
  const port = parseNumber('PORT', envValue(env, 'PORT'), 8080, { integer: true, min: 0, max: 65535, allowZero: true });
  const publicUrlRaw = envValue(env, 'PUBLIC_URL');
  const contentUrlRaw = envValue(env, 'CONTENT_URL');
  const trustRaw = envValue(env, 'TRUST_PROXY');
  return {
    adminToken,
    adminPassword,
    sessionSecret: envValue(env, 'SESSION_SECRET') ?? null,
    port,
    host: envValue(env, 'HOST') ?? '127.0.0.1',
    dataDir: path.resolve(envValue(env, 'DATA_DIR') ?? './data'),
    publicUrl: publicUrlRaw ? parseBaseUrl('PUBLIC_URL', publicUrlRaw) : `http://localhost:${port}`,
    publicUrlExplicit: Boolean(publicUrlRaw),
    contentUrl: contentUrlRaw ? parseBaseUrl('CONTENT_URL', contentUrlRaw) : null,
    trustProxy: trustRaw !== undefined && /^(1|true)$/i.test(trustRaw.trim()),
    maxFileMb: parseNumber('MAX_FILE_MB', envValue(env, 'MAX_FILE_MB'), 25),
    maxPublishMb: parseNumber('MAX_PUBLISH_MB', envValue(env, 'MAX_PUBLISH_MB'), 64),
    maxFiles: parseNumber('MAX_FILES', envValue(env, 'MAX_FILES'), 500, { integer: true }),
    contentTokenTtlHours: parseNumber('CONTENT_TOKEN_TTL_HOURS', envValue(env, 'CONTENT_TOKEN_TTL_HOURS'), 24),
    dbMaxKb: parseNumber('DB_MAX_KB', envValue(env, 'DB_MAX_KB'), 2048),
    log: true,
  };
}

/**
 * HMAC-derived keys from SESSION_SECRET (or ADMIN_TOKEN when unset). The session key also mixes
 * in a fingerprint of ADMIN_TOKEN and ADMIN_PASSWORD, so rotating either one signs out every
 * session even when SESSION_SECRET stays the same.
 */
export function deriveKeys({ sessionSecret, adminToken, adminPassword }) {
  const master = sessionSecret || adminToken;
  const derive = (label) => crypto.createHmac('sha256', master).update(label).digest();
  const fingerprint = crypto.createHash('sha256').update(`${adminToken}\0${adminPassword || ''}`).digest('hex');
  return {
    sessionKey: derive(`self-artifact:session:${fingerprint}`),
    contentKey: derive('self-artifact:content'),
    unlockKey: derive('self-artifact:unlock'),
  };
}

export function pageCsp(contentOrigin) {
  const frameSrc = contentOrigin ? `'self' ${contentOrigin}` : "'self'";
  return "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
    `font-src 'self'; connect-src 'self'; frame-src ${frameSrc}; frame-ancestors 'none'; base-uri 'none'; ` +
    "form-action 'self'; object-src 'none'";
}

/**
 * Validate a config object (normally the result of loadConfig, possibly with overrides spread
 * on top) and compute everything derived from it. Returns a new mutable settings object.
 */
export function resolveSettings(config) {
  if (!config || typeof config !== 'object') throw new Error('config object required (see loadConfig)');
  checkAdminToken(config.adminToken);
  checkAdminPassword(config.adminPassword);
  if (!config.dataDir) throw new Error('config.dataDir is required');
  const num = (name, v, def, opts) => parseNumber(name, v === undefined || v === null ? undefined : v, def, opts);
  const port = num('port', config.port, 8080, { integer: true, min: 0, max: 65535, allowZero: true });
  const maxFileMb = num('maxFileMb', config.maxFileMb, 25);
  const maxPublishMb = num('maxPublishMb', config.maxPublishMb, 64);
  const maxFiles = num('maxFiles', config.maxFiles, 500, { integer: true });
  const ttlHours = num('contentTokenTtlHours', config.contentTokenTtlHours, 24);
  const dbMaxKb = num('dbMaxKb', config.dbMaxKb, 2048);
  const publicUrlExplicit = config.publicUrlExplicit === false ? false : Boolean(config.publicUrl);
  const publicUrl = publicUrlExplicit ? parseBaseUrl('publicUrl', config.publicUrl) : `http://localhost:${port}`;
  const contentUrl = config.contentUrl ? parseBaseUrl('contentUrl', config.contentUrl) : null;
  const contentOrigin = contentUrl ? new URL(contentUrl).origin : null;
  return {
    ...config,
    adminPassword: config.adminPassword || null,
    sessionSecret: config.sessionSecret || null,
    port,
    host: config.host || '127.0.0.1',
    dataDir: path.resolve(config.dataDir),
    publicUrl,
    publicUrlExplicit,
    contentUrl,
    contentOrigin,
    trustProxy: config.trustProxy === true,
    maxFileMb,
    maxPublishMb,
    maxFiles,
    contentTokenTtlHours: ttlHours,
    dbMaxKb,
    log: config.log === undefined ? true : config.log,
    ...deriveKeys(config),
    pageCsp: pageCsp(contentOrigin),
    rateLimits: resolveRateLimits(config.rateLimits),
    limits: {
      fileBytes: Math.floor(maxFileMb * MIB),
      publishBytes: Math.floor(maxPublishMb * MIB),
      publishBodyBytes: (Math.ceil(maxPublishMb * 1.4) + 1) * MIB,
      bodyBytes: MIB,
      loginBodyBytes: 4 * 1024,
      dbBodyBytes: 96 * 1024,
      files: maxFiles,
      contentTtlSec: Math.max(1, Math.round(ttlHours * 3600)),
      dbBytes: Math.floor(dbMaxKb * 1024),
      docBytes: 64 * 1024,
      collections: 100,
      docsPerCollection: 10000,
    },
  };
}
