// ZIP writer (src/server/zip.js): round trips through a minimal reader, stored vs deflated,
// UTF-8 names, the folder prefix, DOS time, backpressure, failures, the zip64 refusal and slugs.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { Writable } from 'node:stream';
import {
  planZip, writeZip, slugify, dosDateTime, tableCrc32, crc32 as writerCrc32, ZipLimitError, ZipAbortedError,
} from '../src/server/zip.js';
import { zipFileName } from '../src/cli/refs.js';
import { readZip, crc32, fromDos } from './helpers/zip-reader.js';

const DATE = new Date('2026-11-30T07:49:57.000Z');

/** A Writable that keeps what it gets; with `delay` every write completes on a later turn. */
function collector({ highWaterMark = 16 * 1024, delay = false } = {}) {
  const chunks = [];
  const out = new Writable({
    highWaterMark,
    write(chunk, _encoding, callback) {
      chunks.push(chunk);
      if (delay) setImmediate(callback);
      else callback();
    },
  });
  out.bytes = () => Buffer.concat(chunks);
  return out;
}

function fileOf(path, content, type = 'application/octet-stream') {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
  return { path, size: buf.length, type, read: async () => buf };
}

async function zipOf(files, options = { date: DATE }) {
  const out = collector();
  await writeZip(out, planZip(files, options));
  return out.bytes();
}

describe('round trip', () => {
  test('every file comes back byte-identical, in the given order, with matching CRC-32 and sizes', async () => {
    const files = [
      fileOf('index.html', `<!doctype html><title>Hi</title>${'<p>hello</p>'.repeat(400)}`, 'text/html; charset=utf-8'),
      fileOf('css/app.css', 'body { margin: 0 }\n'.repeat(50), 'text/css; charset=utf-8'),
      fileOf('img/logo.png', crypto.randomBytes(1000), 'image/png'),
      fileOf('empty.txt', '', 'text/plain; charset=utf-8'),
      fileOf('data/rows.json', JSON.stringify(Array.from({ length: 5000 }, (_, i) => ({ i }))), 'application/json'),
    ];
    const entries = readZip(await zipOf(files));
    assert.deepEqual(entries.map((e) => e.name), files.map((f) => f.path));
    for (const [i, e] of entries.entries()) assert.deepEqual(e.content, await files[i].read(), e.name);
  });

  test('multi-megabyte files, compressible and not', async () => {
    const text = Buffer.from('lorem ipsum dolor sit amet '.repeat(120_000)); // ~3.2 MB
    const noise = crypto.randomBytes(3 * 1024 * 1024 + 17);
    const entries = readZip(await zipOf([fileOf('big.txt', text, 'text/plain'), fileOf('noise.bin', noise)]));
    assert.deepEqual(entries[0].content, text);
    assert.equal(entries[0].method, 8);
    assert.ok(entries[0].compressedSize < text.length / 50);
    assert.deepEqual(entries[1].content, noise);
    assert.equal(entries[1].method, 0);
  });

  test('UTF-8 names: flag bit 11 on every entry, local and central', async () => {
    const names = ['index.html', 'ảnh đẹp/thư mục.txt', 'Đà Lạt/ghi chú.md', 'emoji 📊.json', '日本語/ファイル.txt', 'my page.html'];
    const entries = readZip(await zipOf(names.map((n) => fileOf(n, `content of ${n}`))));
    assert.deepEqual(entries.map((e) => e.name), names);
    for (const e of entries) assert.equal(e.flags, 0x0800, e.name);
    assert.deepEqual(entries[1].content.toString(), 'content of ảnh đẹp/thư mục.txt');
  });

  test('a folder puts every entry under "<folder>/"', async () => {
    const entries = readZip(await zipOf([fileOf('index.html', 'a'), fileOf('img/x.png', 'b', 'image/png')],
      { folder: 'de-xuat-va-ke-hoach-q4-v3', date: DATE }));
    assert.deepEqual(entries.map((e) => e.name), ['de-xuat-va-ke-hoach-q4-v3/index.html', 'de-xuat-va-ke-hoach-q4-v3/img/x.png']);
    const bare = readZip(await zipOf([fileOf('index.html', 'a')]));
    assert.equal(bare[0].name, 'index.html', 'no folder, no prefix');
  });

  test('deflated only when it helps: compressed types, incompressible data and empty files are stored', async () => {
    const cases = [
      ['text.txt', 'abc '.repeat(1000), 'text/plain; charset=utf-8', 8],
      ['data.json', JSON.stringify({ a: 'x'.repeat(500) }), 'application/json; charset=utf-8', 8],
      ['zeros.png', Buffer.alloc(4000), 'image/png', 0], // would shrink, but PNG data is compressed already
      ['photo.JPG', Buffer.alloc(4000), 'application/octet-stream', 0], // by extension, any case
      ['font.woff2', Buffer.alloc(4000), 'application/octet-stream', 0],
      ['clip.ogg', Buffer.alloc(4000), 'audio/ogg', 0],
      ['movie.bin', Buffer.alloc(4000), 'video/mp4', 0],
      ['bundle.zip', Buffer.alloc(4000), 'application/zip', 0],
      ['noise.txt', crypto.randomBytes(4000), 'text/plain', 0], // deflating would make it bigger
      ['tiny.txt', 'a', 'text/plain', 0],
      ['empty.txt', '', 'text/plain', 0],
    ];
    const entries = readZip(await zipOf(cases.map(([p, content, type]) => fileOf(p, content, type))));
    for (const [i, [p, content, , method]] of cases.entries()) {
      const e = entries[i];
      assert.equal(e.method, method, p);
      assert.equal(e.needed, method === 8 ? 20 : 10, p);
      if (method === 8) assert.ok(e.compressedSize < e.size, p);
      assert.deepEqual(e.content, Buffer.from(content), p);
    }
    assert.equal(entries.at(-1).crc, 0, 'the CRC-32 of nothing is 0');
  });

  test('an archive without files is just the end record', async () => {
    const bytes = await zipOf([]);
    assert.equal(bytes.length, 22);
    assert.deepEqual(readZip(bytes), []);
  });

  test('made by Unix, mode 0644 regular files', async () => {
    const [e] = readZip(await zipOf([fileOf('a.txt', 'x')]));
    assert.equal(e.madeBy >> 8, 3, 'host system: Unix');
    assert.equal(e.madeBy & 0xff, 63, 'spec version 6.3');
    assert.equal(e.external >>> 16, 0o100644);
    assert.equal(e.external & 0xffff, 0);
    assert.equal(e.internal, 0);
  });
});

