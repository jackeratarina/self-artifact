// Minimal TrueType reader for the preview-card renderer: cmap (formats 4 and 12), horizontal
// metrics and glyf outlines (simple and composite glyphs). No hinting, kerning or shaping, so
// text is normalized to NFC first and precomposed Vietnamese letters come from the cmap directly.

const MAX_COMPOSITE_DEPTH = 8;

/**
 * @param {Buffer} buf  a TrueType font file (glyf outlines)
 * @returns {{ unitsPerEm: number, ascender: number, descender: number, glyphId(cp: number): number,
 *   advance(gid: number): number, bbox(gid: number): {xMin,yMin,xMax,yMax}|null,
 *   contours(gid: number): {x: number, y: number, on: boolean}[][] }}
 */
export function parseFont(buf) {
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const tables = {};
  const numTables = v.getUint16(4);
  for (let i = 0; i < numTables; i++) {
    const rec = 12 + 16 * i;
    const tag = String.fromCharCode(buf[rec], buf[rec + 1], buf[rec + 2], buf[rec + 3]);
    tables[tag] = v.getUint32(rec + 8);
  }
  for (const t of ['cmap', 'head', 'hhea', 'hmtx', 'loca', 'glyf', 'maxp']) {
    if (tables[t] === undefined) throw new Error(`font has no ${t} table (only TrueType outlines are supported)`);
  }
  const unitsPerEm = v.getUint16(tables.head + 18);
  const longLoca = v.getInt16(tables.head + 50) === 1;
  const ascender = v.getInt16(tables.hhea + 4);
  const descender = v.getInt16(tables.hhea + 6);
  const numberOfHMetrics = v.getUint16(tables.hhea + 34);
  const numGlyphs = v.getUint16(tables.maxp + 4);
  const lookup = parseCmap(v, tables.cmap);

  const glyphRange = (gid) => {
    if (gid < 0 || gid >= numGlyphs) return null;
    const at = (i) => (longLoca ? v.getUint32(tables.loca + 4 * i) : v.getUint16(tables.loca + 2 * i) * 2);
    const start = at(gid);
    const end = at(gid + 1);
    return end > start ? tables.glyf + start : null; // empty glyph (e.g. space)
  };

  const advance = (gid) => {
    const i = Math.min(gid, numberOfHMetrics - 1);
    return v.getUint16(tables.hmtx + 4 * i);
  };

  const bbox = (gid) => {
    const o = glyphRange(gid);
    if (o === null) return null;
    return { xMin: v.getInt16(o + 2), yMin: v.getInt16(o + 4), xMax: v.getInt16(o + 6), yMax: v.getInt16(o + 8) };
  };

  const cache = new Map();
  function contours(gid, depth = 0) {
    if (cache.has(gid)) return cache.get(gid);
    const o = glyphRange(gid);
    let result = [];
    if (o !== null) {
      const n = v.getInt16(o);
      result = n >= 0 ? simpleGlyph(v, o, n) : compositeGlyph(v, o, depth, contours);
    }
    if (depth === 0) cache.set(gid, result);
    return result;
  }

  return {
    unitsPerEm,
    ascender,
    descender,
    numGlyphs,
    glyphId: (cp) => lookup(cp),
    advance,
    bbox,
    contours: (gid) => contours(gid, 0),
  };
}

function parseCmap(v, base) {
  const count = v.getUint16(base + 2);
  let best = null;
  let bestRank = -1;
  for (let i = 0; i < count; i++) {
    const platform = v.getUint16(base + 4 + 8 * i);
    const encoding = v.getUint16(base + 6 + 8 * i);
    const offset = base + v.getUint32(base + 8 + 8 * i);
    const format = v.getUint16(offset);
    // Prefer full-Unicode format 12, then BMP format 4, from Windows or Unicode platforms.
    let rank = -1;
    if (format === 12 && (platform === 0 || (platform === 3 && encoding === 10))) rank = 2;
    else if (format === 4 && (platform === 0 || (platform === 3 && encoding === 1))) rank = 1;
    if (rank > bestRank) {
      best = { format, offset };
      bestRank = rank;
    }
  }
  if (!best) throw new Error('font has no usable Unicode cmap');
  const o = best.offset;
  if (best.format === 12) {
    const groups = v.getUint32(o + 12);
    return (cp) => {
      let lo = 0;
      let hi = groups - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const g = o + 16 + 12 * mid;
        const start = v.getUint32(g);
        const end = v.getUint32(g + 4);
        if (cp < start) hi = mid - 1;
        else if (cp > end) lo = mid + 1;
        else return v.getUint32(g + 8) + (cp - start);
      }
      return 0;
    };
  }
  const segCount = v.getUint16(o + 6) / 2;
  const ends = o + 14;
  const starts = ends + 2 * segCount + 2;
  const deltas = starts + 2 * segCount;
  const rangeOffsets = deltas + 2 * segCount;
  return (cp) => {
    if (cp > 0xffff) return 0;
    let lo = 0;
    let hi = segCount - 1;
    while (lo < hi) { // first segment whose end >= cp
      const mid = (lo + hi) >> 1;
      if (v.getUint16(ends + 2 * mid) < cp) lo = mid + 1;
      else hi = mid;
    }
    const start = v.getUint16(starts + 2 * lo);
    if (cp < start || cp > v.getUint16(ends + 2 * lo)) return 0;
    const delta = v.getInt16(deltas + 2 * lo);
    const ro = v.getUint16(rangeOffsets + 2 * lo);
    if (ro === 0) return (cp + delta) & 0xffff;
    const g = v.getUint16(rangeOffsets + 2 * lo + ro + 2 * (cp - start));
    return g === 0 ? 0 : (g + delta) & 0xffff;
  };
}

