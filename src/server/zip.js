// ZIP archives without dependencies, for downloading one version of an artifact
// (GET /api/artifacts/<id>/zip): every file under one top-level folder, streamed with backpressure.
//
// Each file is read whole (MAX_FILE_MB bounds it), checksummed and deflated off the event loop,
// then written with its sizes in the local header (no data descriptors), so at most one file's
// bytes are in memory at a time. There is no zip64: planZip() refuses anything that would need
// it before a single byte is written.
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { extensionOf } from './mime.js';

const deflateRaw = promisify(zlib.deflateRaw);

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_END = 0x06054b50;
const LOCAL_SIZE = 30;
const CENTRAL_SIZE = 46;
const END_SIZE = 22;
const STORE = 0;
const DEFLATE = 8;
const FLAG_UTF8 = 0x0800; // general purpose bit 11: names are UTF-8
const MADE_BY = (3 << 8) | 63; // host system 3 (Unix), spec 6.3 (the first with UTF-8 names)
const FILE_MODE = (0o100644 << 16) >>> 0; // external attributes: regular file, rw-r--r--

// The largest values the 32-bit fields and the 16-bit entry count hold without zip64 (all ones
// means "look in the zip64 record").
const MAX_32 = 0xfffffffe;
const MAX_ENTRIES = 0xfffe;

// Deflating these again costs CPU and saves next to nothing, so they are stored as they are.
const COMPRESSED_TYPES = new Set([
  'image/png', 'image/apng', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/heic', 'image/heif',
  'image/jxl', 'font/woff', 'font/woff2', 'application/font-woff', 'application/zip', 'application/gzip',
  'application/x-gzip', 'application/x-bzip2', 'application/x-xz', 'application/zstd', 'application/x-7z-compressed',
  'application/vnd.rar', 'application/x-rar-compressed', 'application/epub+zip', 'application/java-archive',
]);
const COMPRESSED_EXTENSIONS = new Set([
  'png', 'apng', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'heic', 'heif', 'jxl', 'woff', 'woff2', 'zip', 'gz', 'tgz',
  'bz2', 'xz', 'zst', 'br', '7z', 'rar', 'jar', 'epub', 'docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp', 'mp3', 'm4a',
  'aac', 'ogg', 'oga', 'opus', 'flac', 'mp4', 'm4v', 'mov', 'webm', 'mkv',
]);

function alreadyCompressed(path, type) {
  const base = String(type ?? '').split(';')[0].trim().toLowerCase();
  return base.startsWith('audio/') || base.startsWith('video/') || COMPRESSED_TYPES.has(base) ||
    COMPRESSED_EXTENSIONS.has(extensionOf(path));
}

/** Thrown by planZip() when the archive would need zip64. */
export class ZipLimitError extends Error {
  constructor(reason) {
    super(`too large for a zip archive (zip64 is not supported): ${reason}`);
    this.name = 'ZipLimitError';
  }
}

/** writeZip() stopped because the output closed early (for HTTP: the client went away). */
export class ZipAbortedError extends Error {
  constructor() {
    super('the output closed before the archive was complete');
    this.name = 'ZipAbortedError';
  }
}

let crcTable = null;

/** CRC-32 with a lookup table, for Node versions without zlib.crc32 (22.0 and 22.1). */
export function tableCrc32(buf) {
  if (!crcTable) {
    crcTable = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c;
    }
  }
  let crc = -1;
  for (let i = 0; i < buf.length; i++) crc = crcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ -1) >>> 0;
}

export const crc32 = typeof zlib.crc32 === 'function' ? (buf) => zlib.crc32(buf) : tableCrc32;

/**
 * ASCII slug of a title for file and folder names: accents stripped ("và" → "va", "đ" → "d"),
 * lowercase, every other run of characters one "-", at most 60 characters, "artifact" when
 * nothing is left. `self-artifact export` has a copy (src/cli/refs.js zipFileName).
 */
export function slugify(title) {
  const slug = String(title ?? '').normalize('NFD').replace(/\p{M}/gu, '').replace(/[đĐ]/g, 'd')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    .slice(0, 60).replace(/-+$/, '');
  return slug || 'artifact';
}

/**
 * MS-DOS time and date fields, in local time like other zip tools write them (the server's TZ):
 * 2-second steps, clamped to 1980–2107. The exact instant goes into the 0x5455 extra field.
 */
