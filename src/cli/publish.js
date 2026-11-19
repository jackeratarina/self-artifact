// Publish logic shared by `self-artifact publish` and the MCP `publish_artifact` tool.
//
// Single-file mode: an .html/.htm file is uploaded as the entry `index.html`, plus optional
// extra files; updates use mode "merge" (supporting files of earlier publishes are kept).
// Directory mode: every regular file under the directory (skipping dotfiles, dot-dirs,
// node_modules and symlinks) with its POSIX relative path; updates use mode "replace".
// Republish memory: "<server>|<absolute source path>" → { id, updatedAt } in published.json.
// Protected local paths (the config dir, system dirs, anything hidden such as ~/.ssh or .env)
// are refused as sources, also through symlinks — see guard.js.

import fsp from 'node:fs/promises';
import path from 'node:path';
import { UsageError } from './args.js';
import { ApiError } from './client.js';
import { memoryKey, configDir as defaultConfigDir } from './config.js';
import { validatePublishedPath } from './refs.js';
import { configDirs, lexicalReason, protectedPathReason } from './guard.js';

/** Problems with the local files to publish (missing file, wrong type, missing entry …). */
export class PublishInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PublishInputError';
    this.code = 'bad_input';
  }
}

/**
 * Path-absolute src/href values ("/style.css") in an HTML page: they resolve against the server
 * root instead of the artifact, so they break. Returns up to `max` distinct values.
 */
export function findAbsoluteRefs(html, max = 3) {
  const found = new Set();
  const re = /\b(?:src|href)\s*=\s*["']?(\/(?!\/)[^"'\s>]*)/gi;
  let m;
  while ((m = re.exec(html)) && found.size < max) found.add(m[1]);
  return [...found];
}

/** Parse a `--file <published>=<source>` value → { published, source }. */
export function parseFileSpec(spec) {
  const s = String(spec);
  const eq = s.indexOf('=');
  if (eq <= 0 || eq === s.length - 1) {
    throw new UsageError(`--file expects <published path>=<local file> (got "${s}")`);
  }
  return { published: s.slice(0, eq), source: s.slice(eq + 1) };
}

async function statOrNull(p) {
  try {
    return await fsp.stat(p);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw err;
  }
}

async function walkDirectory(root, warnings, protectedDirs) {
  const files = [];
  async function visit(dir, rel) {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const d of entries) {
      if (d.name.startsWith('.') || d.name === 'node_modules') continue;
      const abs = path.join(dir, d.name);
      const relPath = rel ? `${rel}/${d.name}` : d.name;
      // e.g. publishing "/" (contains /etc) or a directory that contains the config dir
      const reason = lexicalReason(abs, protectedDirs);
      if (reason) throw new PublishInputError(`refusing to publish ${root}: it contains ${abs} and ${reason}`);
      if (d.isSymbolicLink()) {
        warnings.push(`skipped symlink ${relPath} (symlinks are not followed)`);
      } else if (d.isDirectory()) {
        await visit(abs, relPath);
      } else if (d.isFile()) {
        files.push({ path: relPath, abs });
      }
    }
  }
  await visit(root, '');
  return files;
}

/** Throw when a local source must not be published (config dir, system dir, hidden path). */
async function assertPublishable(abs, configDir) {
  const reason = await protectedPathReason(abs, { configDir });
  if (reason) throw new PublishInputError(`refusing to publish ${abs}: ${reason}`);
}

/**
 * Work out what to upload.
 * @param {{ source: string, files?: {published: string, source: string}[], entry?: string,
 *           cwd?: string, configDir?: string }} o  configDir: the self-artifact config dir (never published)
 * @returns {Promise<{ mode: 'file'|'dir', sourcePath: string, entry: string,
 *   files: {path: string, abs: string}[], fallbackTitle: string, warnings: string[] }>}
 */