function simpleGlyph(v, o, numberOfContours) {
  const endPts = [];
  for (let i = 0; i < numberOfContours; i++) endPts.push(v.getUint16(o + 10 + 2 * i));
  const numPoints = numberOfContours ? endPts[numberOfContours - 1] + 1 : 0;
  let p = o + 10 + 2 * numberOfContours;
  p += 2 + v.getUint16(p); // skip instructions
  const flags = new Uint8Array(numPoints);
  for (let i = 0; i < numPoints;) {
    const f = v.getUint8(p++);
    flags[i++] = f;
    if (f & 8) {
      let repeat = v.getUint8(p++);
      while (repeat-- > 0 && i < numPoints) flags[i++] = f;
    }
  }
  const xs = new Int32Array(numPoints);
  const ys = new Int32Array(numPoints);
  let x = 0;
  for (let i = 0; i < numPoints; i++) {
    const f = flags[i];
    if (f & 2) {
      const d = v.getUint8(p++);
      x += f & 16 ? d : -d;
    } else if (!(f & 16)) {
      x += v.getInt16(p);
      p += 2;
    }
    xs[i] = x;
  }
  let y = 0;
  for (let i = 0; i < numPoints; i++) {
    const f = flags[i];
    if (f & 4) {
      const d = v.getUint8(p++);
      y += f & 32 ? d : -d;
    } else if (!(f & 32)) {
      y += v.getInt16(p);
      p += 2;
    }
    ys[i] = y;
  }
  const out = [];
  let start = 0;
  for (const end of endPts) {
    const c = [];
    for (let i = start; i <= end; i++) c.push({ x: xs[i], y: ys[i], on: (flags[i] & 1) === 1 });
    if (c.length) out.push(c);
    start = end + 1;
  }
  return out;
}

function compositeGlyph(v, o, depth, contoursOf) {
  if (depth >= MAX_COMPOSITE_DEPTH) return [];
  const out = [];
  let p = o + 10;
  for (;;) {
    const flags = v.getUint16(p);
    const gid = v.getUint16(p + 2);
    p += 4;
    let arg1;
    let arg2;
    if (flags & 0x0001) { // ARG_1_AND_2_ARE_WORDS
      arg1 = flags & 0x0002 ? v.getInt16(p) : v.getUint16(p);
      arg2 = flags & 0x0002 ? v.getInt16(p + 2) : v.getUint16(p + 2);
      p += 4;
    } else {
      arg1 = flags & 0x0002 ? v.getInt8(p) : v.getUint8(p);
      arg2 = flags & 0x0002 ? v.getInt8(p + 1) : v.getUint8(p + 1);
      p += 2;
    }
    let a = 1;
    let b = 0;
    let c = 0;
    let d = 1;
    const f2dot14 = (at) => v.getInt16(at) / 16384;
    if (flags & 0x0008) { // WE_HAVE_A_SCALE
      a = d = f2dot14(p);
      p += 2;
    } else if (flags & 0x0040) { // WE_HAVE_AN_X_AND_Y_SCALE
      a = f2dot14(p);
      d = f2dot14(p + 2);
      p += 4;
    } else if (flags & 0x0080) { // WE_HAVE_A_TWO_BY_TWO
      a = f2dot14(p);
      b = f2dot14(p + 2);
      c = f2dot14(p + 4);
      d = f2dot14(p + 6);
      p += 8;
    }
    const component = contoursOf(gid, depth + 1).map((contour) => contour.map((pt) => ({
      x: a * pt.x + c * pt.y, y: b * pt.x + d * pt.y, on: pt.on,
    })));
    let dx = 0;
    let dy = 0;
    if (flags & 0x0002) { // ARGS_ARE_XY_VALUES
      dx = arg1;
      dy = arg2;
    } else { // point matching: parent point arg1 lands on component point arg2
      const parentPts = out.flat();
      const compPts = component.flat();
      if (parentPts[arg1] && compPts[arg2]) {
        dx = parentPts[arg1].x - compPts[arg2].x;
        dy = parentPts[arg1].y - compPts[arg2].y;
      }
    }
    for (const contour of component) out.push(contour.map((pt) => ({ x: pt.x + dx, y: pt.y + dy, on: pt.on })));
    if (!(flags & 0x0020)) break; // MORE_COMPONENTS
  }
  return out;
}
