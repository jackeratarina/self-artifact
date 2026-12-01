// Link-preview card (Open Graph image) for an artifact: 1200×630 PNG with the title, description,
// update time, version and server. Rendered with the bundled Be Vietnam Pro fonts (SIL OFL 1.1, see
// fonts/OFL.txt) by a small TrueType reader and rasterizer, so the server keeps zero dependencies.
import fs from 'node:fs';
import { parseFont } from './ttf.js';
import { Canvas, Coverage, roundedRect, circle } from './raster.js';
import { encodePng } from './png.js';

export const CARD_WIDTH = 1200;
export const CARD_HEIGHT = 630;
const MARGIN = 80;
const WHITE = [255, 255, 255];

// The gallery's letter-tile tints (app.css --tN-bg / --tN-fg), indexed like tintIndex().
const TINTS = [
  { bg: [0xfb, 0xe8, 0xe0], fg: [0x9a, 0x44, 0x26] },
  { bg: [0xf9, 0xee, 0xd3], fg: [0x85, 0x57, 0x00] },
  { bg: [0xe4, 0xf0, 0xda], fg: [0x3d, 0x6a, 0x1b] },
  { bg: [0xd9, 0xef, 0xec], fg: [0x0d, 0x67, 0x60] },
  { bg: [0xe2, 0xe9, 0xfb], fg: [0x28, 0x46, 0xa3] },
  { bg: [0xee, 0xe5, 0xfa], fg: [0x69, 0x2f, 0xae] },
];

let fonts = null;
function loadFonts() {
  if (!fonts) {
    const read = (name) => parseFont(fs.readFileSync(new URL(`./fonts/${name}`, import.meta.url)));
    fonts = {
      bold: read('BeVietnamPro-Bold.ttf'),
      medium: read('BeVietnamPro-Medium.ttf'),
      regular: read('BeVietnamPro-Regular.ttf'),
    };
  }
  return fonts;
}

/** NFC, one line, no control characters. */
export function cleanText(s) {
  return String(s ?? '')
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Glyphs of one line at `size` px: [{ gid, x }] and the total width. Unknown characters are skipped. */
export function shape(font, text, size) {
  const scale = size / font.unitsPerEm;
  const glyphs = [];
  let x = 0;
  for (const ch of text) {
    const gid = font.glyphId(ch.codePointAt(0));
    if (gid === 0) continue;
    glyphs.push({ gid, x });
    x += font.advance(gid) * scale;
  }
  return { glyphs, width: x };
}

const width = (font, text, size) => shape(font, text, size).width;

/** Fit `text` into at most `maxLines` lines of `maxWidth` px; returns { lines, truncated }. */
export function wrapText(font, text, size, maxWidth, maxLines) {
  const words = cleanText(text).split(' ').filter(Boolean);
  const lines = [];
  let line = '';
  let truncated = false;
  const pushLine = (l) => {
    if (lines.length < maxLines) lines.push(l);
    else truncated = true;
  };
  for (let word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (width(font, candidate, size) <= maxWidth) {
      line = candidate;
      continue;
    }
    if (line) {
      pushLine(line);
      line = '';
    }
    while (width(font, word, size) > maxWidth) { // a single word wider than the line: break it
      let cut = word.length;
      while (cut > 1 && width(font, word.slice(0, cut), size) > maxWidth) cut--;
      pushLine(word.slice(0, cut));
      word = word.slice(cut);
    }
    line = word;
  }
  if (line) pushLine(line);
  if (truncated && lines.length) {
    let last = lines[lines.length - 1];
    while (last && width(font, `${last}…`, size) > maxWidth) last = last.slice(0, -1).trimEnd();
    lines[lines.length - 1] = `${last}…`;
  }
  return { lines, truncated };
}

/** Like wrapText, but lines break only between " · " separated parts (a part too long is wrapped). */
function wrapParts(font, text, size, maxWidth, maxLines) {
  const parts = cleanText(text).split(' · ').filter(Boolean);
  const lines = [];
  for (const part of parts) {
    const last = lines.length ? `${lines[lines.length - 1]} · ${part}` : null;
    if (last && width(font, last, size) <= maxWidth) lines[lines.length - 1] = last;
    else lines.push(part);
  }
  if (lines.length <= maxLines && lines.every((l) => width(font, l, size) <= maxWidth)) return lines;
  return wrapText(font, text, size, maxWidth, maxLines).lines;
}

/** Draw one line of text with its baseline at (x, baseline). */
function drawLine(canvas, font, text, size, x, baseline, color, alpha = 1) {
  const { glyphs, width: w } = shape(font, text, size);
  if (!glyphs.length) return;
  const scale = size / font.unitsPerEm;
  const pad = 2;
  const above = Math.ceil(size * 1.3);
  const below = Math.ceil(size * 0.5);
  const ox = Math.floor(x) - pad;
  const oy = Math.floor(baseline) - above;
  const cov = new Coverage(w + 2 * pad + 2, above + below);
  const fx = x - ox;
  const fy = baseline - oy;
  for (const g of glyphs) {
    for (const contour of font.contours(g.gid)) {
      const pts = contour.map((p) => ({ x: fx + g.x + p.x * scale, y: fy - p.y * scale, on: p.on }));
      tracePath(cov, pts);
    }
  }
  canvas.blend(cov, ox, oy, color, alpha);
}

/** TrueType contour (quadratic, with implied on-curve points) → lines and quads. */
function tracePath(cov, pts) {
  const n = pts.length;
  if (n < 2) return;
  const first = pts.findIndex((p) => p.on);
  let seq;
  if (first === -1) {
    const a = pts[n - 1];
    const b = pts[0];
    seq = [{ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, on: true }, ...pts];
  } else {
    seq = [...pts.slice(first), ...pts.slice(0, first)];
  }
  const start = seq[0];
  let px = start.x;
  let py = start.y;
  let ctrl = null;
  for (let i = 1; i <= seq.length; i++) {
    const p = i === seq.length ? start : seq[i];
    if (p.on) {
      if (ctrl) cov.quad(px, py, ctrl.x, ctrl.y, p.x, p.y);
      else cov.line(px, py, p.x, p.y);
      ctrl = null;
      px = p.x;
      py = p.y;
    } else {
      if (ctrl) {
        const mx = (ctrl.x + p.x) / 2;
        const my = (ctrl.y + p.y) / 2;
        cov.quad(px, py, ctrl.x, ctrl.y, mx, my);
        px = mx;
        py = my;
      }
      ctrl = p;
    }
  }
}

function fillShape(canvas, points, color, alpha = 1) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of points) {
    minX = Math.min(minX, x); minY = Math.min(minY, y);
    maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
  }
  const ox = Math.floor(minX) - 1;
  const oy = Math.floor(minY) - 1;
  const cov = new Coverage(maxX - ox + 2, maxY - oy + 2);
  cov.polygon(points.map(([x, y]) => [x - ox, y - oy]));
  canvas.blend(cov, ox, oy, color, alpha);
}

