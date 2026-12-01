// Anti-aliased path filling for the preview-card renderer. Coverage uses the signed-area
// accumulation approach of font-rs: every edge adds its exact area contribution to the cells it
// crosses, then a running sum over each row gives the coverage (non-zero winding, clamped to 1).

export class Coverage {
  constructor(width, height) {
    this.w = Math.max(1, Math.ceil(width));
    this.h = Math.max(1, Math.ceil(height));
    this.a = new Float32Array(this.w * this.h + 4);
  }

  line(x0, y0, x1, y1) {
    const { w, h, a } = this;
    x0 = clamp(x0, 0, w); x1 = clamp(x1, 0, w);
    y0 = clamp(y0, 0, h); y1 = clamp(y1, 0, h);
    if (y0 === y1) return;
    let dir = 1;
    if (y0 > y1) {
      dir = -1;
      [x0, x1] = [x1, x0];
      [y0, y1] = [y1, y0];
    }
    const dxdy = (x1 - x0) / (y1 - y0);
    let x = x0;
    const yEnd = Math.min(h, Math.ceil(y1));
    for (let y = Math.floor(y0); y < yEnd; y++) {
      const row = y * w;
      const dy = Math.min(y + 1, y1) - Math.max(y, y0);
      const xNext = x + dxdy * dy;
      const d = dy * dir;
      const xa = Math.min(x, xNext);
      const xb = Math.max(x, xNext);
      const xaFloor = Math.floor(xa);
      const xai = xaFloor;
      const xbCeil = Math.ceil(xb);
      const xbi = xbCeil;
      if (xbi <= xai + 1) {
        const xmf = 0.5 * (x + xNext) - xaFloor;
        a[row + xai] += d - d * xmf;
        a[row + xai + 1] += d * xmf;
      } else {
        const s = 1 / (xb - xa);
        const xaf = xa - xaFloor;
        const a0 = 0.5 * s * (1 - xaf) * (1 - xaf);
        const xbf = xb - xbCeil + 1;
        const am = 0.5 * s * xbf * xbf;
        a[row + xai] += d * a0;
        if (xbi === xai + 2) {
          a[row + xai + 1] += d * (1 - a0 - am);
        } else {
          const a1 = s * (1.5 - xaf);
          a[row + xai + 1] += d * (a1 - a0);
          for (let xi = xai + 2; xi < xbi - 1; xi++) a[row + xi] += d * s;
          const a2 = a1 + (xbi - xai - 3) * s;
          a[row + xbi - 1] += d * (1 - a2 - am);
        }
        a[row + xbi] += d * am;
      }
      x = xNext;
    }
  }

  quad(x0, y0, cx, cy, x1, y1) {
    const dev = Math.hypot(x0 - 2 * cx + x1, y0 - 2 * cy + y1);
    const n = Math.min(100, Math.max(1, Math.ceil(Math.sqrt(dev * 1.25))));
    let px = x0;
    let py = y0;
    for (let i = 1; i <= n; i++) {
      const t = i / n;
      const mt = 1 - t;
      const qx = mt * mt * x0 + 2 * mt * t * cx + t * t * x1;
      const qy = mt * mt * y0 + 2 * mt * t * cy + t * t * y1;
      this.line(px, py, qx, qy);
      px = qx;
      py = qy;
    }
  }

  polygon(points) {
    for (let i = 0; i < points.length; i++) {
      const [x0, y0] = points[i];
      const [x1, y1] = points[(i + 1) % points.length];
      this.line(x0, y0, x1, y1);
    }
  }

  /** Coverage per pixel, 0..1. */
  values() {
    const out = new Float32Array(this.w * this.h);
    let acc = 0;
    for (let i = 0; i < out.length; i++) {
      acc += this.a[i];
      out[i] = Math.min(1, Math.abs(acc));
    }
    return out;
  }
}

/** An RGB image. */
export class Canvas {
  constructor(width, height) {
    this.w = width;
    this.h = height;
    this.px = new Uint8Array(width * height * 3);
  }

