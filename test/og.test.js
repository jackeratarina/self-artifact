// Link-preview card renderer: font reader, text wrapping, rasterizer, PNG encoder, card.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { parseFont } from '../src/server/og/ttf.js';
import { Coverage, Canvas } from '../src/server/og/raster.js';
import { encodePng, crc32 } from '../src/server/og/png.js';
import { renderCard, wrapText, cleanText, CARD_WIDTH, CARD_HEIGHT } from '../src/server/og/card.js';

const FONT_DIR = new URL('../src/server/og/fonts/', import.meta.url);
const bold = parseFont(fs.readFileSync(new URL('BeVietnamPro-Bold.ttf', FONT_DIR)));

/** Independent PNG decoder for 8-bit RGB with any of the five filters; checks every CRC. */
export function decodePng(buf) {
  assert.deepEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  let p = 8;
  let width = 0;
  let height = 0;
  const idat = [];
  const types = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p);
    const type = buf.toString('latin1', p + 4, p + 8);
    const data = buf.subarray(p + 8, p + 8 + len);
    assert.equal(buf.readUInt32BE(p + 8 + len), crc32(buf.subarray(p + 4, p + 8 + len)), `${type} CRC`);
    types.push(type);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      assert.equal(data[8], 8);
      assert.equal(data[9], 2);
    }
    if (type === 'IDAT') idat.push(data);
    p += 12 + len;
  }
  assert.deepEqual([types[0], types.at(-1)], ['IHDR', 'IEND']);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * 3;
  const px = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let i = 0; i < stride; i++) {
      const v = raw[y * (stride + 1) + 1 + i];
      const a = i >= 3 ? px[y * stride + i - 3] : 0;
      const b = y > 0 ? px[(y - 1) * stride + i] : 0;
      const c = y > 0 && i >= 3 ? px[(y - 1) * stride + i - 3] : 0;
      let pred = 0;
      if (filter === 1) pred = a;
      else if (filter === 2) pred = b;
      else if (filter === 3) pred = (a + b) >> 1;
      else if (filter === 4) {
        const pp = a + b - c;
        const pa = Math.abs(pp - a);
        const pb = Math.abs(pp - b);
        const pc = Math.abs(pp - c);
        pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      px[y * stride + i] = (v + pred) & 0xff;
    }
  }
  return { width, height, pixel: (x, y) => [...px.subarray((y * width + x) * 3, (y * width + x) * 3 + 3)] };
}

describe('TrueType reader', () => {
  test('all bundled fonts parse and map Latin and Vietnamese letters', () => {
    for (const name of ['BeVietnamPro-Bold.ttf', 'BeVietnamPro-Medium.ttf', 'BeVietnamPro-Regular.ttf']) {
      const f = parseFont(fs.readFileSync(new URL(name, FONT_DIR)));
      assert.equal(f.unitsPerEm, 1000, name);
      for (const ch of 'AzĐđơưệỹẪ…·') assert.ok(f.glyphId(ch.codePointAt(0)) > 0, `${name} has ${ch}`);
      assert.equal(f.glyphId(0x1f600), 0, 'no emoji: glyph 0');
    }
  });

  test('outlines: simple and composite glyphs, metrics', () => {
    const a = bold.glyphId('A'.codePointAt(0));
    assert.ok(bold.advance(a) > 400);
    assert.ok(bold.contours(a).length >= 2, 'A has an outer and an inner contour');
    const e = bold.glyphId('ệ'.codePointAt(0)); // e + circumflex + dot below, usually a composite
    const box = bold.bbox(e);
    const pts = bold.contours(e).flat();
    assert.ok(bold.contours(e).length >= 3);
    assert.ok(pts.some((p) => p.y < 0), 'dot below the baseline');
    assert.ok(pts.some((p) => p.y > 600), 'circumflex above the x-height');
    assert.ok(Math.min(...pts.map((p) => p.y)) >= box.yMin - 1 && Math.max(...pts.map((p) => p.y)) <= box.yMax + 1);
    assert.deepEqual(bold.contours(bold.glyphId(32)), [], 'space has no outline');
  });

  test('rejects fonts without TrueType outlines', () => {
    const fake = Buffer.alloc(12);
    assert.throws(() => parseFont(fake), /no cmap table/);
  });
});

