// Filesystem storage: DATA_DIR/artifacts/<id>/{meta.json, blobs/<sha256>, db.json}.
// The in-memory index of metas (loaded at startup) is the source of truth while running.
// Nothing user-supplied ever becomes a filesystem path: ids are validated against ID_RE and
// blobs are addressed by their sha256.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { ID_RE, SHA256_RE, VISIBILITIES, pathError, randomId } from './validate.js';
import { isPlainObject } from './http.js';
import { normalizePasscodeRecord } from './passcode.js';

/** Per-key async mutex: run(key, fn) executes fn after all earlier fns for the same key. */
export class KeyedLock {
  constructor() {
    this.tails = new Map();
  }

  async run(key, fn) {
    const prev = this.tails.get(key) || Promise.resolve();
    let release;
    const mine = new Promise((resolve) => { release = resolve; });
    const tail = prev.then(() => mine);
    this.tails.set(key, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }

  async drain() {
    while (this.tails.size > 0) await Promise.all([...this.tails.values()]);
  }
}

export async function writeFileAtomic(file, data) {
  const tmp = `${file}.tmp-${crypto.randomBytes(6).toString('hex')}`;
  try {
    await fsp.writeFile(tmp, data, { flag: 'wx' });
    await fsp.rename(tmp, file);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

function fail(message) {
  throw new Error(message);
}

const str = (v, name, def) => {
  if (v === undefined && def !== undefined) return def;
  if (typeof v !== 'string') fail(`${name} must be a string`);
  return v;
};

const posInt = (v, name) => {
  if (!Number.isInteger(v) || v < 1) fail(`${name} must be a positive integer`);
  return v;
};

function normalizeVersion(v, i) {
  if (!isPlainObject(v)) fail(`versions[${i}] must be an object`);
  if (!Array.isArray(v.files)) fail(`versions[${i}].files must be an array`);
  const files = v.files.map((f, j) => {
    if (!isPlainObject(f)) fail(`versions[${i}].files[${j}] must be an object`);
    if (pathError(f.path, { lenient: true })) fail(`versions[${i}].files[${j}].path is invalid`);
    if (typeof f.sha256 !== 'string' || !SHA256_RE.test(f.sha256)) fail(`versions[${i}].files[${j}].sha256 is invalid`);
    if (!Number.isInteger(f.size) || f.size < 0) fail(`versions[${i}].files[${j}].size is invalid`);
    return { path: f.path, sha256: f.sha256, size: f.size, type: str(f.type, 'type', 'application/octet-stream') };
  });
  const entry = str(v.entry, `versions[${i}].entry`, 'index.html');
  return {
    version: posInt(v.version, `versions[${i}].version`),
    createdAt: str(v.createdAt, `versions[${i}].createdAt`),
    label: str(v.label ?? '', `versions[${i}].label`),
    entry,
    size: files.reduce((n, f) => n + f.size, 0),
    files,
  };
}

/**
 * On disk, a link-shared artifact with a passcode has visibility "link+passcode", not "link":
 * builds before 0.5.0 ignore `passcode` but turn any visibility they don't know into "private",
 * so running an older build fails closed (owner-only) instead of opening the artifact.
 */
export const DISK_LINK_WITH_PASSCODE = 'link+passcode';

/** The meta as written to meta.json (see DISK_LINK_WITH_PASSCODE). */
export function metaForDisk(meta) {
  return meta.visibility === 'link' && meta.passcode ? { ...meta, visibility: DISK_LINK_WITH_PASSCODE } : meta;
}

function visibilityFromDisk(raw, passcode) {
  if (raw === DISK_LINK_WITH_PASSCODE) return passcode ? 'link' : 'private'; // no record: fail closed
  return VISIBILITIES.has(raw) ? raw : 'private';
}

/** The cover-picture record of a new artifact (see covers.js). */
export function emptyCover() {
  return { scene: '', off: false, picture: null };
}

const PICTURE_SOURCES = new Set(['owner', 'model', 'title']);

/** Cover record from disk; anything damaged just means "no picture yet" (it gets drawn again). */
function normalizeCover(raw) {
  const out = emptyCover();
  if (!isPlainObject(raw)) return out;
  if (typeof raw.scene === 'string') out.scene = raw.scene;
  out.off = raw.off === true;
  const p = raw.picture;
  if (isPlainObject(p) && typeof p.sha256 === 'string' && SHA256_RE.test(p.sha256) &&
      Number.isInteger(p.width) && p.width > 0 && Number.isInteger(p.height) && p.height > 0) {
    out.picture = {
      sha256: p.sha256,
      width: p.width,
      height: p.height,
      scene: typeof p.scene === 'string' ? p.scene : '',
      source: PICTURE_SOURCES.has(p.source) ? p.source : 'title',
      key: typeof p.key === 'string' ? p.key : '',
      createdAt: typeof p.createdAt === 'string' ? p.createdAt : '',
    };
  }
  return out;
}

/** Validate a meta.json read from disk; throws on anything structurally wrong. */
export function normalizeMeta(raw, dirName) {
  if (!isPlainObject(raw)) fail('meta.json is not an object');
  if (raw.id !== dirName || !ID_RE.test(dirName)) fail('meta.json id does not match its directory');
  if (!Array.isArray(raw.versions) || raw.versions.length === 0) fail('meta.json has no versions');
  const versions = raw.versions.map(normalizeVersion).sort((a, b) => a.version - b.version);
  for (let i = 1; i < versions.length; i++) {
    if (versions[i].version === versions[i - 1].version) fail('meta.json has duplicate version numbers');
  }
  const caps = isPlainObject(raw.capabilities) ? raw.capabilities : {};
  const passcode = normalizePasscodeRecord(raw.passcode); // throws on a damaged record (fail closed)
  return {
    id: raw.id,
    title: str(raw.title, 'title', 'Untitled') || 'Untitled',
    description: str(raw.description ?? '', 'description'),
    icon: str(raw.icon ?? '', 'icon'),
    visibility: visibilityFromDisk(raw.visibility, passcode),
    capabilities: { db: caps.db === true },
    passcode,
    createdAt: str(raw.createdAt, 'createdAt'),
    updatedAt: str(raw.updatedAt, 'updatedAt'),
    epoch: Number.isInteger(raw.epoch) && raw.epoch >= 1 ? raw.epoch : 1,
    cover: normalizeCover(raw.cover),
    latest: versions[versions.length - 1].version,
    versions,
  };
}

export class Store {
  constructor({ dataDir, logger }) {
    this.dataDir = dataDir;
    this.root = path.join(dataDir, 'artifacts');
    this.logger = logger;
    this.metas = new Map();
    this.locks = new KeyedLock();
  }

  /** Synchronous startup scan of DATA_DIR/artifacts/*\/meta.json; broken entries are skipped. */
  init() {
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    for (const ent of fs.readdirSync(this.root, { withFileTypes: true })) {
      const full = path.join(this.root, ent.name);
      if (ent.name.startsWith('.trash-')) {
        try { fs.rmSync(full, { recursive: true, force: true }); } catch { /* retry next start */ }
        continue;
      }
      if (!ent.isDirectory()) continue;
      if (!ID_RE.test(ent.name)) {
        this.logger.warn(`skipping ${full}: not an artifact id`);
        continue;
      }
      try {
        for (const f of fs.readdirSync(full)) {
          if (/\.tmp-[0-9a-f]{12}$/.test(f)) fs.rmSync(path.join(full, f), { force: true });
        }
        const raw = JSON.parse(fs.readFileSync(path.join(full, 'meta.json'), 'utf8'));
        this.metas.set(ent.name, normalizeMeta(raw, ent.name));
      } catch (err) {
        this.logger.warn(`skipping artifact ${ent.name}: ${err.code === 'ENOENT' ? 'meta.json missing' : err.message}`);
      }
    }
  }

  get(id) {
    return typeof id === 'string' && ID_RE.test(id) ? this.metas.get(id) : undefined;
  }

  all() {
    return [...this.metas.values()];
  }

  dir(id) {
    if (!ID_RE.test(id)) throw new Error('invalid artifact id');
    return path.join(this.root, id);
  }

  blobPath(id, sha256) {
    if (!SHA256_RE.test(sha256)) throw new Error('invalid blob id');
    return path.join(this.dir(id), 'blobs', sha256);
  }

  /** Serialize all writes (meta, blobs, db) of one artifact. */
  lock(id, fn) {
    return this.locks.run(id, fn);
  }

  /** Reserve a fresh id by creating its directory (exclusive mkdir). */
  async allocate() {
    for (let i = 0; i < 16; i++) {
      const id = randomId(24);
      if (this.metas.has(id)) continue;
      try {
        await fsp.mkdir(this.dir(id));
      } catch (err) {
        if (err.code === 'EEXIST') continue;
        throw err;
      }
      await fsp.mkdir(path.join(this.dir(id), 'blobs'));
      return id;
    }
    throw new Error('could not allocate a unique artifact id');
  }

  /** Abandon a directory reserved by allocate() whose first publish failed. */
  async discard(id) {
    if (this.metas.has(id)) return;
    await fsp.rm(this.dir(id), { recursive: true, force: true }).catch(() => {});
  }

  async writeBlob(id, sha256, buf) {
    const file = this.blobPath(id, sha256);
    try {
      const st = await fsp.stat(file);
      if (st.isFile() && st.size === buf.length) return; // dedup
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    await fsp.mkdir(path.dirname(file)).catch((err) => { if (err.code !== 'EEXIST') throw err; });
    await writeFileAtomic(file, buf);
  }

  /** Delete a blob that no version refers to any more (a replaced cover picture). */
  async removeBlob(id, sha256) {
    const meta = this.metas.get(id);
    if (meta && meta.versions.some((v) => v.files.some((f) => f.sha256 === sha256))) return;
    await fsp.rm(this.blobPath(id, sha256), { force: true });
  }

  async saveMeta(meta) {
    await writeFileAtomic(path.join(this.dir(meta.id), 'meta.json'), JSON.stringify(metaForDisk(meta), null, 2) + '\n');
    this.metas.set(meta.id, meta);
  }

  /** Delete the whole artifact directory (rename away first so it can never half-exist). */
  async remove(id) {
    const dir = this.dir(id);
    const trash = path.join(this.root, `.trash-${id}-${crypto.randomBytes(4).toString('hex')}`);
    try {
      await fsp.rename(dir, trash);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    this.metas.delete(id);
    await fsp.rm(trash, { recursive: true, force: true }).catch((err) => {
      this.logger.warn(`could not remove ${trash}: ${err.message}`);
    });
  }

  drain() {
    return this.locks.drain();
  }
}