describe('timestamps', () => {
  test('DOS date and time in local time, 2-second steps; the exact second in the 0x5455 field', async () => {
    const [e] = readZip(await zipOf([fileOf('a.txt', 'x')], { date: DATE }));
    assert.equal(fromDos(e.date, e.time).getTime(), DATE.getTime() - 1000, '07:49:57 is stored as 07:49:56');
    for (const field of [e.extra[0x5455], e.localExtra[0x5455]]) {
      assert.equal(field.length, 5);
      assert.equal(field.readUInt8(0), 1, 'flags: modification time only');
      assert.equal(field.readUInt32LE(1), DATE.getTime() / 1000);
    }
  });

  test('the DOS fields follow the server\'s time zone (TZ)', () => {
    const script = `import { dosDateTime } from ${JSON.stringify(new URL('../src/server/zip.js', import.meta.url).href)};
      process.stdout.write(JSON.stringify(dosDateTime(new Date(${JSON.stringify(DATE.toISOString())}))));`;
    const at = (tz) => JSON.parse(spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, TZ: tz }, encoding: 'utf8',
    }).stdout);
    const dos = (y, mo, d, h, mi, s) => ({ time: (h << 11) | (mi << 5) | (s >> 1), date: ((y - 1980) << 9) | (mo << 5) | d });
    assert.deepEqual(at('UTC'), dos(2026, 11, 30, 7, 49, 56));
    assert.deepEqual(at('Asia/Ho_Chi_Minh'), dos(2026, 11, 30, 14, 49, 56));
    assert.deepEqual(at('America/Los_Angeles'), dos(2026, 11, 29, 23, 49, 56));
  });

  test('dates outside 1980–2107 are clamped; the 0x5455 field is left out when it can\'t hold the time', async () => {
    assert.deepEqual(dosDateTime(new Date(1975, 5, 1, 12, 0, 0)), { time: 0, date: (1 << 5) | 1 });
    assert.deepEqual(dosDateTime(new Date(2200, 0, 1)), { time: (23 << 11) | (59 << 5) | 29, date: (127 << 9) | (12 << 5) | 31 });
    assert.deepEqual(dosDateTime(new Date('not a date')), { time: 0, date: (1 << 5) | 1 });
    for (const date of [new Date('2040-01-01T00:00:00Z'), new Date('1969-12-31T00:00:00Z'), new Date('nope')]) {
      const [e] = readZip(await zipOf([fileOf('a.txt', 'x')], { date }));
      assert.deepEqual(e.extra, {}, String(date));
      assert.deepEqual(e.localExtra, {}, String(date));
    }
  });
});