describe('text', () => {
  test('cleanText: NFC, single spaces, no control or bidi characters', () => {
    assert.equal(cleanText('  Phu\u031b\u0301o\u031b\u0300ng \n\t án\u202e  '), 'Phứờng án');
    assert.equal(cleanText(null), '');
  });

  test('wrapText: wraps on spaces, breaks long words, truncates with an ellipsis', () => {
    assert.deepEqual(wrapText(bold, 'Short title', 60, 1000, 3), { lines: ['Short title'], truncated: false });
    const long = 'Điểm F-Point hoạt động thế nào và các trường hợp ngoại lệ khi hoàn trả đơn hàng trong hệ thống';
    const w = wrapText(bold, long, 60, 600, 2);
    assert.equal(w.lines.length, 2);
    assert.equal(w.truncated, true);
    assert.ok(w.lines[1].endsWith('…'));
    const word = wrapText(bold, 'x'.repeat(200), 40, 300, 5);
    assert.ok(w.lines.every((l) => l.length > 0));
    assert.ok(word.lines.length > 1 && word.lines.length <= 5);
  });
});

describe('rasterizer and PNG', () => {
  test('coverage is exact for axis-aligned edges', () => {
    const c = new Coverage(10, 10);
    c.polygon([[2, 2], [6.5, 2], [6.5, 6], [2, 6]]);
    const v = c.values();
    assert.equal(v[3 * 10 + 1], 0);
    assert.equal(v[3 * 10 + 2], 1);
    assert.equal(v[3 * 10 + 5], 1);
    assert.ok(Math.abs(v[3 * 10 + 6] - 0.5) < 1e-6, 'half-covered column');
    assert.equal(v[3 * 10 + 7], 0);
    assert.equal(v[1 * 10 + 3], 0);
    assert.equal(v[6 * 10 + 3], 0);
  });

  test('PNG round trip', () => {
    const canvas = new Canvas(7, 5);
    canvas.gradient([10, 20, 30], [200, 150, 100]);
    const cov = new Coverage(3, 3);
    cov.polygon([[0, 0], [3, 0], [3, 3], [0, 3]]);
    canvas.blend(cov, 2, 1, [255, 0, 0]);
    const png = decodePng(encodePng(7, 5, canvas.px));
    assert.equal(png.width, 7);
    assert.equal(png.height, 5);
    assert.deepEqual(png.pixel(3, 2), [255, 0, 0]);
    assert.deepEqual(png.pixel(0, 0), [10, 20, 30]);
    assert.deepEqual(png.pixel(6, 4), canvas.pixel(6, 4));
  });
});

describe('card', () => {
  test('1200×630 PNG with the title drawn on the tinted background', () => {
    const buf = renderCard({
      title: 'Phương án đổi CIDR mesh ZTNA', description: 'Mô tả ngắn', details: 'Updated 29 Nov 2026, 18:12 GMT+7 · Version 2',
      host: 'artifact.example.com', tint: 4, initial: 'P',
    });
    const png = decodePng(buf);
    assert.equal(png.width, CARD_WIDTH);
    assert.equal(png.height, CARD_HEIGHT);
    // Title row: some pixels are (near) white text, background stays the dark blue tint.
    let white = 0;
    for (let x = 80; x < 1120; x += 2) {
      for (let y = 250; y < 330; y += 2) {
        const [r, g, b] = png.pixel(x, y);
        if (r > 230 && g > 230 && b > 230) white++;
      }
    }
    assert.ok(white > 200, `title pixels: ${white}`);
    const [r, g, b] = png.pixel(40, 600);
    assert.ok(b > r && b > g, 'blue tint background');
  });

  test('handles empty, hostile and unsupported input', () => {
    for (const card of [{}, { title: '' }, { title: '😀😀😀' }, { title: 'x'.repeat(500), description: 'y '.repeat(400), tint: -3 },
      { title: '<script>\u0000\u202e', initial: '' }]) {
      const png = decodePng(renderCard(card));
      assert.equal(png.width, CARD_WIDTH);
    }
  });
});
