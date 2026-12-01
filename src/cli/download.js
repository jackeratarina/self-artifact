// Reading artifact files (shared by `self-artifact read` and the MCP `read_artifact` tool) and
// saving downloads (`self-artifact export`).
//
// Downloads treat both the server (file names) and the local tree (symlinks, hard links,
// existing files) as untrusted: every path is checked before anything is written, existing
// files are only replaced when asked, and files are written to a fresh temp file and renamed
// into place, so a symlink or hard link at the target is replaced, never written through.

import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ApiError } from './client.js';
import { localPathProblem } from './refs.js';

/** Pick a version from an ArtifactDetail (default: latest). */
export function pickVersion(detail, version) {
  const versions = Array.isArray(detail?.versions) ? detail.versions : [];
  const wanted = version ?? detail?.latest ?? versions.at(-1)?.version;
  const found = versions.find((v) => v.version === wanted);
  if (!found) {
    throw new ApiError(`artifact ${detail?.id} has no version ${wanted}${detail?.latest ? ` (latest is v${detail.latest})` : ''}`, { status: 404, code: 'not_found' });
  }
  return found;
}

/** Find one file of a version (default: its entry). */
export function pickFile(detail, versionInfo, filePath) {
  const wanted = filePath ?? versionInfo.entry ?? 'index.html';
  const files = Array.isArray(versionInfo.files) ? versionInfo.files : [];
  const found = files.find((f) => f.path === wanted);
  if (!found) {
    const names = files.map((f) => f.path).slice(0, 20).join(', ');
    throw new ApiError(`v${versionInfo.version} of artifact ${detail.id} has no file "${wanted}"${names ? ` (files: ${names}${files.length > 20 ? ', …' : ''})` : ''}`, { status: 404, code: 'not_found' });
  }
  return found;
}

/**
 * Where a server-provided path would be written inside `root`, or null when it is not a safe
 * local path (see localPathProblem) or would escape `root`.
 */
export function safeTarget(root, relPath) {
  if (localPathProblem(relPath)) return null;
  const target = path.resolve(root, ...relPath.split('/'));
  const rel = path.relative(root, target);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return target;
}

const lstatOrNull = (p) => fsp.lstat(p).catch((err) => {
  if (err.code === 'ENOENT') return null;
  throw err;
});

function refusal(root, problems) {
  const shown = problems.slice(0, 5).join('; ');
  const more = problems.length > 5 ? `; … ${problems.length - 5} more` : '';
  return new Error(`refusing to download into ${root} (nothing was written): ${shown}${more}`);
}

/** Create `dir` (inside realRoot) one level at a time; every level must be a real directory. */
async function mkdirInside(realRoot, root, dir) {
  const rel = path.relative(root, dir);
  let current = root;
  for (const segment of rel ? rel.split(path.sep) : []) {
    current = path.join(current, segment);
    try {
      await fsp.mkdir(current);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    const st = await fsp.lstat(current);
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`refusing to write into ${current}: it is not a plain directory`);
  }
  const real = await fsp.realpath(dir);
  if (real !== realRoot && !real.startsWith(realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep)) {
    throw new Error(`refusing to write into ${dir}: it resolves outside ${root}`);
  }
}

/** A new temp file name in the target's directory (created with O_EXCL, so nothing is followed). */
const tempFor = (target) => path.join(path.dirname(target), `.sa-${crypto.randomBytes(8).toString('hex')}.tmp`);

/**
 * Move a finished temp file to `target` by rename, which replaces a link instead of writing
 * through it. Without `overwrite`, link() moves it into place only if nothing exists there.
 */
async function moveIntoPlace(tmp, target, overwrite, hint) {
  if (overwrite) {
    await fsp.rename(tmp, target);
    return;
  }
  try {
    await fsp.link(tmp, target); // atomic "create unless it exists"
  } catch (err) {
    if (err.code === 'EEXIST') throw new Error(`refusing to replace ${target}: it already exists (${hint})`);
    if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EMLINK'].includes(err.code)) throw err;
    // No hard links on this filesystem: check, then rename.
    if (await lstatOrNull(target)) throw new Error(`refusing to replace ${target}: it already exists (${hint})`);
    await fsp.rename(tmp, target);
    return;
  }
  await fsp.unlink(tmp);
}

