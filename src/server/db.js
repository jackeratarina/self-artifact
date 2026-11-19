// Per-artifact page database (db.json) and its HTTP endpoints, shared by
//   owner API: /api/artifacts/<id>/db/...      (updatedBy 'owner')
//   page:      /c/<id>/<n>/<cap>/_sa/db/...    (updatedBy from the token kind)
// The in-memory copy is authoritative: writes change it in place (under the artifact lock,
// after all limit checks) and db.json is flushed asynchronously, at most once per
// FLUSH_INTERVAL_MS per artifact (pending writes are flushed on close and dropped on delete).
// Serialized sizes are tracked per document, so a write costs O(document), not O(database).
// Collections and docs live in Maps (never plain objects), so names like "__proto__" are inert.
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  HttpError, badRequest, notFound, tooLarge, isPlainObject, readJson, sendJson, sendNoContent,
  methodNotAllowed, intParam, decodeSegment, formatBytes,
} from './http.js';
import { isValidName, randomId } from './validate.js';
import { writeFileAtomic } from './store.js';

export const FLUSH_INTERVAL_MS = 500;
const MAX_FLUSH_BACKOFF_MS = 30_000;
export const MAX_DATA_DEPTH = 100; // nesting levels of document data (keeps every stringify far from the stack limit)

/** True when value nests objects/arrays deeper than max (iterative: never overflows itself). */
function nestedDeeperThan(value, max) {
  const stack = [[value, 1]];
  while (stack.length > 0) {
    const [v, depth] = stack.pop();
    if (v === null || typeof v !== 'object') continue;
    if (depth > max) return true;
    for (const child of Object.values(v)) {
      if (child !== null && typeof child === 'object') stack.push([child, depth + 1]);
    }
  }
  return false;
}

// Size accounting. serializeDb() produces {"rev":<n>,"collections":{<col>,<col>...}} where
// <col> = "<name>":{<doc>,<doc>...} and <doc> = "<id>":{"data":...,"createdAt":...,...}.
const FRAME_BYTES = '{"rev":,"collections":{}}'.length; // everything except the rev digits and the collections body
const keyBytes = (k) => Buffer.byteLength(JSON.stringify(k));
const plainRec = (r) => ({ data: r.data, createdAt: r.createdAt, updatedAt: r.updatedAt, updatedBy: r.updatedBy });
const recBytes = (docId, r) => keyBytes(docId) + 1 + Buffer.byteLength(JSON.stringify(plainRec(r)));
const colEntryBytes = (name, col) => keyBytes(name) + 3 + col.bytes;

/** Exact byte length of serializeDb(db), optionally for a different rev. */
export function dbBytes(db, rev = db.rev) {
  return FRAME_BYTES + String(rev).length + db.bodyBytes;
}

// db = { rev, collections: Map<name, { docs: Map<docId, rec>, bytes }>, bodyBytes }
// rec = { data, createdAt, updatedAt, updatedBy, bytes }  (bytes = size of its "<id>":{...} entry)
const emptyDb = () => ({ rev: 0, collections: new Map(), bodyBytes: 0 });

function parseDbFile(text) {
  const raw = JSON.parse(text);
  if (!isPlainObject(raw)) throw new Error('db.json is not an object');
  const cols = raw.collections === undefined ? {} : raw.collections;
  if (!isPlainObject(cols)) throw new Error('db.json collections is not an object');
  const db = emptyDb();
  db.rev = Number.isInteger(raw.rev) && raw.rev >= 0 ? raw.rev : 0;
  for (const [name, docs] of Object.entries(cols)) {
    if (!isPlainObject(docs)) throw new Error(`db.json collection ${name} is not an object`);
    const col = { docs: new Map(), bytes: 0 };
    for (const [id, doc] of Object.entries(docs)) {
      if (!isPlainObject(doc)) throw new Error(`db.json doc ${name}/${id} is not an object`);
      const rec = {
        data: doc.data === undefined ? null : doc.data,
        createdAt: String(doc.createdAt ?? ''),
        updatedAt: String(doc.updatedAt ?? doc.createdAt ?? ''),
        updatedBy: doc.updatedBy === 'viewer' ? 'viewer' : 'owner',
      };
      rec.bytes = recBytes(id, rec);
      col.bytes += rec.bytes + (col.docs.size > 0 ? 1 : 0);
      col.docs.set(id, rec);
    }
    if (col.docs.size > 0) {
      db.bodyBytes += colEntryBytes(name, col) + (db.collections.size > 0 ? 1 : 0);
      db.collections.set(name, col);
    }
  }
  return db;
}

export function serializeDb(db) {
  const collections = Object.fromEntries([...db.collections].map(([name, col]) =>
    [name, Object.fromEntries([...col.docs].map(([id, r]) => [id, plainRec(r)]))]));
  return JSON.stringify({ rev: db.rev, collections });
}

