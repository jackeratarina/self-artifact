// Publishing: PublishBody parsing (JSON or raw text/html), file-set computation, title precedence.
import crypto from 'node:crypto';
import { HttpError, badRequest, notFound, tooLarge, isPlainObject, formatBytes } from './http.js';
import {
  LIMITS, assertPath, optionalString, optionalVisibility, optionalCapabilities, rejectUnknownKeys,
  decodeBase64, truncate, cleanText,
} from './validate.js';
import { resolveContentType, isHtmlType } from './mime.js';
import { normalizePasscode, passcodeError, hashPasscode, verifyPasscode } from './passcode.js';
import { emptyCover } from './store.js';

const BODY_KEYS = new Set([
  'title', 'fallbackTitle', 'description', 'icon', 'visibility', 'label', 'entry', 'capabilities', 'files',
  'mode', 'remove', 'baseVersion',
]);
const FILE_KEYS = new Set(['path', 'content', 'encoding', 'contentType']);
const RAW_QUERY_KEYS = ['title', 'fallbackTitle', 'description', 'icon', 'visibility', 'label'];
const DEFAULT_ENTRY = 'index.html';

function metadataFields(src) {
  return {
    title: optionalString(src.title, 'title', LIMITS.title),
    fallbackTitle: optionalString(src.fallbackTitle, 'fallbackTitle', LIMITS.title, { truncate: true }),
    description: optionalString(src.description, 'description', LIMITS.description),
    icon: optionalString(src.icon, 'icon', LIMITS.icon),
    visibility: optionalVisibility(src.visibility),
    label: optionalString(src.label, 'label', LIMITS.label),
  };
}

function prepareFile(path, buf, contentType, limits) {
  if (buf.length > limits.fileBytes) {
    throw tooLarge(`file ${JSON.stringify(path)} is too large (${formatBytes(buf.length)}; limit ${formatBytes(limits.fileBytes)})`);
  }
  return {
    path,
    buffer: buf,
    size: buf.length,
    type: resolveContentType(path, contentType),
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
  };
}

/** Normalized publish input from a JSON PublishBody. */
export function parsePublishJson(body, limits) {
  if (!isPlainObject(body)) throw badRequest('request body must be a JSON object');
  rejectUnknownKeys(body, BODY_KEYS);
  const input = {
    ...metadataFields(body),
    capabilities: optionalCapabilities(body.capabilities),
    entry: body.entry === undefined || body.entry === null ? undefined : assertPath(body.entry, 'entry'),
    mode: undefined,
    remove: undefined,
    baseVersion: undefined,
    raw: false,
    files: [],
  };
  if (body.mode !== undefined && body.mode !== null) {
    if (body.mode !== 'merge' && body.mode !== 'replace') throw badRequest('mode must be "merge" or "replace"');
    input.mode = body.mode;
  }
  if (body.baseVersion !== undefined && body.baseVersion !== null) {
    if (!Number.isInteger(body.baseVersion) || body.baseVersion < 1) throw badRequest('baseVersion must be a positive integer');
    input.baseVersion = body.baseVersion;
  }
  if (body.remove !== undefined && body.remove !== null) {
    if (!Array.isArray(body.remove)) throw badRequest('remove must be an array of paths');
    // lenient: legacy dot-files published before the dot-file rule can still be removed
    input.remove = [...new Set(body.remove.map((p, i) => assertPath(p, `remove[${i}]`, { lenient: true })))];
  }
  if (body.files !== undefined && body.files !== null) {
    if (!Array.isArray(body.files)) throw badRequest('files must be an array');
    if (body.files.length > limits.files) throw badRequest(`too many files (max ${limits.files})`);
    const seen = new Set();
    let total = 0;
    body.files.forEach((f, i) => {
      if (!isPlainObject(f)) throw badRequest(`files[${i}] must be an object`);
      rejectUnknownKeys(f, FILE_KEYS, `files[${i}]`);
      const path = assertPath(f.path, `files[${i}].path`);
      if (seen.has(path)) throw badRequest(`duplicate path in files: ${JSON.stringify(path)}`);
      seen.add(path);
      const encoding = f.encoding === undefined || f.encoding === null ? 'base64' : f.encoding;
      if (encoding !== 'base64' && encoding !== 'utf8' && encoding !== 'utf-8') {
        throw badRequest(`files[${i}].encoding must be "base64" or "utf8"`);
      }
      if (typeof f.content !== 'string') throw badRequest(`files[${i}].content must be a string`);
      let buf;
      if (encoding === 'base64') {
        buf = decodeBase64(f.content);
        if (!buf) throw badRequest(`files[${i}].content is not valid base64`);
      } else {
        buf = Buffer.from(f.content, 'utf8');
      }
      total += buf.length;
      if (total > limits.publishBytes) {
        throw tooLarge(`uploaded files exceed the publish limit (${formatBytes(limits.publishBytes)})`);
      }
      input.files.push(prepareFile(path, buf, f.contentType, limits));
    });
  }
  if (input.remove && input.files.some((f) => input.remove.includes(f.path))) {
    throw badRequest('a path cannot be both uploaded and removed');
  }
  return input;
}