export async function collectPublishFiles({ source, files = [], entry, cwd = process.cwd(), configDir = defaultConfigDir() }) {
  if (typeof source !== 'string' || !source.trim()) throw new UsageError('missing the file or directory to publish');
  const sourcePath = path.resolve(cwd, source);
  await assertPublishable(sourcePath, configDir);
  const st = await statOrNull(sourcePath);
  if (!st) throw new PublishInputError(`no such file or directory: ${sourcePath}`);
  const warnings = [];

  if (st.isDirectory()) {
    if (files.length) {
      throw new UsageError('extra files only apply to single-file publishes — put them inside the directory instead');
    }
    const entryPath = entry ?? 'index.html';
    const problem = validatePublishedPath(entryPath);
    if (problem) throw new UsageError(`invalid entry "${entryPath}": path ${problem}`);
    const list = await walkDirectory(sourcePath, warnings, await configDirs(configDir));
    if (!list.length) throw new PublishInputError(`no files to publish in ${sourcePath} (dotfiles and node_modules are skipped)`);
    for (const f of list) {
      const bad = validatePublishedPath(f.path);
      if (bad) throw new PublishInputError(`cannot publish ${path.join(sourcePath, f.path)}: its path ${bad}`);
    }
    if (!list.some((f) => f.path === entryPath)) {
      throw new PublishInputError(`entry file ${entryPath} not found in ${sourcePath}${entry === undefined ? ' (choose another entry with --entry)' : ''}`);
    }
    return { mode: 'dir', sourcePath, entry: entryPath, files: list, fallbackTitle: path.basename(sourcePath), warnings };
  }

  if (!st.isFile()) throw new PublishInputError(`${sourcePath} is not a regular file or directory`);
  if (!/\.html?$/i.test(sourcePath)) {
    throw new PublishInputError(`${sourcePath} is not an .html/.htm file — publish an HTML page or a directory containing index.html`);
  }
  if (entry !== undefined && entry !== 'index.html') {
    throw new UsageError('--entry only applies to directory publishes (a single file is always published as index.html)');
  }
  const list = [{ path: 'index.html', abs: sourcePath }];
  const seen = new Set(['index.html']);
  for (const extra of files) {
    const published = String(extra.published ?? '');
    const bad = validatePublishedPath(published);
    if (bad) throw new UsageError(`invalid published path "${published}": path ${bad}`);
    if (seen.has(published)) {
      throw new UsageError(published === 'index.html'
        ? 'the published path "index.html" is the page itself — pick another name for the extra file'
        : `duplicate published path "${published}"`);
    }
    seen.add(published);
    const abs = path.resolve(cwd, String(extra.source ?? ''));
    await assertPublishable(abs, configDir);
    const xs = await statOrNull(abs);
    if (!xs) throw new PublishInputError(`no such file: ${abs} (for ${published})`);
    if (!xs.isFile()) throw new PublishInputError(`${abs} is not a regular file (for ${published})`);
    list.push({ path: published, abs });
  }
  return { mode: 'file', sourcePath, entry: 'index.html', files: list, fallbackTitle: path.parse(sourcePath).name, warnings };
}

/**
 * Publish (create or update) an artifact from local files.
 *
 * @param {{ client: object, server: string, memory: object }} ctx  from loadContext()
 * @param {object} o
 * @param {string} o.source                 .html/.htm file or directory
 * @param {{published: string, source: string}[]} [o.files]  extra files (single-file mode)
 * @param {string} [o.entry]                entry path in directory mode (default index.html)
 * @param {string} [o.title] @param {string} [o.description] @param {string} [o.icon] @param {string} [o.label]
 * @param {'private'|'link'} [o.visibility] only sent when given
 * @param {string} [o.id]                   update this artifact explicitly (404 → error)
 * @param {boolean} [o.new]                 always create a new artifact
 * @param {boolean} [o.db]                  true → capabilities: { db: true }
 * @param {number} [o.baseVersion]          PUT conflict check
 * @param {string} [o.cwd]                  base for relative paths
 * @returns {Promise<{ result: object, action: 'created'|'updated'|'recreated', previousId?: string,
 *   id: string, url: string, version: number, visibility: string, title: string,
 *   sourcePath: string, mode: 'file'|'dir', entry: string, uploaded: string[], files: string[],
 *   warnings: string[] }>}  files = paths in the new version; uploaded = paths sent in this request
 */
