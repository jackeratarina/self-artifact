// PNG encoder for 8-bit RGB images (Paeth filter on every row) and a decoder for the 8-bit,
// non-interlaced PNGs that image models return. zlib from node:zlib.
import zlib from 'node:zlib';

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** @param {Uint8Array} rgb  width * height * 3 bytes */
export function encodePng(width, height, rgb) {
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const out = y * (stride + 1);
    raw[out] = 4; // Paeth
    const cur = y * stride;
    const prev = cur - stride;
    for (let i = 0; i < stride; i++) {
      const left = i >= 3 ? rgb[cur + i - 3] : 0;
      const up = y > 0 ? rgb[prev + i] : 0;
      const upLeft = y > 0 && i >= 3 ? rgb[prev + i - 3] : 0;
      raw[out + 1 + i] = (rgb[cur + i] - paeth(left, up, upLeft)) & 0xff;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const MAX_SIDE = 4096;
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }; // grey, RGB, palette, grey+alpha, RGBA

/**
 * Decode an 8-bit, non-interlaced PNG into RGB (alpha is blended onto white).
 * @param {Buffer} buf
 * @returns {{ width: number, height: number, rgb: Uint8Array }}
 * @throws {Error} on anything else (16-bit, interlaced, damaged, too large)
 */
export function decodePng(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8 || !buf.subarray(0, 8).equals(SIGNATURE)) throw new Error('not a PNG');
  let width = 0;
  let height = 0;
  let type = -1;
  let palette = null;
  const idat = [];
  for (let i = 8; i + 8 <= buf.length;) {
    const len = buf.readUInt32BE(i);
    const name = buf.toString('latin1', i + 4, i + 8);
    const end = i + 12 + len;
    if (end > buf.length) throw new Error('truncated PNG');
    const data = buf.subarray(i + 8, i + 8 + len);
    if (crc32(buf.subarray(i + 4, i + 8 + len)) !== buf.readUInt32BE(i + 8 + len)) throw new Error(`bad PNG checksum in ${name}`);
    if (name === 'IHDR') {
      if (len !== 13) throw new Error('bad PNG header');
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      const depth = data[8];
      type = data[9];
      if (depth !== 8 || !(type in CHANNELS)) throw new Error('only 8-bit PNGs are supported');
      if (data[10] !== 0 || data[11] !== 0) throw new Error('unsupported PNG compression or filter method');
      if (data[12] !== 0) throw new Error('interlaced PNGs are not supported');
      if (width < 1 || height < 1 || width > MAX_SIDE || height > MAX_SIDE) throw new Error('PNG is too large');
    } else if (name === 'PLTE') {
      palette = data;
    } else if (name === 'IDAT') {
      idat.push(data);
    } else if (name === 'IEND') {
      break;
    }
    i = end;
  }
  if (type < 0 || !idat.length) throw new Error('PNG has no image data');
  if (type === 3 && !palette) throw new Error('PNG palette missing');
  const ch = CHANNELS[type];
  const stride = width * ch;
  const expected = (stride + 1) * height;
  let raw;
  try {
    raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: expected + 1 });
  } catch {
    throw new Error('damaged PNG data');
  }
  if (raw.length < expected) throw new Error('truncated PNG data');
  const px = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const out = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? px[out + x - ch] : 0;
      const b = y > 0 ? px[out - stride + x] : 0;
      const c = y > 0 && x >= ch ? px[out - stride + x - ch] : 0;
      const v = raw[src + x];
      switch (filter) {
        case 0: px[out + x] = v; break;
        case 1: px[out + x] = v + a; break;
        case 2: px[out + x] = v + b; break;
        case 3: px[out + x] = v + ((a + b) >> 1); break;
        case 4: px[out + x] = v + paeth(a, b, c); break;
        default: throw new Error('bad PNG row filter');
      }
    }
  }
  const rgb = new Uint8Array(width * height * 3);
  for (let p = 0; p < width * height; p++) {
    let r;
    let g;
    let b;
    let alpha = 255;
    if (type === 2 || type === 6) {
      r = px[p * ch]; g = px[p * ch + 1]; b = px[p * ch + 2];
      if (type === 6) alpha = px[p * ch + 3];
    } else if (type === 3) {
      const k = px[p] * 3;
      if (k + 2 >= palette.length) throw new Error('PNG palette index out of range');
      r = palette[k]; g = palette[k + 1]; b = palette[k + 2];
    } else {
      r = g = b = px[p * ch];
      if (type === 4) alpha = px[p * ch + 1];
    }
    if (alpha !== 255) {
      const t = alpha / 255;
      r = r * t + 255 * (1 - t) + 0.5;
      g = g * t + 255 * (1 - t) + 0.5;
      b = b * t + 255 * (1 - t) + 0.5;
    }
    rgb[p * 3] = r;
    rgb[p * 3 + 1] = g;
    rgb[p * 3 + 2] = b;
  }
  return { width, height, rgb };
}
