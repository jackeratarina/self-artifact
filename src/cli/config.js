// Config directory, saved login (config.json) and republish memory (published.json).
//
// Config dir: $SELF_ARTIFACT_CONFIG_DIR || $XDG_CONFIG_HOME/self-artifact || ~/.config/self-artifact
// Files are written atomically with mode 0600; the directory is kept at 0700.
// Env SELF_ARTIFACT_URL / SELF_ARTIFACT_TOKEN override the saved values.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { UsageError } from './args.js';
import { isValidToken, TOKEN_RULE } from './refs.js';
import { safeLine } from './text.js';

export const CONFIG_FILE = 'config.json';
export const MEMORY_FILE = 'published.json';

export class ConfigError extends Error {
  constructor(message, code = 'not_configured') {
    super(message);
    this.name = 'ConfigError';
    this.code = code;
  }
}

export function configDir(env = process.env) {
  if (env.SELF_ARTIFACT_CONFIG_DIR) return path.resolve(env.SELF_ARTIFACT_CONFIG_DIR);
  // XDG: relative values are invalid and must be ignored.
  if (env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME)) {
    return path.join(env.XDG_CONFIG_HOME, 'self-artifact');
  }
  return path.join(os.homedir(), '.config', 'self-artifact');
}

/**
 * Normalise a server base URL: trim, require http(s), drop query/hash and trailing slashes.
 * Throws UsageError when invalid.
 */
export function normalizeServerUrl(input) {
  const s = String(input ?? '').trim();
  if (!s) throw new UsageError('the server URL is empty');
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new UsageError(`invalid server URL "${s}" (expected http://… or https://…)`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new UsageError(`the server URL must start with http:// or https:// (got "${s}")`);
  }
  if (u.username || u.password) throw new UsageError('the server URL must not contain credentials');
  return u.origin + u.pathname.replace(/\/+$/, '');
}

function ipv4IsPrivate(a, b) {
  return a === 127 || a === 10 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127); // 100.64/10: CGNAT, Tailscale
}

/**
 * True for hosts on the local machine or a private network: loopback, private / link-local /
 * CGNAT IPv4, IPv6 loopback / ULA / link-local, *.localhost, *.local (mDNS), *.internal,
 * *.lan, *.home.arpa, and single-label names (e.g. a docker compose service name).
 * @param {string} hostname as in URL#hostname
 */
export function isLocalHost(hostname) {
  let h = String(hostname).toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  if (h.includes(':')) {
    if (h === '::1') return true;
    if (/^f[cd][0-9a-f]{2}:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h)) return true; // fc00::/7, fe80::/10
    const mapped = h.match(/^::ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/);
    if (mapped?.[1]) return isLocalHost(mapped[1]);
    if (mapped) {
      const hi = parseInt(mapped[2], 16);
      return ipv4IsPrivate(hi >> 8, hi & 0xff);
    }
    return false;
  }
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  if (v4) return ipv4IsPrivate(Number(v4[1]), Number(v4[2]));
  if (h === 'localhost' || !h.includes('.')) return true;
  return /\.(?:localhost|local|internal|lan|home\.arpa)$/.test(h);
}

/** A warning for http:// servers outside the local machine / network, else null. */
export function plainHttpWarning(server) {
  let u;
  try {
    u = new URL(server);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' || isLocalHost(u.hostname)) return null;
  return `${server} uses plain http:// — the token will travel unencrypted; use https:// unless the connection is otherwise protected (VPN, SSH tunnel)`;
}

const permissionWarned = new Set();

/** Warn once (stderr) when a file holding the token can be read or changed by other users. */
function warnIfAccessibleByOthers(file) {
  if (process.platform === 'win32' || permissionWarned.has(file)) return;
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return;
  }
  const mode = st.mode & 0o777;
  if (!(mode & 0o077)) return;
  permissionWarned.add(file);
  process.stderr.write(`self-artifact: warning: ${safeLine(file)} can be read or changed by other users (mode ${mode.toString(8).padStart(4, '0')}); fix it with: chmod 600 ${safeLine(file)}\n`);
}

export function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    const st = fs.statSync(dir);
    if ((st.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
  }
}

/** Atomically write JSON with mode 0600 (temp file in the same dir, then rename). */
export function writePrivateJson(file, data) {
  const dir = path.dirname(file);
  ensurePrivateDir(dir);
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    if (process.platform !== 'win32') fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

/** Read a JSON object file; null when missing. Throws ConfigError when unreadable/invalid. */
export function readJsonObject(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new ConfigError(`cannot read ${file}: ${err.message}`, 'bad_config');
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ConfigError(`${file} is not valid JSON — fix or delete it`, 'bad_config');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ConfigError(`${file} must contain a JSON object — fix or delete it`, 'bad_config');
  }
  return value;
}