describe('streaming', () => {
  test('backpressure: the next file is read only once everything before it has drained', async () => {
    const out = collector({ highWaterMark: 1, delay: true });
    const buffered = [];
    const files = Array.from({ length: 5 }, (_, i) => {
      const buf = crypto.randomBytes(10_000 + i);
      return { path: `f${i}.bin`, size: buf.length, read: async () => { buffered.push(out.writableLength); return buf; } };
    });
    await writeZip(out, planZip(files, { date: DATE }));
    assert.deepEqual(buffered, [0, 0, 0, 0, 0]);
    assert.equal(readZip(out.bytes()).length, 5);
  });

  test('a failed read rejects with its error and stops before the central directory', async () => {
    const out = collector();
    const boom = new Error('disk on fire');
    let laterReads = 0;
    const files = [
      fileOf('a.txt', 'first file'),
      { path: 'b.txt', size: 3, read: async () => { throw boom; } },
      { path: 'c.txt', size: 1, read: async () => { laterReads++; return Buffer.from('c'); } },
    ];
    await assert.rejects(writeZip(out, planZip(files)), boom);
    assert.equal(laterReads, 0);
    const bytes = out.bytes();
    assert.equal(bytes.readUInt32LE(0), 0x04034b50, 'the first entry was written');
    assert.equal(bytes.indexOf(Buffer.from('PK\x01\x02', 'latin1')), -1, 'no central directory');
    assert.equal(bytes.indexOf(Buffer.from('PK\x05\x06', 'latin1')), -1, 'no end record');
  });

  test('a read with a different size than planned is an error', async () => {
    const plan = planZip([{ path: 'a.txt', size: 5, read: async () => Buffer.from('abc') }]);
    await assert.rejects(writeZip(collector(), plan), /"a\.txt" has 3 bytes, expected 5/);
  });

  test('an output that closes early rejects with ZipAbortedError instead of hanging, and reads no further', async () => {
    let reads = 0;
    const files = Array.from({ length: 3 }, (_, i) => ({ path: `f${i}`, size: 100, read: async () => { reads++; return Buffer.alloc(100, i); } }));
    const stalled = new Writable({ highWaterMark: 1, write() { /* never calls back: a stalled client */ } });
    const pending = writeZip(stalled, planZip(files));
    setTimeout(() => stalled.destroy(), 20);
    await assert.rejects(pending, ZipAbortedError);
    assert.equal(reads, 1);

    reads = 0;
    const gone = collector();
    gone.destroy();
    await assert.rejects(writeZip(gone, planZip(files)), ZipAbortedError);
    assert.equal(reads, 0, 'nothing is read for an output that is already closed');

    const failing = new Writable({ highWaterMark: 1, write() {} });
    const pending2 = writeZip(failing, planZip(files));
    const err = new Error('socket hang up');
    setTimeout(() => failing.destroy(err), 20);
    await assert.rejects(pending2, err);
    assert.equal(failing.listenerCount('drain') + failing.listenerCount('close'), 0, 'listeners are removed');
  });
});