export function dosDateTime(date) {
  let d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date(1980, 0, 1);
  if (d.getFullYear() < 1980) d = new Date(1980, 0, 1);
  else if (d.getFullYear() > 2107) d = new Date(2107, 11, 31, 23, 59, 58);
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/** Extended timestamp extra field (0x5455) with the modification time; empty when it doesn't fit. */
function timestampField(date) {
  const seconds = Math.floor(date.getTime() / 1000);
  if (!(seconds >= 0 && seconds <= 0x7fffffff)) return Buffer.alloc(0); // signed 32 bits (also NaN)
  const field = Buffer.alloc(9);
  field.writeUInt16LE(0x5455, 0);
  field.writeUInt16LE(5, 2);
  field.writeUInt8(1, 4); // flags: only the modification time follows (same in local and central)
  field.writeUInt32LE(seconds, 5);
  return field;
}

/**
 * Check and lay out an archive before anything is written: every file goes under `folder`/
 * with the modification time `date`. Throws ZipLimitError when a size, an offset or the number
 * of entries would need zip64. Offsets are worked out as if nothing compressed (deflated data is
 * only used when it is smaller), so the real archive always fits too.
 * @param {{ path: string, size: number, type?: string, read: () => Promise<Buffer> }[]} files
 *   read() resolves to exactly `size` bytes.
 * @param {{ folder?: string, date?: Date }} [options]
 */
export function planZip(files, { folder = '', date = new Date() } = {}) {
  if (files.length > MAX_ENTRIES) throw new ZipLimitError(`${files.length} files (at most ${MAX_ENTRIES})`);
  const extra = timestampField(date);
  const prefix = folder ? `${folder}/` : '';
  let offset = 0;
  let directory = 0;
  const entries = files.map((f) => {
    const name = Buffer.from(prefix + f.path, 'utf8');
    if (name.length > 0xffff) throw new ZipLimitError(`the name of "${f.path}" is longer than 65,535 bytes`);
    if (f.size > MAX_32) throw new ZipLimitError(`"${f.path}" is larger than 4 GiB`);
    if (offset > MAX_32) throw new ZipLimitError('the files add up to more than 4 GiB');
    offset += LOCAL_SIZE + name.length + extra.length + f.size;
    directory += CENTRAL_SIZE + name.length + extra.length;
    return { path: f.path, name, size: f.size, deflate: f.size > 0 && !alreadyCompressed(f.path, f.type), read: f.read };
  });
  if (offset > MAX_32 || directory > MAX_32) throw new ZipLimitError('the files add up to more than 4 GiB');
  const dos = dosDateTime(date);
  return { entries, extra, dosTime: dos.time, dosDate: dos.date };
}

/** Writes that wait for 'drain' when `out` is full and fail fast once it errors or closes. */
function drainingWriter(out) {
  let failure = null;
  let wake = null;
  const fail = (err) => {
    failure ??= err;
    wake?.();
  };
  const onClose = () => fail(new ZipAbortedError());
  out.on('close', onClose);
  out.on('error', fail);
  const ensureOpen = () => {
    if (!failure && (out.destroyed || out.writableEnded)) failure = new ZipAbortedError();
    if (failure) throw failure;
  };
  return {
    ensureOpen,
    async write(buf) {
      ensureOpen();
      if (buf.length === 0 || out.write(buf)) return;
      await new Promise((resolve) => {
        wake = () => {
          out.off('drain', wake);
          wake = null;
          resolve();
        };
        out.on('drain', wake);
      });
      if (failure) throw failure;
    },
    release() {
      out.off('close', onClose);
      out.off('error', fail);
    },
  };
}

/** The fields local and central headers share, from "version needed" to "extra field length". */
function writeShared(h, at, name, extra, f) {
  h.writeUInt16LE(f.method === DEFLATE ? 20 : 10, at);
  h.writeUInt16LE(FLAG_UTF8, at + 2);
  h.writeUInt16LE(f.method, at + 4);
  h.writeUInt16LE(f.time, at + 6);
  h.writeUInt16LE(f.date, at + 8);
  h.writeUInt32LE(f.crc, at + 10);
  h.writeUInt32LE(f.compressed, at + 14);
  h.writeUInt32LE(f.size, at + 18);
  h.writeUInt16LE(name.length, at + 22);
  h.writeUInt16LE(extra.length, at + 24);
}

function localHeader(name, extra, f) {
  const h = Buffer.alloc(LOCAL_SIZE + name.length + extra.length);
  h.writeUInt32LE(SIG_LOCAL, 0);
  writeShared(h, 4, name, extra, f);
  name.copy(h, LOCAL_SIZE);
  extra.copy(h, LOCAL_SIZE + name.length);
  return h;
}

function centralHeader(name, extra, f, offset) {
  const h = Buffer.alloc(CENTRAL_SIZE + name.length + extra.length); // comment, disk, internal attrs: 0
  h.writeUInt32LE(SIG_CENTRAL, 0);
  h.writeUInt16LE(MADE_BY, 4);
  writeShared(h, 6, name, extra, f);
  h.writeUInt32LE(FILE_MODE, 38);
  h.writeUInt32LE(offset, 42);
  name.copy(h, CENTRAL_SIZE);
  extra.copy(h, CENTRAL_SIZE + name.length);
  return h;
}

function endRecord(count, size, offset) {
  const h = Buffer.alloc(END_SIZE); // disk numbers and comment length: 0
  h.writeUInt32LE(SIG_END, 0);
  h.writeUInt16LE(count, 8);
  h.writeUInt16LE(count, 10);
  h.writeUInt32LE(size, 12);
  h.writeUInt32LE(offset, 16);
  return h;
}

/**
 * Write a planZip() archive to `out` (e.g. an HTTP response), leaving it open for the caller to
 * end. Whenever `out` is full this waits for 'drain' before reading the next file. Rejects with
 * ZipAbortedError when `out` closes early, else with the error of a failed read or deflate.
 */
export async function writeZip(out, plan) {
  const writer = drainingWriter(out);
  try {
    const central = [];
    let offset = 0;
    for (const e of plan.entries) {
      writer.ensureOpen(); // don't read and deflate a file for a client that is gone
      const data = await e.read();
      if (data.length !== e.size) throw new Error(`"${e.path}" has ${data.length} bytes, expected ${e.size}`);
      let body = data;
      let method = STORE;
      if (e.deflate) {
        const packed = await deflateRaw(data);
        if (packed.length < data.length) [body, method] = [packed, DEFLATE];
      }
      const fields = { method, crc: crc32(data), compressed: body.length, size: data.length, time: plan.dosTime, date: plan.dosDate };
      const header = localHeader(e.name, plan.extra, fields);
      await writer.write(header);
      await writer.write(body);
      central.push(centralHeader(e.name, plan.extra, fields, offset));
      offset += header.length + body.length;
    }
    const directory = Buffer.concat(central);
    await writer.write(Buffer.concat([directory, endRecord(central.length, directory.length, offset)]));
  } finally {
    writer.release();
  }
}