const toDoc = (id, r) => ({ id, data: r.data, createdAt: r.createdAt, updatedAt: r.updatedAt, updatedBy: r.updatedBy });

function byCreatedThenId([ia, a], [ib, b]) {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return ia < ib ? -1 : ia > ib ? 1 : 0;
}

export function jsonEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((v, i) => jsonEqual(v, b[i]));
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => Object.hasOwn(b, k) && jsonEqual(a[k], b[k]));
}

export function matchesWhere(data, where) {
  const keys = Object.keys(where);
  if (keys.length === 0) return true;
  if (!isPlainObject(data)) return false;
  return keys.every((k) => Object.hasOwn(data, k) && jsonEqual(data[k], where[k]));
}

export class DbStore {
  constructor({ store, limits, logger, flushIntervalMs = FLUSH_INTERVAL_MS }) {
    this.store = store;
    this.limits = limits;
    this.logger = logger;
    this.flushIntervalMs = flushIntervalMs;
    this.entries = new Map(); // id → { db, dirty, timer, flushing, lastFlush, failures } (LRU order)
    this.maxCached = 32; // clean entries beyond this are evicted; dirty ones never are
    this.stats = { flushes: 0 };
  }

  file(id) {
    return path.join(this.store.dir(id), 'db.json');
  }

  touch(id, e) {
    this.entries.delete(id);
    this.entries.set(id, e);
  }

  trim() {
    if (this.entries.size <= this.maxCached) return;
    for (const [id, e] of this.entries) {
      if (this.entries.size <= this.maxCached) break;
      if (!e.dirty && !e.flushing && !e.timer) this.entries.delete(id);
    }
  }

