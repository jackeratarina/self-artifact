// Local paths that must never be published (read and uploaded) or downloaded into (written):
// the self-artifact config directory (it holds the login token), system directories, and
// anything inside a hidden ("."-prefixed) file or directory — that is where credentials and
// settings live (.ssh, .aws, .config, .env, .git …). Both the path as given and its realpath
// are checked, so a symlink can't smuggle a protected file in under an innocent name.

import fsp from 'node:fs/promises';
import path from 'node:path';

const SYSTEM_DIRS = ['/proc', '/sys', '/dev', '/etc', '/run', '/var/run', '/private/etc', '/private/var/run'];
const CASE_INSENSITIVE = process.platform === 'win32' || process.platform === 'darwin';
const fold = (p) => (CASE_INSENSITIVE ? p.toLowerCase() : p);

/** True when `p` is `dir` or inside it (both resolved; case-insensitive on macOS/Windows). */
export function isInside(dir, p) {
  const d = fold(path.resolve(dir));
  const x = fold(path.resolve(p));
  return x === d || x.startsWith(d.endsWith(path.sep) ? d : d + path.sep);
}

async function realpathOrNull(p) {
  try {
    return await fsp.realpath(p);
  } catch {
    return null;
  }
}

/** realpath of the nearest existing ancestor, with the missing tail appended. */
async function realpathOfPossiblyMissing(abs) {
  let current = abs;
  const tail = [];
  for (;;) {
    const real = await realpathOrNull(current);
    if (real) return tail.length ? path.join(real, ...tail.reverse()) : real;
    const parent = path.dirname(current);
    if (parent === current) return abs;
    tail.push(path.basename(current));
    current = parent;
  }
}

/** The config dir as given and as resolved (for isInside checks). */
export async function configDirs(configDir) {
  if (!configDir) return [];
  const dirs = [path.resolve(configDir)];
  const real = await realpathOrNull(configDir);
  if (real && real !== dirs[0]) dirs.push(real);
  return dirs;
}

/** Why an absolute path is protected, judged by its spelling alone; null when it isn't. */
export function lexicalReason(abs, protectedDirs = []) {
  for (const dir of protectedDirs) {
    if (isInside(dir, abs)) return 'it is inside the self-artifact config directory, which holds the login token';
  }
  if (process.platform !== 'win32') {
    for (const dir of SYSTEM_DIRS) if (isInside(dir, abs)) return `it is under ${dir} (system files)`;
  }
  const hidden = abs.split(/[\\/]+/).find((segment) => segment.startsWith('.'));
  if (hidden) {
    return `its path contains the hidden segment "${hidden}" (dotfiles and dot-directories such as .ssh, .config, .env and .git hold credentials and settings)`;
  }
  return null;
}

/**
 * Why a local path must not be published or written into, or null when it is fine.
 * @param {string} p path (resolved against the cwd when relative)
 * @param {{ configDir?: string }} [options] the self-artifact config directory
 */
export async function protectedPathReason(p, { configDir } = {}) {
  const abs = path.resolve(p);
  const dirs = await configDirs(configDir);
  const reason = lexicalReason(abs, dirs);
  if (reason) return reason;
  const real = await realpathOfPossiblyMissing(abs);
  if (fold(real) !== fold(abs)) {
    const realReason = lexicalReason(real, dirs);
    if (realReason) return `it resolves to ${real} and ${realReason}`;
  }
  return null;
}