const darken = (c, f) => c.map((v) => Math.round(v * f));

/** A padlock centred in the tile at (x, y) of size `tile` (used for passcode-protected cards). */
function drawLock(canvas, x, y, tile, color, hole) {
  const cx = x + tile / 2;
  const bodyW = 44;
  const bodyH = 34;
  const bodyTop = y + 46;
  const arcY = y + 36;
  const outer = 15;
  const inner = 9;
  const legEnd = bodyTop + 4;
  const steps = 24;
  // Shackle: one U-shaped polygon (outer arc over the top, back along the inner arc).
  const shackle = [[cx - outer, legEnd], [cx - outer, arcY]];
  for (let i = 1; i < steps; i++) {
    const a = Math.PI + (Math.PI * i) / steps;
    shackle.push([cx + outer * Math.cos(a), arcY + outer * Math.sin(a)]);
  }
  shackle.push([cx + outer, arcY], [cx + outer, legEnd], [cx + inner, legEnd], [cx + inner, arcY]);
  for (let i = steps - 1; i > 0; i--) {
    const a = Math.PI + (Math.PI * i) / steps;
    shackle.push([cx + inner * Math.cos(a), arcY + inner * Math.sin(a)]);
  }
  shackle.push([cx - inner, arcY], [cx - inner, legEnd]);
  fillShape(canvas, shackle, color);
  fillShape(canvas, roundedRect(cx - bodyW / 2, bodyTop, bodyW, bodyH, 6), color);
  fillShape(canvas, circle(cx, bodyTop + 14, 4.5, 32), hole);
  fillShape(canvas, roundedRect(cx - 2, bodyTop + 15, 4, 10, 1.5, 4), hole);
}

// With a picture, it sits on the right in a rounded square and the text column narrows.
const PIC_SIZE = 450;
const PIC_RIGHT = 70;
const PIC_GAP = 48;

/**
 * @param {object} card
 * @param {string} card.title
 * @param {string} [card.description]
 * @param {string} [card.details]   e.g. "Updated 29 Nov 2026, 18:29 GMT+7 · Version 2"
 * @param {string} [card.host]      e.g. "artifact.example.com"
 * @param {number} [card.tint]      0..5, the gallery tile tint
 * @param {string} [card.initial]   letter for the tile
 * @param {boolean} [card.lock]     draw a padlock in the tile instead of the letter
 * @param {{ width: number, height: number, rgb: Uint8Array }} [picture]  cover picture (decodePng)
 * @returns {Buffer} PNG
 */
