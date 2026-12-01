// Identifiers, path validation and small formatting helpers shared by the CLI and MCP server.

export const ARTIFACT_ID_RE = /^[a-z0-9]{24}$/;
export const DB_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
/** JSON Schema pattern for db names: DB_NAME_RE minus "." and "..". */
export const DB_NAME_PATTERN = '^(?!\\.\\.?$)[A-Za-z0-9_.-]{1,64}$';

/**
 * Collection name / doc id, as the server accepts them. "." and ".." are rejected too: URL
 * normalisation would turn ".../db/votes/." into ".../db/votes" (the whole collection).
 */
export const isDbName = (name) => typeof name === 'string' && DB_NAME_RE.test(name) && name !== '.' && name !== '..';

/**
 * Extract an artifact id from a bare id or any URL/path containing `/a/<id>` or `/c/<id>/`.
 * @returns {string|null}
 */
export function parseArtifactRef(input) {
  const s = String(input ?? '').trim();
  if (ARTIFACT_ID_RE.test(s)) return s;
  const m = s.match(/\/a\/([a-z0-9]{24})(?=$|[/?#])/) || s.match(/\/c\/([a-z0-9]{24})\//);
  return m ? m[1] : null;
}

/**
 * Tokens are printable ASCII without spaces (0x21–0x7E). Anything else (a CR/LF from a token
 * file, a second line, NUL) would be rejected by fetch with an error that quotes the header.
 */
export const isValidToken = (token) => typeof token === 'string' && /^[\x21-\x7e]+$/.test(token);
export const TOKEN_RULE = 'a token may only contain printable ASCII characters without spaces — check for a stray newline, a second line or a pasted space';

/**
 * The viewer URL to show or open for an artifact: the http(s) origin of `raw` (normally the
 * server's `url` field) + "/a/<id>", rebuilt from validated parts. null for anything else
 * (other schemes, credentials, unparsable values).
 */
export function viewerUrl(raw, id) {
  if (!ARTIFACT_ID_RE.test(String(id))) return null;
  let u;
  try {
    u = new URL(String(raw));
  } catch {
    return null;
  }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return null;
  return `${u.origin}/a/${id}`;
}

/**
 * Validate a published file path with the server's rules (SPEC "Identifiers and validation").
 * @returns {string|null} a description of the problem, or null when the path is valid
 */
export function validatePublishedPath(p) {
  if (typeof p !== 'string' || p.length === 0) return 'must not be empty';
  if (p.length > 512) return 'must be at most 512 characters';
  if (p.startsWith('/')) return 'must be relative (no leading "/")';
  if (p.includes('\\')) return 'must use "/" as separator (no "\\")';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(p)) return 'must not contain control characters';
  const segments = p.split('/');
  if (segments.includes('')) return 'must not contain empty segments ("//" or a trailing "/")';
  if (segments.some((s) => s === '.' || s === '..')) return 'must not contain "." or ".." segments';
  if (p === '_sa' || p.startsWith('_sa/')) return 'must not use the reserved "_sa" prefix';
  return null;
}

// Windows device names, also with an extension ("nul.txt") or trailing spaces ("CON .x").
const WINDOWS_DEVICE_RE = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)\s*(?:\.|$)/i;

/**
 * Stricter check for a server-provided path that is about to be written to the local disk:
 * the published-path rules plus no hidden ("."-prefixed) segments (.git/hooks, .ssh …), no
 * names Windows can't store or treats specially (":" alternate data streams, trailing dot or
 * space, device names, "~N" 8.3 short names, <>"|?*) and no invisible C1 / bidi characters.
 * @returns {string|null} the problem, or null when the path is safe to create
 */
export function localPathProblem(p) {
  const base = validatePublishedPath(p);
  if (base) return base;
  if (/[\u0080-\u009f‪-‮⁦-⁩]/.test(p)) return 'contains invisible control characters';
  for (const seg of p.split('/')) {
    if (seg.startsWith('.')) return `has a hidden segment "${seg}"`;
    if (/[<>:"|?*]/.test(seg)) return 'contains a character that file names can\'t use (<>:"|?*)';
    if (/[. ]$/.test(seg)) return `has a segment ending in "." or " " ("${seg}")`;
    if (WINDOWS_DEVICE_RE.test(seg)) return `uses the reserved device name "${seg}"`;
    if (/~\d/.test(seg)) return `looks like a Windows short (8.3) name ("${seg}")`;
  }
  return null;
}

/**
 * File name of a version's zip: "<slug>-v<N>.zip", the slug made from the title the way the
 * server names the download (src/server/zip.js slugify): accents stripped, "đ" → "d", lowercase,
 * every other run of characters one "-", at most 60 characters, "artifact" when nothing is left.
 */
export function zipFileName(title, version) {
  const slug = String(title ?? '').normalize('NFD').replace(/\p{M}/gu, '').replace(/[đĐ]/g, 'd')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    .slice(0, 60).replace(/-+$/, '');
  return `${slug || 'artifact'}-v${version}.zip`;
}

/** True when a content type is textual (safe to print / decode as UTF-8). */
export function isTextType(type) {
  const t = String(type || '').toLowerCase().split(';')[0].trim();
  return t.startsWith('text/') || t === 'application/json' || t === 'application/javascript' ||
    t === 'application/xml' || t === 'image/svg+xml' || t.endsWith('+json') || t.endsWith('+xml');
}

export function formatBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  if (v < 1024 * 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB`;
  return `${(v / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

/** `2026-11-19 03:05` in local time; falls back to the raw value when unparsable. */
export function formatDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso ?? '');
  const pad = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