  /** The live entry of an artifact, loading db.json on a miss. Call under the artifact lock. */
  async entryLocked(id) {
    const hit = this.entries.get(id);
    if (hit) {
      this.touch(id, hit);
      return hit;
    }
    let db;
    try {
      db = parseDbFile(await fsp.readFile(this.file(id), 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT') {
        this.logger.error(`database of artifact ${id} is unreadable: ${err.message}`);
        throw new HttpError(500, 'internal', 'the database file of this artifact is unreadable');
      }
      db = emptyDb();
    }
    const e = { db, dirty: false, timer: null, flushing: null, lastFlush: 0, failures: 0 };
    this.entries.set(id, e);
    this.trim();
    return e;
  }

  async read(id) {
    const hit = this.entries.get(id);
    if (hit && this.store.get(id)) {
      this.touch(id, hit);
      return hit.db;
    }
    return this.store.lock(id, async () => {
      if (!this.store.get(id)) throw notFound('artifact not found');
      return (await this.entryLocked(id)).db;
    });
  }

  /** fn(db) validates, then mutates db in place → { changed, result }. Schedules a flush. */
  write(id, fn) {
    return this.store.lock(id, async () => {
      if (!this.store.get(id)) throw notFound('artifact not found');
      const e = await this.entryLocked(id);
      const { changed, result } = fn(e.db);
      if (changed) {
        e.dirty = true;
        this.schedule(id, e);
      }
      return result;
    });
  }

  schedule(id, e) {
    if (e.timer || e.flushing) return;
    const gap = e.failures > 0
      ? Math.min(MAX_FLUSH_BACKOFF_MS, this.flushIntervalMs * 2 ** e.failures)
      : this.flushIntervalMs;
    const wait = Math.max(0, e.lastFlush + gap - Date.now());
    e.timer = setTimeout(() => {
      e.timer = null;
      this.flush(id, e);
    }, wait);
    e.timer.unref();
  }

  /** Write the current in-memory state of one artifact's database to db.json. */
  flush(id, e) {
    if (e.flushing) return e.flushing;
    if (!e.dirty || this.entries.get(id) !== e) return Promise.resolve();
    let json;
    try {
      json = serializeDb(e.db); // synchronous snapshot
    } catch (err) { // never throw out of a timer callback (that would crash the process)
      e.failures += 1;
      e.lastFlush = Date.now();
      this.logger.error(`could not serialize the database of artifact ${id}: ${err.message}`);
      this.schedule(id, e);
      return Promise.resolve();
    }
    e.dirty = false;
    e.flushing = writeFileAtomic(this.file(id), json).then(() => {
      this.stats.flushes += 1;
      e.failures = 0;
    }, (err) => {
      if (this.entries.get(id) !== e) return; // deleted meanwhile: nothing to save
      e.dirty = true;
      e.failures += 1;
      this.logger.error(`could not save the database of artifact ${id}: ${err.message}`);
    }).finally(() => {
      e.flushing = null;
      e.lastFlush = Date.now();
      if (e.dirty && this.entries.get(id) === e) this.schedule(id, e);
      else this.trim();
    });
    return e.flushing;
  }

  /** Flush every pending write now (shutdown). */
  async flushAll() {
    const stopTimer = (e) => {
      if (e.timer) clearTimeout(e.timer);
      e.timer = null;
    };
    for (const [id, e] of [...this.entries]) {
      stopTimer(e);
      if (e.flushing) await e.flushing;
      stopTimer(e);
      if (e.dirty) await this.flush(id, e);
      stopTimer(e);
    }
  }

  /** Forget an artifact's database, discarding writes not flushed yet (artifact deleted). */
  forget(id) {
    const e = this.entries.get(id);
    if (!e) return;
    if (e.timer) clearTimeout(e.timer);
    e.timer = null;
    this.entries.delete(id);
  }

  /** { tracked, actual } serialized size of a loaded database (tests / diagnostics). */
  async sizeInfo(id) {
    const db = await this.read(id);
    return { tracked: dbBytes(db), actual: Buffer.byteLength(serializeDb(db)) };
  }

  // ---- in-place mutations (call inside write(); they validate before changing anything) ----

  checkData(data) {
    if (nestedDeeperThan(data, MAX_DATA_DEPTH)) {
      throw badRequest(`document data is nested too deeply (max ${MAX_DATA_DEPTH} levels)`);
    }
    let json;
    try {
      json = JSON.stringify(data);
    } catch {
      throw badRequest('document data cannot be serialized');
    }
    if (Buffer.byteLength(json) > this.limits.docBytes) {
      throw tooLarge(`document data exceeds ${formatBytes(this.limits.docBytes)}`);
    }
  }

  put(db, colName, docId, rec) {
    const col = db.collections.get(colName);
    const old = col ? col.docs.get(docId) : undefined;
    if (!old) {
      if (!col && db.collections.size >= this.limits.collections) {
        throw badRequest(`too many collections (max ${this.limits.collections})`);
      }
      if (col && col.docs.size >= this.limits.docsPerCollection) {
        throw badRequest(`too many documents in collection (max ${this.limits.docsPerCollection})`);
      }
    }
    const bytes = recBytes(docId, rec);
    let colBytes;
    let body;
    if (col) {
      colBytes = col.bytes - (old ? old.bytes : 0) + bytes + (old ? 0 : 1);
      body = db.bodyBytes - colEntryBytes(colName, col) + keyBytes(colName) + 3 + colBytes;
    } else {
      colBytes = bytes;
      body = db.bodyBytes + keyBytes(colName) + 3 + colBytes + (db.collections.size > 0 ? 1 : 0);
    }
    if (FRAME_BYTES + String(db.rev + 1).length + body > this.limits.dbBytes) {
      throw tooLarge(`the database would exceed its size limit (${formatBytes(this.limits.dbBytes)})`);
    }
    rec.bytes = bytes;
    if (col) {
      col.docs.set(docId, rec);
      col.bytes = colBytes;
    } else {
      db.collections.set(colName, { docs: new Map([[docId, rec]]), bytes: colBytes });
    }
    db.bodyBytes = body;
    db.rev += 1;
  }

  removeCollection(db, colName) {
    const col = db.collections.get(colName);
    if (!col) return false;
    db.bodyBytes -= colEntryBytes(colName, col) + (db.collections.size > 1 ? 1 : 0);
    db.collections.delete(colName);
    db.rev += 1;
    return true;
  }

  removeDoc(db, colName, docId) {
    const col = db.collections.get(colName);
    const old = col ? col.docs.get(docId) : undefined;
    if (!old) throw notFound('document not found');
    if (col.docs.size === 1) {
      this.removeCollection(db, colName);
      return;
    }
    const colBytes = col.bytes - old.bytes - 1;
    db.bodyBytes = db.bodyBytes - colEntryBytes(colName, col) + keyBytes(colName) + 3 + colBytes;
    col.docs.delete(docId);
    col.bytes = colBytes;
    db.rev += 1;
  }

  // ---- operations ----------------------------------------------------------------------

  async overview(id) {
    const db = await this.read(id);
    const collections = [...db.collections].map(([name, col]) => ({ name, count: col.docs.size }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return { collections, rev: db.rev };
  }

  async list(id, colName, { limit = 100, offset = 0, where = null } = {}) {
    const db = await this.read(id);
    const col = db.collections.get(colName);
    let entries = col ? [...col.docs] : [];
    if (where) entries = entries.filter(([, r]) => matchesWhere(r.data, where));
    entries.sort(byCreatedThenId);
    return { docs: entries.slice(offset, offset + limit).map(([docId, r]) => toDoc(docId, r)), total: entries.length, rev: db.rev };
  }

  async get(id, colName, docId) {
    const db = await this.read(id);
    const r = db.collections.get(colName)?.docs.get(docId);
    return r ? toDoc(docId, r) : null;
  }

  add(id, colName, data, actor) {
    this.checkData(data);
    return this.write(id, (db) => {
      const docs = db.collections.get(colName)?.docs;
      let docId;
      do docId = randomId(16); while (docs && docs.has(docId));
      const now = new Date().toISOString();
      const rec = { data, createdAt: now, updatedAt: now, updatedBy: actor };
      this.put(db, colName, docId, rec);
      return { changed: true, result: toDoc(docId, rec) };
    });
  }

  set(id, colName, docId, data, actor) {
    this.checkData(data);
    return this.write(id, (db) => {
      const existing = db.collections.get(colName)?.docs.get(docId);
      const now = new Date().toISOString();
      const rec = { data, createdAt: existing ? existing.createdAt : now, updatedAt: now, updatedBy: actor };
      this.put(db, colName, docId, rec);
      return { changed: true, result: toDoc(docId, rec) };
    });
  }

  merge(id, colName, docId, fields, actor) {
    if (!isPlainObject(fields)) throw badRequest('data must be a JSON object for a merge (PATCH)');
    return this.write(id, (db) => {
      const existing = db.collections.get(colName)?.docs.get(docId);
      if (existing && !isPlainObject(existing.data)) {
        throw badRequest('existing document data is not an object; use PUT to replace it');
      }
      const data = existing ? { ...existing.data, ...fields } : { ...fields };
      this.checkData(data);
      const now = new Date().toISOString();
      const rec = { data, createdAt: existing ? existing.createdAt : now, updatedAt: now, updatedBy: actor };
      this.put(db, colName, docId, rec);
      return { changed: true, result: toDoc(docId, rec) };
    });
  }

  remove(id, colName, docId) {
    return this.write(id, (db) => {
      this.removeDoc(db, colName, docId);
      return { changed: true, result: true };
    });
  }

  drop(id, colName) {
    return this.write(id, (db) => ({ changed: this.removeCollection(db, colName), result: true }));
  }
}

// ---- HTTP ------------------------------------------------------------------------------------

function nameFrom(raw, what) {
  const name = decodeSegment(raw);
  if (name === null || !isValidName(name)) throw badRequest(`invalid ${what}`);
  return name;
}

async function bodyData(req, limits) {
  const body = await readJson(req, limits.dbBodyBytes);
  if (!Object.hasOwn(body, 'data')) throw badRequest('request body must be {"data": ...}');
  return body.data;
}

function parseWhere(raw) {
  if (raw === null || raw === '') return null;
  let where;
  try {
    where = JSON.parse(raw);
  } catch {
    throw badRequest('where must be URL-encoded JSON');
  }
  if (!isPlainObject(where)) throw badRequest('where must be a JSON object');
  return where;
}

/**
 * Handle a db request. `segments` are the raw path segments after ".../db" (may be empty or
 * [''] for the root). `actor` is 'owner' or 'viewer'.
 */
export async function handleDbRequest(app, req, res, { id, segments, query, actor }) {
  const { db } = app;
  const { limits } = app.settings;
  const segs = [...segments];
  while (segs.length > 0 && segs[segs.length - 1] === '') segs.pop();
  if (segs.some((s) => s === '') || segs.length > 2) throw notFound('no such database endpoint');
  const method = req.method === 'HEAD' ? 'GET' : req.method;

  if (segs.length === 0) {
    if (method !== 'GET') throw methodNotAllowed(['GET', 'HEAD']);
    return sendJson(res, 200, await db.overview(id));
  }

  const col = nameFrom(segs[0], 'collection name');
  if (segs.length === 1) {
    if (method === 'GET') {
      const limit = intParam(query, 'limit', 100, { max: 1000 });
      const offset = intParam(query, 'offset', 0);
      return sendJson(res, 200, await db.list(id, col, { limit, offset, where: parseWhere(query.get('where')) }));
    }
    if (method === 'POST') return sendJson(res, 201, await db.add(id, col, await bodyData(req, limits), actor));
    if (method === 'DELETE') {
      await db.drop(id, col);
      return sendNoContent(res);
    }
    throw methodNotAllowed(['GET', 'HEAD', 'POST', 'DELETE']);
  }

  const docId = nameFrom(segs[1], 'document id');
  if (method === 'GET') {
    const doc = await db.get(id, col, docId);
    if (!doc) throw notFound('document not found');
    return sendJson(res, 200, doc);
  }
  if (method === 'PUT') return sendJson(res, 200, await db.set(id, col, docId, await bodyData(req, limits), actor));
  if (method === 'PATCH') return sendJson(res, 200, await db.merge(id, col, docId, await bodyData(req, limits), actor));
  if (method === 'DELETE') {
    await db.remove(id, col, docId);
    return sendNoContent(res);
  }
  throw methodNotAllowed(['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE']);
}