export async function publishArtifact(ctx, o) {
  const { client, server, memory } = ctx;
  if (o.new && o.id) throw new UsageError('use either an explicit artifact id or "new", not both');
  if (o.visibility !== undefined && o.visibility !== 'private' && o.visibility !== 'link') {
    throw new UsageError(`visibility must be "private" or "link" (got "${o.visibility}")`);
  }
  const plan = await collectPublishFiles({
    source: o.source, files: o.files || [], entry: o.entry, cwd: o.cwd, configDir: ctx.settings?.dir ?? defaultConfigDir(),
  });
  const warnings = [...plan.warnings];

  const uploads = [];
  for (const f of plan.files) {
    const bytes = await fsp.readFile(f.abs);
    if (f.path === plan.entry && /\.html?$/i.test(f.path)) {
      const refs = findAbsoluteRefs(bytes.subarray(0, 512 * 1024).toString('utf8'));
      if (refs.length) {
        warnings.push(`${f.path} references ${refs.join(', ')} — artifact pages must use relative paths (e.g. "${refs[0].slice(1) || 'index.html'}"), path-absolute URLs will not load`);
      }
    }
    uploads.push({ path: f.path, content: bytes.toString('base64'), encoding: 'base64' });
  }
  const body = { fallbackTitle: plan.fallbackTitle, entry: plan.entry, files: uploads };
  for (const key of ['title', 'description', 'icon', 'label', 'visibility']) {
    if (o[key] !== undefined && o[key] !== null) body[key] = o[key];
  }
  if (o.db === true) body.capabilities = { db: true };

  const key = memoryKey(server, plan.sourcePath);
  let targetId = null;
  const explicit = Boolean(o.id);
  if (explicit) targetId = o.id;
  else if (!o.new) targetId = memory.get(key)?.id || null;

  let result;
  let action;
  let previousId;
  if (targetId) {
    const putBody = { ...body, mode: plan.mode === 'dir' ? 'replace' : 'merge' };
    if (o.baseVersion !== undefined) putBody.baseVersion = o.baseVersion;
    try {
      result = await client.updateArtifact(targetId, putBody);
      action = 'updated';
    } catch (err) {
      if (!(err instanceof ApiError) || err.status !== 404) throw err;
      if (explicit || o.baseVersion !== undefined) {
        throw new ApiError(`artifact ${targetId} not found on ${server}`, { status: 404, code: 'not_found' });
      }
      // The remembered artifact was deleted on the server: start a new one.
      previousId = targetId;
      result = await client.createArtifact(body);
      action = 'recreated';
    }
  } else {
    if (o.baseVersion !== undefined) {
      throw new UsageError('a base version needs an existing artifact (pass its id, or republish a path published before)');
    }
    result = await client.createArtifact(body);
    action = 'created';
  }

  const artifact = result?.artifact;
  if (!artifact || typeof artifact.id !== 'string') {
    throw new ApiError(`unexpected publish response from ${server}`, { code: 'bad_response' });
  }
  try {
    memory.set(key, { id: artifact.id, updatedAt: artifact.updatedAt || new Date().toISOString() });
  } catch (err) {
    warnings.push(`published, but could not save the republish memory (${err.message}); the next publish of this path will create a new artifact`);
  }
  const version = result.version ?? artifact.latest;
  const uploaded = plan.files.map((f) => f.path);
  const versionInfo = Array.isArray(artifact.versions) ? artifact.versions.find((v) => v.version === version) : null;
  return {
    result,
    action,
    previousId,
    id: artifact.id,
    url: result.url || artifact.url,
    version,
    visibility: artifact.visibility,
    title: artifact.title,
    sourcePath: plan.sourcePath,
    mode: plan.mode,
    entry: versionInfo?.entry || plan.entry,
    uploaded,
    // Files of the new version (a merge keeps files uploaded earlier).
    files: Array.isArray(versionInfo?.files) ? versionInfo.files.map((f) => f.path) : uploaded,
    warnings,
  };
}