export function renderCard({ title, description = '', details = '', host = '', tint = 0, initial = '', lock = false } = {}, picture = null) {
  const f = loadFonts();
  const t = TINTS[((tint % TINTS.length) + TINTS.length) % TINTS.length];
  const canvas = new Canvas(CARD_WIDTH, CARD_HEIGHT);
  canvas.gradient(darken(t.fg, 1.0), darken(t.fg, 0.45));
  fillShape(canvas, circle(CARD_WIDTH - 90, 40, 300), WHITE, 0.06);
  fillShape(canvas, circle(CARD_WIDTH - 250, CARD_HEIGHT + 60, 200), WHITE, 0.05);

  let maxWidth = CARD_WIDTH - 2 * MARGIN;
  if (picture) {
    const px = CARD_WIDTH - PIC_RIGHT - PIC_SIZE;
    const py = Math.round((CARD_HEIGHT - PIC_SIZE) / 2);
    const ring = 8;
    fillShape(canvas, roundedRect(px - ring, py - ring, PIC_SIZE + 2 * ring, PIC_SIZE + 2 * ring, 36 + ring), WHITE, 0.16);
    const mask = new Coverage(PIC_SIZE, PIC_SIZE);
    mask.polygon(roundedRect(0, 0, PIC_SIZE, PIC_SIZE, 36));
    canvas.image(picture, px, py, PIC_SIZE, PIC_SIZE, mask);
    maxWidth = px - PIC_GAP - MARGIN;
  }

  // Tile with the initial, brand and host.
  const tile = 96;
  fillShape(canvas, roundedRect(MARGIN, MARGIN - 8, tile, tile, 24), t.bg);
  if (lock) {
    drawLock(canvas, MARGIN, MARGIN - 8, tile, t.fg, t.bg);
  } else {
    const letter = cleanText(initial).slice(0, 2) || '?';
    const letterSize = 54;
    const lw = width(f.bold, letter, letterSize);
    const gid = f.bold.glyphId(letter.codePointAt(0));
    const box = gid ? f.bold.bbox(gid) : null;
    const scale = letterSize / f.bold.unitsPerEm;
    const mid = box ? ((box.yMax + box.yMin) / 2) * scale : letterSize * 0.36;
    drawLine(canvas, f.bold, letter, letterSize, MARGIN + (tile - lw) / 2, MARGIN - 8 + tile / 2 + mid, t.fg);
  }
  const textX = MARGIN + tile + 28;
  const headWidth = MARGIN + maxWidth - textX;
  drawLine(canvas, f.medium, 'self-artifact', 32, textX, MARGIN + 30, WHITE, 0.92);
  if (host) drawLine(canvas, f.regular, wrapText(f.regular, host, 26, headWidth, 1).lines[0] || '', 26, textX, MARGIN + 72, WHITE, 0.68);

  // Title: the largest size that fits in 3 lines, else the smallest size, truncated.
  const titleText = cleanText(title) || 'Untitled';
  const sizes = picture ? [64, 56, 50, 44] : [76, 68, 60, 52];
  let size = sizes[sizes.length - 1];
  let wrapped = null;
  for (const s of sizes) {
    const w = wrapText(f.bold, titleText, s, maxWidth, 3);
    if (!w.truncated || s === sizes[sizes.length - 1]) {
      size = s;
      wrapped = w;
      break;
    }
  }
  const lineHeight = Math.round(size * 1.2);
  let baseline = 236 + Math.round(size * 0.92);
  for (const l of wrapped.lines) {
    drawLine(canvas, f.bold, l, size, MARGIN, baseline, WHITE);
    baseline += lineHeight;
  }

  // Details at the bottom (two lines when the column is narrow), the description above them if
  // there is room.
  const detailsSize = picture ? 24 : 28;
  const detailsLineHeight = Math.round(detailsSize * 1.35);
  const detailLines = !cleanText(details) ? []
    : picture ? wrapParts(f.medium, details, detailsSize, maxWidth, 2)
      : wrapText(f.medium, details, detailsSize, maxWidth, 1).lines;
  const lastDetailsBaseline = CARD_HEIGHT - MARGIN + 6;
  const detailsBaseline = lastDetailsBaseline - (Math.max(1, detailLines.length) - 1) * detailsLineHeight;
  const descSize = picture ? 28 : 32;
  const descLineHeight = picture ? 40 : 44;
  let descBaseline = baseline - lineHeight + 30 + descLineHeight;
  const room = Math.floor((detailsBaseline - 64 - descBaseline) / descLineHeight) + 1;
  if (cleanText(description) && room > 0) {
    for (const l of wrapText(f.regular, description, descSize, maxWidth, Math.min(2, room)).lines) {
      drawLine(canvas, f.regular, l, descSize, MARGIN, descBaseline, WHITE, 0.82);
      descBaseline += descLineHeight;
    }
  }

  let db = detailsBaseline;
  for (const line of detailLines) {
    drawLine(canvas, f.medium, line, detailsSize, MARGIN, db, WHITE, 0.8);
    db += detailsLineHeight;
  }
  return encodePng(CARD_WIDTH, CARD_HEIGHT, canvas.px);
}