/** Normalized publish input from a raw text/html body (metadata in query params). */
export function parsePublishRaw(buf, query, contentType, limits) {
  const src = {};
  for (const key of RAW_QUERY_KEYS) {
    const v = query.get(key);
    if (v !== null) src[key] = v;
  }
  if (buf.length > limits.publishBytes) throw tooLarge(`upload exceeds the publish limit (${formatBytes(limits.publishBytes)})`);
  const file = prepareFile(DEFAULT_ENTRY, buf, contentType, limits);
  if (!isHtmlType(file.type)) file.type = 'text/html; charset=utf-8';
  return {
    ...metadataFields(src),
    capabilities: undefined,
    entry: undefined,
    mode: undefined,
    remove: undefined,
    baseVersion: undefined,
    raw: true,
    files: [file],
  };
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" };

/** <title> of an HTML document (first 64 KB), entities decoded, whitespace collapsed. */
export function extractTitle(buf) {
  const head = buf.subarray(0, 64 * 1024).toString('utf8');
  const m = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(head);
  if (!m) return undefined;
  const decoded = m[1].replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ENTITIES[e]);
  const text = cleanText(decoded).replace(/\s+/g, ' ').trim();
  return text ? truncate(text, LIMITS.title) : undefined;
}

function chooseTitle(input, entryFile, existing) {
  if (input.title) return input.title;
  if (entryFile && isHtmlType(entryFile.type)) {
    const t = extractTitle(entryFile.buffer);
    if (t) return t;
  }
  if (existing) return existing.title;
  return input.fallbackTitle || 'Untitled';
}

