// Minimal ZIP reader for the tests: walks the end record, the central directory and every local
// header, checks that they agree and that the entries sit back to back, then inflates each entry
// and verifies its size and CRC-32. Not a general reader: no zip64, data descriptors, encryption
// or archive comments (the writer under test produces none of them).
import assert from 'node:assert/strict';
import zlib from 'node:zlib';

/** Bitwise CRC-32, independent of the writer's table and of zlib.crc32. */
export function crc32(buf) {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Extra field blocks by header id. */
function parseExtra(buf) {
  const fields = {};
  for (let i = 0; i < buf.length;) {
    const id = buf.readUInt16LE(i);
    const len = buf.readUInt16LE(i + 2);
    fields[id] = buf.subarray(i + 4, i + 4 + len);
    i += 4 + len;
  }
  return fields;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

/**
 * @returns {{ name: string, content: Buffer, method: number, flags: number, madeBy: number,
 *   needed: number, time: number, date: number, crc: number, size: number, compressedSize: number,
 *   external: number, internal: number, offset: number, extra: object, localExtra: object }[]}
 */
export function readZip(buf) {
  const end = buf.length - 22;
  assert.ok(end >= 0, 'too short for an end record');
  assert.equal(buf.readUInt32LE(end), 0x06054b50, 'end of central directory signature');
  assert.equal(buf.readUInt16LE(end + 4), 0, 'number of this disk');
  assert.equal(buf.readUInt16LE(end + 6), 0, 'disk with the central directory');
  const count = buf.readUInt16LE(end + 10);
  assert.equal(buf.readUInt16LE(end + 8), count, 'entries on this disk = all entries');
  const dirSize = buf.readUInt32LE(end + 12);
  const dirOffset = buf.readUInt32LE(end + 16);
  assert.equal(buf.readUInt16LE(end + 20), 0, 'no archive comment');
  assert.equal(dirOffset + dirSize, end, 'the central directory ends where the end record starts');

  const entries = [];
  let p = dirOffset;
  let next = 0; // where the next local header must start
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50, `central header ${i}`);
    const e = {
      madeBy: buf.readUInt16LE(p + 4),
      needed: buf.readUInt16LE(p + 6),
      flags: buf.readUInt16LE(p + 8),
      method: buf.readUInt16LE(p + 10),
      time: buf.readUInt16LE(p + 12),
      date: buf.readUInt16LE(p + 14),
      crc: buf.readUInt32LE(p + 16),
      compressedSize: buf.readUInt32LE(p + 20),
      size: buf.readUInt32LE(p + 24),
      internal: buf.readUInt16LE(p + 36),
      external: buf.readUInt32LE(p + 38),
      offset: buf.readUInt32LE(p + 42),
    };
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    assert.equal(buf.readUInt16LE(p + 34), 0, 'disk number start');
    const nameBytes = buf.subarray(p + 46, p + 46 + nameLen);
    e.name = utf8.decode(nameBytes);
    e.extra = parseExtra(buf.subarray(p + 46 + nameLen, p + 46 + nameLen + extraLen));
    p += 46 + nameLen + extraLen + commentLen;

    const l = e.offset;
    assert.equal(l, next, `${e.name}: starts right after the previous entry`);
    assert.equal(buf.readUInt32LE(l), 0x04034b50, `${e.name}: local header signature`);
    const local = [4, 6, 8, 10, 12].map((o) => buf.readUInt16LE(l + o)).concat([14, 18, 22].map((o) => buf.readUInt32LE(l + o)));
    assert.deepEqual(local, [e.needed, e.flags, e.method, e.time, e.date, e.crc, e.compressedSize, e.size],
      `${e.name}: local and central headers agree`);
    const localNameLen = buf.readUInt16LE(l + 26);
    const localExtraLen = buf.readUInt16LE(l + 28);
    assert.deepEqual(buf.subarray(l + 30, l + 30 + localNameLen), nameBytes, `${e.name}: same name in both headers`);
    e.localExtra = parseExtra(buf.subarray(l + 30 + localNameLen, l + 30 + localNameLen + localExtraLen));
    const start = l + 30 + localNameLen + localExtraLen;
    const data = buf.subarray(start, start + e.compressedSize);
    next = start + e.compressedSize;

    assert.ok(e.method === 0 || e.method === 8, `${e.name}: method ${e.method}`);
    if (e.method === 0) assert.equal(e.compressedSize, e.size, `${e.name}: stored data is the file`);
    e.content = e.method === 8 ? zlib.inflateRawSync(data) : Buffer.from(data);
    assert.equal(e.content.length, e.size, `${e.name}: size`);
    assert.equal(crc32(e.content), e.crc, `${e.name}: CRC-32`);
    entries.push(e);
  }
  assert.equal(next, dirOffset, 'the central directory follows the last entry');
  return entries;
}

/** The Date that MS-DOS date and time fields stand for (local time). */
export function fromDos(date, time) {
  return new Date(1980 + (date >> 9), ((date >> 5) & 15) - 1, date & 31, time >> 11, (time >> 5) & 63, (time & 31) * 2);
}