/**
 * Resolve the effective server and token.
 * The saved token is only used for the saved server: if SELF_ARTIFACT_URL points elsewhere,
 * the token must come from SELF_ARTIFACT_TOKEN (so a saved secret is never sent to another host).
 */
export function loadSettings(env = process.env) {
  const dir = configDir(env);
  const configFile = path.join(dir, CONFIG_FILE);
  const memoryFile = path.join(dir, MEMORY_FILE);
  const fileJson = readJsonObject(configFile);
  const file = fileJson || {};
  if (fileJson) warnIfAccessibleByOthers(configFile);

  let fileServer = null;
  if (typeof file.server === 'string' && file.server.trim()) {
    try {
      fileServer = normalizeServerUrl(file.server);
    } catch {
      throw new ConfigError(`${configFile}: "server" is not a valid http(s) URL — run \`self-artifact login\` again`, 'bad_config');
    }
  }
  let server = fileServer;
  let serverSource = fileServer ? 'config' : null;
  if (env.SELF_ARTIFACT_URL && env.SELF_ARTIFACT_URL.trim()) {
    try {
      server = normalizeServerUrl(env.SELF_ARTIFACT_URL);
    } catch {
      throw new ConfigError('SELF_ARTIFACT_URL is not a valid http(s) URL', 'bad_config');
    }
    serverSource = 'env';
  }

  let token = null;
  let tokenSource = null;
  let tokenNote = null;
  if (env.SELF_ARTIFACT_TOKEN && env.SELF_ARTIFACT_TOKEN.trim()) {
    token = env.SELF_ARTIFACT_TOKEN.trim();
    tokenSource = 'env';
    if (!isValidToken(token)) throw new ConfigError(`SELF_ARTIFACT_TOKEN is not usable: ${TOKEN_RULE}`, 'bad_token');
  } else if (typeof file.token === 'string' && file.token) {
    if (fileServer && server === fileServer) {
      if (!isValidToken(file.token)) {
        throw new ConfigError(`the token saved in ${configFile} is not usable (${TOKEN_RULE}) — run \`self-artifact login\` again`, 'bad_token');
      }
      token = file.token;
      tokenSource = 'config';
    } else {
      tokenNote = `the saved token belongs to ${fileServer || 'no server'}, not ${server}; set SELF_ARTIFACT_TOKEN as well`;
    }
  }
  return { dir, configFile, memoryFile, server, serverSource, token, tokenSource, tokenNote, file };
}

/** Save `{ server, token }` (keeping unknown keys of an existing config.json). */
export function saveLogin(env, { server, token }) {
  const configFile = path.join(configDir(env), CONFIG_FILE);
  let current = {};
  try {
    current = readJsonObject(configFile) || {};
  } catch { /* replace a broken file */ }
  writePrivateJson(configFile, { ...current, server, token });
  return configFile;
}

/** Remove the saved token. Returns true when there was one. */
export function forgetToken(env) {
  const configFile = path.join(configDir(env), CONFIG_FILE);
  const current = readJsonObject(configFile);
  if (!current || !('token' in current)) return false;
  delete current.token;
  writePrivateJson(configFile, current);
  return true;
}

export const memoryKey = (server, sourcePath) => `${server}|${sourcePath}`;

/**
 * Republish memory: published.json maps "<server>|<absolute source path>" → { id, updatedAt }.
 * Every call re-reads the file so the CLI and a long-running MCP server stay in sync.
 */
export function createMemory(file) {
  const readAll = () => readJsonObject(file) || {};
  return {
    file,
    get(key) {
      const entry = readAll()[key];
      return entry && typeof entry === 'object' && typeof entry.id === 'string' ? entry : null;
    },
    set(key, entry) {
      const all = readAll();
      all[key] = entry;
      writePrivateJson(file, all);
    },
    /** Drop every mapping of `server` that points at `id` (after a delete). */
    forgetId(server, id) {
      const all = readAll();
      let changed = false;
      for (const [key, entry] of Object.entries(all)) {
        if (key.startsWith(`${server}|`) && entry?.id === id) {
          delete all[key];
          changed = true;
        }
      }
      if (changed) writePrivateJson(file, all);
      return changed;
    },
  };
}