  /** Fill with a gradient: color(t) where t runs from 0 at top-left to 1 at bottom-right. */
  gradient(from, to) {
    const { w, h, px } = this;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const t = 0.6 * (x / (w - 1)) + 0.4 * (y / (h - 1));
        const i = (y * w + x) * 3;
        px[i] = from[0] + (to[0] - from[0]) * t + 0.5;
        px[i + 1] = from[1] + (to[1] - from[1]) * t + 0.5;
        px[i + 2] = from[2] + (to[2] - from[2]) * t + 0.5;
      }
    }
  }

  /** Blend a coverage mask placed with its top-left at (ox, oy). */
  blend(cov, ox, oy, color, alpha = 1) {
    const values = cov.values();
    const { w, h, px } = this;
    for (let y = 0; y < cov.h; y++) {
      const ty = oy + y;
      if (ty < 0 || ty >= h) continue;
      for (let x = 0; x < cov.w; x++) {
        const c = values[y * cov.w + x] * alpha;
        if (c <= 0) continue;
        const tx = ox + x;
        if (tx < 0 || tx >= w) continue;
        const i = (ty * w + tx) * 3;
        px[i] = px[i] + (color[0] - px[i]) * c + 0.5; // Uint8Array truncates: +0.5 rounds
        px[i + 1] = px[i + 1] + (color[1] - px[i + 1]) * c + 0.5;
        px[i + 2] = px[i + 2] + (color[2] - px[i + 2]) * c + 0.5;
      }
    }
  }

  /**
   * Draw `img` ({ width, height, rgb }) into the w×h box at (x, y), scaled to cover it (centre
   * crop), through `mask` (a w×h Coverage, e.g. rounded corners) when given. Each target pixel
   * averages k×k bilinear samples (k grows as the picture shrinks) so downscaling doesn't alias.
   */
  image(img, x, y, w, h, mask = null) {
    const values = mask ? mask.values() : null;
    const scale = Math.max(w / img.width, h / img.height);
    const sx0 = (img.width - w / scale) / 2;
    const sy0 = (img.height - h / scale) / 2;
    const k = Math.min(4, Math.max(1, Math.ceil(1 / scale)));
    const rgb = [0, 0, 0];
    for (let ty = 0; ty < h; ty++) {
      const cy = y + ty;
      if (cy < 0 || cy >= this.h) continue;
      for (let tx = 0; tx < w; tx++) {
        const cx = x + tx;
        if (cx < 0 || cx >= this.w) continue;
        const a = values ? Math.min(1, values[ty * mask.w + tx]) : 1;
        if (a <= 0) continue;
        rgb[0] = rgb[1] = rgb[2] = 0;
        for (let j = 0; j < k; j++) {
          for (let i = 0; i < k; i++) {
            sampleBilinear(img, sx0 + (tx + (i + 0.5) / k) / scale - 0.5, sy0 + (ty + (j + 0.5) / k) / scale - 0.5, rgb);
          }
        }
        const n = k * k;
        const o = (cy * this.w + cx) * 3;
        this.px[o] = this.px[o] + (rgb[0] / n - this.px[o]) * a + 0.5;
        this.px[o + 1] = this.px[o + 1] + (rgb[1] / n - this.px[o + 1]) * a + 0.5;
        this.px[o + 2] = this.px[o + 2] + (rgb[2] / n - this.px[o + 2]) * a + 0.5;
      }
    }
  }

  pixel(x, y) {
    const i = (y * this.w + x) * 3;
    return [this.px[i], this.px[i + 1], this.px[i + 2]];
  }
}

/** Add the bilinear sample of `img` at (fx, fy) (pixel centres at integers, edges clamped) to acc. */
function sampleBilinear(img, fx, fy, acc) {
  const { width, height, rgb } = img;
  const x = clamp(fx, 0, width - 1);
  const y = clamp(fy, 0, height - 1);
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(x0 + 1, width - 1);
  const y1 = Math.min(y0 + 1, height - 1);
  const dx = x - x0;
  const dy = y - y0;
  const i00 = (y0 * width + x0) * 3;
  const i10 = (y0 * width + x1) * 3;
  const i01 = (y1 * width + x0) * 3;
  const i11 = (y1 * width + x1) * 3;
  for (let c = 0; c < 3; c++) {
    const top = rgb[i00 + c] + (rgb[i10 + c] - rgb[i00 + c]) * dx;
    const bottom = rgb[i01 + c] + (rgb[i11 + c] - rgb[i01 + c]) * dx;
    acc[c] += top + (bottom - top) * dy;
  }
}

/** Points of a rounded rectangle (clockwise), for Coverage.polygon. */
export function roundedRect(x, y, w, h, r, steps = 10) {
  const pts = [];
  const corner = (cx, cy, start) => {
    for (let i = 0; i <= steps; i++) {
      const ang = start + (Math.PI / 2) * (i / steps);
      pts.push([cx + r * Math.cos(ang), cy + r * Math.sin(ang)]);
    }
  };
  corner(x + w - r, y + r, -Math.PI / 2);
  corner(x + w - r, y + h - r, 0);
  corner(x + r, y + h - r, Math.PI / 2);
  corner(x + r, y + r, Math.PI);
  return pts;
}

export function circle(cx, cy, r, steps = 96) {
  const pts = [];
  for (let i = 0; i < steps; i++) {
    const ang = (2 * Math.PI * i) / steps;
    pts.push([cx + r * Math.cos(ang), cy + r * Math.sin(ang)]);
  }
  return pts;
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}