/** Write via a new temp file + moveIntoPlace (never through an existing link). */
async function writeFresh(target, bytes, overwrite, hint) {
  const tmp = tempFor(target);
  await fsp.writeFile(tmp, bytes, { flag: 'wx' }); // O_EXCL: fails rather than follow anything
  try {
    await moveIntoPlace(tmp, target, overwrite, hint);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Save a streamed download as `target`: fill(write) hands the chunks to write(chunk) (await
 * each), which appends them to a new temp file next to `target`; only a complete download is
 * moved into place (moveIntoPlace), so a failed one leaves nothing behind. Refused before fill()
 * runs when the directory is missing, or `target` is a directory or exists (unless `overwrite`).
 * @returns {Promise<number>} the number of bytes saved
 */
export async function saveStreamed(target, { overwrite = false, hint = 'pass --force to replace it' }, fill) {
  const dir = path.dirname(target);
  const dirStat = await fsp.stat(dir).catch(() => null);
  if (!dirStat?.isDirectory()) {
    throw new Error(`refusing to write ${target}: ${dir} ${dirStat ? 'is not a directory' : 'does not exist'}`);
  }
  const existing = await lstatOrNull(target);
  if (existing?.isDirectory()) throw new Error(`refusing to replace ${target}: it is a directory`);
  if (existing && !overwrite) throw new Error(`refusing to replace ${target}: it already exists (${hint})`);
  const tmp = tempFor(target);
  const fh = await fsp.open(tmp, 'wx');
  let size = 0;
  try {
    try {
      await fill(async (chunk) => {
        for (let done = 0; done < chunk.byteLength;) done += (await fh.write(chunk, done)).bytesWritten;
        size += chunk.byteLength;
      });
    } finally {
      await fh.close();
    }
    await moveIntoPlace(tmp, target, overwrite, hint);
    return size;
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Download the files of one version into outDir (creating subdirectories).
 *
 * Before anything is written, every path is checked: server names must pass localPathProblem
 * (no hidden segments, no Windows-reserved names …) and must not clash (also case-insensitively,
 * or as file vs directory); directories on the way must be real directories (no symlinks); and
 * existing files are refused unless `overwrite`. Files are then written fresh (temp + rename).
 *
 * @param {object} client
 * @param {object} detail ArtifactDetail
 * @param {{ version?: number, path?: string, outDir: string, overwrite?: boolean, overwriteHint?: string }} o
 *   path: only this file. overwriteHint: how to allow overwriting, for error messages.
 * @returns {Promise<{ version: number, outDir: string, files: {path: string, size: number, target: string}[] }>}
 */
export async function downloadVersion(client, detail, { version, path: only, outDir, overwrite = false, overwriteHint = 'pass --force to replace existing files' }) {
  const v = pickVersion(detail, version);
  const files = only !== undefined ? [pickFile(detail, v, only)] : (Array.isArray(v.files) ? v.files : []);
  const root = path.resolve(outDir);

  // 1. Names (no filesystem access yet).
  const problems = [];
  const planned = [];
  const seen = new Map(); // lower-cased path → path
  for (const f of files) {
    const rel = String(f?.path ?? '');
    const problem = localPathProblem(rel);
    const target = problem ? null : safeTarget(root, rel);
    if (!target) {
      problems.push(`"${rel}" ${problem || 'would escape the directory'}`);
      continue;
    }
    const key = rel.toLowerCase();
    if (seen.has(key)) {
      problems.push(`"${rel}" clashes with "${seen.get(key)}"`);
      continue;
    }
    seen.set(key, rel);
    planned.push({ rel, target });
  }
  const dirKeys = new Set();
  for (const { rel } of planned) {
    const segments = rel.split('/');
    for (let i = 1; i < segments.length; i++) dirKeys.add(segments.slice(0, i).join('/').toLowerCase());
  }
  for (const { rel } of planned) if (dirKeys.has(rel.toLowerCase())) problems.push(`"${rel}" is both a file and a directory`);
  if (problems.length) throw refusal(root, problems);

  // 2. The local tree.
  const rootStat = await fsp.stat(root).catch((err) => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (rootStat && !rootStat.isDirectory()) throw new Error(`refusing to download into ${root}: it is not a directory`);
  for (const item of planned) {
    const segments = item.rel.split('/');
    let current = root;
    let blocked = false;
    for (let i = 0; i < segments.length - 1 && !blocked; i++) {
      current = path.join(current, segments[i]);
      const st = await lstatOrNull(current);
      if (!st) break; // created later; nothing below it can exist
      if (st.isSymbolicLink()) {
        problems.push(`"${item.rel}": ${current} is a symlink`);
        blocked = true;
      } else if (!st.isDirectory()) {
        problems.push(`"${item.rel}": ${current} exists and is not a directory`);
        blocked = true;
      }
    }
    if (blocked) continue;
    const existing = await lstatOrNull(item.target);
    if (existing?.isDirectory()) problems.push(`"${item.rel}": ${item.target} is a directory`);
    else if (existing && !overwrite) problems.push(`"${item.rel}": ${item.target} already exists (${overwriteHint})`);
  }
  if (problems.length) throw refusal(root, problems);

  // 3. Write.
  if (!rootStat) await fsp.mkdir(root, { recursive: true });
  const realRoot = await fsp.realpath(root);
  const written = [];
  for (const item of planned) {
    await mkdirInside(realRoot, root, path.dirname(item.target));
    const bytes = await client.downloadFile(detail.id, item.rel, { version: v.version });
    await writeFresh(item.target, bytes, overwrite, overwriteHint);
    written.push({ path: item.rel, size: bytes.length, target: item.target });
  }
  return { version: v.version, outDir: root, files: written };
}