function versionRecord(number, now, input, entry, filesMap) {
  const files = [...filesMap.values()]
    .map((f) => ({ path: f.path, sha256: f.sha256, size: f.size, type: f.type }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    version: number,
    createdAt: now,
    label: input.label || '',
    entry,
    size: files.reduce((n, f) => n + f.size, 0),
    files,
  };
}

async function writeBlobs(store, id, files) {
  for (const f of files) await store.writeBlob(id, f.sha256, f.buffer);
}

/** POST /api/artifacts → { meta, version, created: true } */
export async function createArtifact({ store, settings }, input) {
  if (input.files.length === 0) throw badRequest('at least one file is required');
  const limits = settings.limits;
  const filesMap = new Map(input.files.map((f) => [f.path, f]));
  const entry = input.entry || DEFAULT_ENTRY;
  if (!filesMap.has(entry)) throw badRequest(`entry file ${JSON.stringify(entry)} is not among the files`);
  if (filesMap.size > limits.files) throw badRequest(`too many files (max ${limits.files})`);

  const id = await store.allocate();
  try {
    return await store.lock(id, async () => {
      await writeBlobs(store, id, input.files);
      const now = new Date().toISOString();
      const meta = {
        id,
        title: chooseTitle(input, filesMap.get(entry), null),
        description: input.description || '',
        icon: input.icon || '',
        visibility: input.visibility || 'private',
        capabilities: { db: input.capabilities?.db === true },
        passcode: null,
        createdAt: now,
        updatedAt: now,
        epoch: 1,
        cover: emptyCover(),
        latest: 1,
        versions: [versionRecord(1, now, input, entry, filesMap)],
      };
      await store.saveMeta(meta);
      return { meta, version: 1, created: true };
    });
  } catch (err) {
    await store.discard(id);
    throw err;
  }
}

/** PUT /api/artifacts/<id> → { meta, version, created: false } */
export async function updateArtifact({ store, settings }, id, input) {
  const limits = settings.limits;
  return store.lock(id, async () => {
    const cur = store.get(id);
    if (!cur) throw notFound('artifact not found');
    if (input.baseVersion !== undefined && cur.latest !== input.baseVersion) {
      throw new HttpError(409, 'conflict', `latest version is ${cur.latest}, not ${input.baseVersion}`);
    }
    const latest = cur.versions[cur.versions.length - 1];
    const mode = input.mode || 'merge';
    if (input.remove && mode !== 'merge') throw badRequest('remove is only allowed in merge mode');

    if (input.raw) input.files[0].path = latest.entry; // raw body = the (existing) entry file

    const filesMap = new Map();
    if (mode === 'merge') for (const f of latest.files) filesMap.set(f.path, f);
    for (const p of input.remove || []) filesMap.delete(p);
    for (const f of input.files) filesMap.set(f.path, f);

    let entry = input.entry;
    if (!entry) entry = input.raw || filesMap.has(latest.entry) ? latest.entry : DEFAULT_ENTRY;
    if (!filesMap.has(entry)) throw badRequest(`entry file ${JSON.stringify(entry)} is not among the files`);
    if (filesMap.size > limits.files) throw badRequest(`too many files (max ${limits.files})`);

    const uploadedEntry = input.files.find((f) => f.path === entry) || null;
    await writeBlobs(store, id, input.files);

    const now = new Date().toISOString();
    const visibility = input.visibility || cur.visibility;
    const version = versionRecord(cur.latest + 1, now, input, entry, filesMap);
    const meta = {
      ...cur,
      title: chooseTitle(input, uploadedEntry, cur),
      description: input.description !== undefined ? input.description : cur.description,
      icon: input.icon !== undefined ? input.icon : cur.icon,
      visibility,
      capabilities: input.capabilities ? { ...cur.capabilities, ...input.capabilities } : cur.capabilities,
      updatedAt: now,
      epoch: cur.visibility === 'link' && visibility === 'private' ? cur.epoch + 1 : cur.epoch,
      latest: version.version,
      versions: [...cur.versions, version],
    };
    await store.saveMeta(meta);
    return { meta, version: version.version, created: false };
  });
}

const PATCH_KEYS = new Set(['title', 'description', 'icon', 'visibility', 'capabilities', 'revokeLinks', 'passcode']);

/**
 * `passcode` in a PATCH body: undefined (not given), null (remove: null or "") or the normalized
 * passcode to set. Whitespace-only is an error, never a silent removal.
 */
function patchPasscode(body) {
  if (!Object.hasOwn(body, 'passcode')) return undefined;
  const v = body.passcode;
  if (v === null || v === '') return null;
  if (typeof v !== 'string') throw badRequest('passcode must be a string (or null to remove it)');
  const pc = normalizePasscode(v);
  const problem = passcodeError(pc);
  if (problem) throw badRequest(problem);
  return pc;
}

/**
 * PATCH /api/artifacts/<id> (no new version). A key given as null or an empty string clears the
 * field (title falls back to "Untitled"; passcode is removed).
 */
export async function patchArtifact({ store }, id, body) {
  rejectUnknownKeys(body, PATCH_KEYS);
  const changes = {};
  if (Object.hasOwn(body, 'title')) changes.title = optionalString(body.title, 'title', LIMITS.title) || 'Untitled';
  if (Object.hasOwn(body, 'description')) changes.description = optionalString(body.description, 'description', LIMITS.description) || '';
  if (Object.hasOwn(body, 'icon')) changes.icon = optionalString(body.icon, 'icon', LIMITS.icon) || '';
  if (Object.hasOwn(body, 'visibility')) {
    if (body.visibility === null) throw badRequest('visibility must be "private" or "link"');
    changes.visibility = optionalVisibility(body.visibility);
  }
  const caps = optionalCapabilities(body.capabilities);
  let revoke = false;
  if (body.revokeLinks !== undefined && body.revokeLinks !== null) {
    if (typeof body.revokeLinks !== 'boolean') throw badRequest('revokeLinks must be a boolean');
    revoke = body.revokeLinks;
  }
  const passcode = patchPasscode(body);
  // Hash outside the lock (scrypt is slow); used unless it is the passcode that is already set.
  const record = typeof passcode === 'string' ? await hashPasscode(passcode) : null;
  return store.lock(id, async () => {
    const cur = store.get(id);
    if (!cur) throw notFound('artifact not found');
    const next = { ...cur, ...changes };
    if (caps) next.capabilities = { ...cur.capabilities, ...caps };
    if (passcode === null) next.passcode = null;
    else if (passcode !== undefined && !(cur.passcode && await verifyPasscode(cur.passcode, passcode))) next.passcode = record;
    if (revoke || (cur.visibility === 'link' && next.visibility === 'private')) next.epoch = cur.epoch + 1;
    const changed = revoke || next.epoch !== cur.epoch ||
      ['title', 'description', 'icon', 'visibility', 'passcode'].some((k) => next[k] !== cur[k]) ||
      next.capabilities.db !== cur.capabilities.db;
    if (!changed) return cur;
    next.updatedAt = new Date().toISOString();
    await store.saveMeta(next);
    return next;
  });
}