describe('no zip64: anything that would need it is refused by planZip(), before any read or write', () => {
  const never = () => assert.fail('read() must not be called');
  const file = (path, size) => ({ path, size, read: never });

  test('a file of 4 GiB or more', () => {
    assert.throws(() => planZip([file('huge.bin', 2 ** 32)]), ZipLimitError);
    assert.throws(() => planZip([file('a.bin', 0xffffffff)]), /^ZipLimitError: too large for a zip archive \(zip64 is not supported\): "a\.bin" is larger than 4 GiB$/);
  });

  test('offsets: files that fit one by one but not together', () => {
    assert.throws(() => planZip([file('a.bin', 2 ** 31), file('b.bin', 2 ** 31)]), /the files add up to more than 4 GiB/);
    // One entry = 30-byte header + 5-byte name + 9-byte timestamp + data; the central directory
    // must start at 0xfffffffe at the latest.
    const fits = 0xfffffffe - 44;
    assert.equal(planZip([file('a.bin', fits)], { date: DATE }).entries.length, 1);
    assert.throws(() => planZip([file('a.bin', fits + 1)], { date: DATE }), ZipLimitError);
    // Deflating can't make room: offsets are counted as if every file were stored.
    assert.throws(() => planZip([{ path: 'a.txt', size: fits + 1, type: 'text/plain', read: never }], { date: DATE }), ZipLimitError);
  });

  test('the number of entries', () => {
    const empties = (n) => Array.from({ length: n }, (_, i) => file(`f${i}`, 0));
    assert.equal(planZip(empties(65534)).entries.length, 65534);
    assert.throws(() => planZip(empties(65535)), /65535 files \(at most 65534\)/);
  });

  test('a name longer than 65,535 bytes', () => {
    assert.throws(() => planZip([file('x'.repeat(65530), 0)], { folder: 'folder-v1' }), /longer than 65,535 bytes/);
  });
});

test('CRC-32: the table fallback, zlib.crc32 (when there is one) and a bitwise reference agree', () => {
  assert.equal(tableCrc32(Buffer.from('123456789')), 0xcbf43926);
  assert.equal(tableCrc32(Buffer.alloc(0)), 0);
  for (const len of [1, 7, 1000, 65537]) {
    const buf = crypto.randomBytes(len);
    assert.equal(tableCrc32(buf), crc32(buf), `table, ${len} bytes`);
    assert.equal(writerCrc32(buf), crc32(buf), `writer, ${len} bytes`);
    if (typeof zlib.crc32 === 'function') assert.equal(zlib.crc32(buf), crc32(buf), `zlib, ${len} bytes`);
  }
});

describe('slugs', () => {
  const cases = [
    ['Đề xuất và kế hoạch Q4', 'de-xuat-va-ke-hoach-q4'],
    ['Phương án đổi CIDR', 'phuong-an-doi-cidr'],
    ['ĐƯỜNG ĐI Đà Lạt', 'duong-di-da-lat'],
    ['Tiếng Việt: ắ ằ ẳ ẵ ặ ơ ư ữ ỹ', 'tieng-viet-a-a-a-a-a-o-u-u-y'],
    ['📊 Báo cáo Q3/2026', 'bao-cao-q3-2026'],
    ['  --Hello,   World!--  ', 'hello-world'],
    ['Ünïcödé Ñandú', 'unicode-nandu'],
    ['snake_case.and.dots', 'snake-case-and-dots'],
    ['日本語のタイトル', 'artifact'],
    ['---', 'artifact'],
    ['', 'artifact'],
    [null, 'artifact'],
    [undefined, 'artifact'],
    ['a'.repeat(80), 'a'.repeat(60)],
    ['word '.repeat(20), Array(12).fill('word').join('-')], // the cut lands on a dash, which goes
  ];

  test('ASCII, lowercase, single dashes, at most 60 characters, "artifact" as the fallback', () => {
    for (const [title, slug] of cases) {
      assert.equal(slugify(title), slug, String(title));
      assert.match(slug, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
      assert.ok(slug.length <= 60);
    }
  });

  test('the CLI names the file with the same rule (src/cli/refs.js keeps a copy)', () => {
    const pieces = ['Report', ' và ', 'Đ', 'đổi', '-', '__', '📊', '日本', 'Ö', '  ', '2026', 'x'.repeat(30), '/', 'ǅ', 'ﬁ', 'İ'];
    const titles = cases.map(([t]) => t);
    for (let i = 0; i < 300; i++) titles.push(Array.from({ length: 1 + (i % 9) }, (_, k) => pieces[(i * 7 + k * 13) % pieces.length]).join(''));
    for (const title of titles) assert.equal(zipFileName(title, 3), `${slugify(title)}-v3.zip`, String(title));
  });
});
