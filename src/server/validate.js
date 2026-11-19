// Identifier / path / metadata validation and random id generation.
import crypto from 'node:crypto';
import { badRequest } from './http.js';

export const ID_RE = /^[a-z0-9]{24}$/;
export const NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/; // db collection names and doc ids
export const VERSION_RE = /^[1-9][0-9]{0,8}$/;
export const SHA256_RE = /^[a-f0-9]{64}$/;
export const VISIBILITIES = new Set(['private', 'link']);

export const LIMITS = { title: 200, description: 1000, icon: 40, label: 60 };

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

/** Cryptographically random [a-z0-9]{len} without modulo bias. */
export function randomId(len = 24) {
  let out = '';
  while (out.length < len) {
    for (const b of crypto.randomBytes(len + 8)) {
      if (b >= 252) continue; // 252 = 36 * 7
      out += ALPHABET[b % 36];
      if (out.length === len) break;
    }
  }
  return out;
}

export function isValidId(id) {
  return typeof id === 'string' && ID_RE.test(id);
}

/** db collection / doc id. "." and ".." are rejected too: URL normalisation makes them unreachable. */
export function isValidName(name) {
  return typeof name === 'string' && NAME_RE.test(name) && name !== '.' && name !== '..';
}

// C1 controls (U+0080–U+009F, e.g. CSI) and bidi embedding/override/isolate controls.
const PATH_UNSAFE_RE = /[\u0080-\u009f\u202a-\u202e\u2066-\u2069]/;

/**
 * Returns an error message for an invalid published file path, or null when valid.
 * New uploads are strict. `lenient` (used for paths already stored in meta.json and for
 * `remove` entries) skips the newer dot-file and C1/bidi rules so legacy data stays usable.
 */
export function pathError(p, { lenient = false } = {}) {
  if (typeof p !== 'string') return 'path must be a string';
  if (p.length < 1 || p.length > 512) return 'path must be 1..512 characters';
  if (p.startsWith('/')) return 'path must not start with "/"';
  if (p.includes('\\')) return 'path must not contain "\\"';
  if (/[\u0000-\u001f\u007f]/.test(p)) return 'path must not contain control characters';
  if (!lenient && PATH_UNSAFE_RE.test(p)) return 'path must not contain C1 control or bidirectional-override characters';
  if (!p.isWellFormed()) return 'path must be valid Unicode';
  for (const seg of p.split('/')) {
    if (seg === '') return 'path must not contain empty segments (leading, trailing or double "/")';
    if (seg === '.' || seg === '..') return 'path must not contain "." or ".." segments';
    if (!lenient && seg.startsWith('.')) {
      return 'path segments must not start with "." (dot-files and dot-directories such as .git, .env or .well-known are not allowed)';
    }
  }
  if (p === '_sa' || p.startsWith('_sa/')) return 'paths under "_sa/" are reserved';
  return null;
}

export function assertPath(p, where = 'path', opts) {
  const err = pathError(p, opts);
  if (err) throw badRequest(`${where}: ${err}${typeof p === 'string' ? ` (${JSON.stringify(p.slice(0, 80))})` : ''}`);
  return p;
}

export function codePoints(s) {
  let n = 0;
  for (const _ of s) n++; // eslint-disable-line no-unused-vars
  return n;
}

export function truncate(s, max) {
  return codePoints(s) <= max ? s : Array.from(s).slice(0, max).join('');
}

/**
 * Optional metadata string: undefined/null → undefined; must be a string; trimmed; empty →
 * undefined; longer than max → 400 (or truncated with { truncate: true }).
 */
// Whitespace controls become a space; other C0, DEL, C1 and bidi override/isolate controls are
// removed, so stored metadata can never carry terminal escapes or spoof text direction.
const TEXT_WS_RE = /[\t\n\v\f\r]/g;
const TEXT_UNSAFE_RE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

export function cleanText(s) {
  return s.replace(TEXT_WS_RE, ' ').replace(TEXT_UNSAFE_RE, '');
}

export function optionalString(value, name, max, { truncate: cut = false } = {}) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw badRequest(`${name} must be a string`);
  const s = cleanText(value).trim();
  if (s === '') return undefined;
  if (codePoints(s) > max) {
    if (cut) return truncate(s, max);
    throw badRequest(`${name} must be at most ${max} characters`);
  }
  return s;
}

export function optionalVisibility(value) {
  if (value === undefined || value === null) return undefined;
  if (!VISIBILITIES.has(value)) throw badRequest('visibility must be "private" or "link"');
  return value;
}

export function optionalCapabilities(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw badRequest('capabilities must be an object');
  const out = {};
  for (const [key, v] of Object.entries(value)) {
    if (key !== 'db') throw badRequest(`unknown capability: ${key}`);
    if (typeof v !== 'boolean') throw badRequest('capabilities.db must be a boolean');
    out.db = v;
  }
  return out;
}

export function rejectUnknownKeys(obj, allowed, where = 'body') {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw badRequest(`unknown field in ${where}: ${key}`);
  }
}

/** Strict base64 / base64url decoding (whitespace allowed). Returns null when malformed. */
export function decodeBase64(s) {
  const clean = /[\s]/.test(s) ? s.replace(/\s+/g, '') : s;
  if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(clean)) return null;
  const unpadded = clean.replace(/=+$/, '');
  if (unpadded.length % 4 === 1) return null;
  if (clean.length !== unpadded.length && clean.length % 4 !== 0) return null;
  return Buffer.from(clean, 'base64');
}
