/**
 * Boundary — the mask as a *layout limit*, not a decoration.
 *
 * A segmentation/mask alpha image is downsampled to a small grid (default
 * 192x256), then a summed-area table (integral image) is built once. After
 * that, the free ratio of any axis-aligned rectangle is an O(1) query:
 *
 *   occupied(rect) = S[y1][x1] - S[y0][x1] - S[y1][x0] + S[y0][x0]
 *
 * Coordinates in the public API are *canvas pixels*. The mask grid is mapped
 * onto an explicit `view` rectangle of the canvas, because the mask usually
 * covers the artwork box, not the whole poster (that mapping is what the
 * architecture doc left undefined).
 *
 * The class is DOM-free except for `Boundary.load` / `Boundary.fromImage`,
 * which are browser-only. `fromAlpha` works in Node too (used by checks).
 */

export const DEFAULT_GRID = Object.freeze({ w: 192, h: 256 });

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const clamp01 = (v) => clamp(v, 0, 1);

export class Boundary {
  /**
   * @param {object} opts
   * @param {Uint8Array|Uint8ClampedArray|number[]} opts.alpha occupied weight per cell, 0..255
   * @param {number} opts.w grid width
   * @param {number} opts.h grid height
   * @param {{w:number,h:number}} [opts.canvas] canvas size in px (defaults to grid size)
   * @param {{x:number,y:number,w:number,h:number}} [opts.view] canvas rect covered by the mask
   * @param {number} [opts.threshold] percent (0..1) of a cell that counts as "occupied" for edge/spans
   * @param {string} [opts.label]
   */
  constructor({ alpha, w, h, canvas, view, threshold = 0.5, label = 'mask' }) {
    if (!alpha || alpha.length !== w * h) {
      throw new Error(`Boundary: alpha length ${alpha && alpha.length} != ${w}x${h}`);
    }
    this.alpha = alpha instanceof Uint8Array || alpha instanceof Uint8ClampedArray
      ? alpha
      : Uint8Array.from(alpha);
    this.w = w;
    this.h = h;
    this.label = label;
    this.threshold = threshold;
    this.canvas = canvas ? { w: canvas.w, h: canvas.h } : { w, h };
    this.view = view
      ? { x: view.x, y: view.y, w: view.w, h: view.h }
      : { x: 0, y: 0, w: this.canvas.w, h: this.canvas.h };
    this.cellW = this.view.w / w;
    this.cellH = this.view.h / h;

    // Prefix sums. `(w+1)*(h+1)` Uint32 is exact: max sum 255*192*256 ~= 12.5M.
    this.stride = w + 1;
    this.sat = new Uint32Array((w + 1) * (h + 1));
    this._buildSat();
    this.coverage = this._totalOccupancy() / (w * h);
  }

  _buildSat() {
    const { w, h, alpha, sat, stride } = this;
    // Row 0 and column 0 stay zero by construction.
    for (let y = 0; y < h; y++) {
      let rowSum = 0;
      const rowBase = y * w;
      const satBase = (y + 1) * stride;
      const prevBase = y * stride;
      for (let x = 0; x < w; x++) {
        rowSum += alpha[rowBase + x];
        sat[satBase + x + 1] = sat[prevBase + x + 1] + rowSum;
      }
    }
  }

  _totalOccupancy() {
    const { w, h, sat, stride } = this;
    return sat[h * stride + w] / 255;
  }

  /** Sum of occupied cell-equivalents (0..255 units) inside a grid rect. */
  _satSum(x0, y0, x1, y1) {
    const { sat, stride } = this;
    return (
      sat[y1 * stride + x1] -
      sat[y0 * stride + x1] -
      sat[y1 * stride + x0] +
      sat[y0 * stride + x0]
    );
  }

  /** Canvas rect -> clamped integer grid rect. */
  _gridRect(rect) {
    const { view, cellW, cellH, w, h } = this;
    const x0 = clamp(Math.floor((rect.x - view.x) / cellW), 0, w);
    const y0 = clamp(Math.floor((rect.y - view.y) / cellH), 0, h);
    const x1 = clamp(Math.ceil((rect.x + rect.w - view.x) / cellW), 0, w);
    const y1 = clamp(Math.ceil((rect.y + rect.h - view.y) / cellH), 0, h);
    return { x0, y0, x1, y1 };
  }

  /**
   * Free fraction (0..1) of a canvas-space rectangle. O(1).
   * Cells outside `view` count as free; the result is normalised by the full
   * requested rectangle area, so a box half outside the artwork is not
   * automatically rejected.
   */
  freeRatio(rect) {
    const x0 = Math.min(rect.x, rect.x + rect.w);
    const y0 = Math.min(rect.y, rect.y + rect.h);
    const r = { x: x0, y: y0, w: Math.abs(rect.w), h: Math.abs(rect.h) };
    if (r.w <= 0 || r.h <= 0) return 1;
    const g = this._gridRect(r);
    if (g.x1 <= g.x0 || g.y1 <= g.y0) return 1;
    const occCells = this._satSum(g.x0, g.y0, g.x1, g.y1) / 255;
    const cellPx = this.cellW * this.cellH;
    const occupiedPx = occCells * cellPx;
    return clamp01(1 - occupiedPx / (r.w * r.h));
  }

  /** Occupied fraction (0..1). */
  occupancy(rect) {
    return 1 - this.freeRatio(rect);
  }

  /** Canvas rect fully inside the artwork view? */
  insideView(rect) {
    const v = this.view;
    return rect.x >= v.x && rect.y >= v.y && rect.x + rect.w <= v.x + v.w && rect.y + rect.h <= v.y + v.h;
  }

  /** Occupancy of a single grid cell, 0..1. */
  cellOccupancy(cx, cy) {
    if (cx < 0 || cy < 0 || cx >= this.w || cy >= this.h) return 0;
    return this.alpha[cy * this.w + cx] / 255;
  }

  /**
   * Contiguous free horizontal runs at canvas row `y`.
   * This is what per-line text layout consumes.
   * @returns {{x0:number,x1:number}[]}
   */
  spansAt(y, { minOcc = this.threshold * 255 / 255, pad = 0 } = {}) {
    const { view, cellH, cellW, w } = this;
    const cy = clamp(Math.floor((y - view.y) / cellH), 0, this.h - 1);
    const runs = [];
    let start = -1;
    const rowBase = cy * this.w;
    for (let x = 0; x < w; x++) {
      const occ = this.alpha[rowBase + x] / 255;
      const free = occ <= minOcc;
      if (free && start < 0) start = x;
      if (!free && start >= 0) {
        runs.push({ x0: view.x + start * cellW, x1: view.x + x * cellW });
        start = -1;
      }
    }
    if (start >= 0) runs.push({ x0: view.x + start * cellW, x1: view.x + w * cellW });
    // Clamp to the view and apply padding.
    return runs
      .map((r) => ({ x0: Math.max(view.x + pad, r.x0 + pad), x1: Math.min(view.x + view.w - pad, r.x1 - pad) }))
      .filter((r) => r.x1 - r.x0 > 0.5);
  }

  /**
   * Contiguous *occupied* horizontal runs at canvas row `y`. This is the
   * complement of `spansAt` and is what the realtime collage consumes: each
   * run becomes one horizontal component that traces the subject silhouette.
   *
   * `minOcc` is a fraction of full occupancy (0..1), not a raw alpha byte.
   * @returns {{x0:number,x1:number}[]}
   */
  occupiedSpansAt(y, { minOcc = 0.5 } = {}) {
    const { view, cellH, cellW, w } = this;
    const cy = clamp(Math.floor((y - view.y) / cellH), 0, this.h - 1);
    const rowBase = cy * this.w;
    const min = minOcc * 255;
    const runs = [];
    let start = -1;
    for (let x = 0; x < w; x++) {
      const occupied = this.alpha[rowBase + x] >= min;
      if (occupied && start < 0) start = x;
      if (!occupied && start >= 0) {
        runs.push({ x0: view.x + start * cellW, x1: view.x + x * cellW });
        start = -1;
      }
    }
    if (start >= 0) runs.push({ x0: view.x + start * cellW, x1: view.x + w * cellW });
    return runs.filter((r) => r.x1 - r.x0 > 0.5);
  }

  /**
   * Axis-aligned bounding box of occupied cells, in canvas coordinates.
   * Used by the realtime collage to place its glyph lattice inside the
   * subject instead of resampling the whole canvas.
   * @returns {{x:number,y:number,w:number,h:number}|null}
   */
  bbox({ minOcc = 0.5, trimFrac = 0.002 } = {}) {
    const { view, cellW, cellH, w, h } = this;
    const min = minOcc * 255;
    const cols = new Uint32Array(w);
    const rows = new Uint32Array(h);
    let total = 0;
    for (let cy = 0; cy < h; cy++) {
      const rowBase = cy * w;
      for (let cx = 0; cx < w; cx++) {
        if (this.alpha[rowBase + cx] < min) continue;
        cols[cx]++;
        rows[cy]++;
        total++;
      }
    }
    if (!total) return null;
    // Trim sparse fringe rows/columns. A few stray confidence cells far from
    // the body would otherwise make the bbox jump by hundreds of pixels between
    // solves, and every glyph mapped into it would jump with it.
    const cut = Math.max(1, Math.floor(total * trimFrac));
    let x0 = 0;
    let x1 = w - 1;
    let y0 = 0;
    let y1 = h - 1;
    for (let c = 0, acc = 0; c < w - 2 && acc < cut; c++) {
      acc += cols[c];
      if (acc <= cut) x0 = c + 1;
    }
    for (let c = w - 1, acc = 0; c > x0 && acc < cut; c--) {
      acc += cols[c];
      if (acc <= cut) x1 = c - 1;
    }
    for (let r = 0, acc = 0; r < h - 2 && acc < cut; r++) {
      acc += rows[r];
      if (acc <= cut) y0 = r + 1;
    }
    for (let r = h - 1, acc = 0; r > y0 && acc < cut; r--) {
      acc += rows[r];
      if (acc <= cut) y1 = r - 1;
    }
    if (x1 < x0 || y1 < y0) return null;
    return {
      x: view.x + x0 * cellW,
      y: view.y + y0 * cellH,
      w: (x1 - x0 + 1) * cellW,
      h: (y1 - y0 + 1) * cellH,
    };
  }

  /** Occupancy (0..1) at a single canvas point, snapped to its grid cell. */
  occupancyAt(x, y) {
    if (x < this.view.x || x >= this.view.x + this.view.w || y < this.view.y || y >= this.view.y + this.view.h) {
      return 0;
    }
    const cx = clamp(Math.floor((x - this.view.x) / this.cellW), 0, this.w - 1);
    const cy = clamp(Math.floor((y - this.view.y) / this.cellH), 0, this.h - 1);
    return this.alpha[cy * this.w + cx] / 255;
  }

  /**
   * Left/right extent of the subject on canvas row `y`.
   * @returns {{left:number,right:number,row:number}|null}
   */
  edgeAt(y) {
    const { view, cellH, cellW, w } = this;
    const cy = clamp(Math.floor((y - view.y) / cellH), 0, this.h - 1);
    const rowBase = cy * this.w;
    let first = -1;
    let last = -1;
    for (let x = 0; x < w; x++) {
      if (this.alpha[rowBase + x] / 255 > this.threshold) {
        if (first < 0) first = x;
        last = x;
      }
    }
    if (first < 0) return null;
    return {
      row: cy,
      left: view.x + first * cellW,
      right: view.x + (last + 1) * cellW,
    };
  }

  /**
   * Find maximal vertical bands (inside yLo..yHi) where a box of width `w`
   * is at least `minFree` empty and tall enough (`h`).
   * @returns {{y0:number,y1:number,height:number,minFree:number}[]}
   */
  findBand({ x, w, h = this.cellH, yLo, yHi, minFree = 0.9 }) {
    const lo = yLo ?? this.view.y;
    const hi = yHi ?? this.view.y + this.view.h;
    const step = this.cellH;
    const bands = [];
    let cur = null;
    for (let y = lo; y < hi - 1e-6; y += step) {
      const f = this.freeRatio({ x, y, w, h: step });
      if (f >= minFree) {
        if (!cur) cur = { y0: y, y1: y + step, minFree: f };
        else {
          cur.y1 = y + step;
          cur.minFree = Math.min(cur.minFree, f);
        }
      } else if (cur) {
        if (cur.y1 - cur.y0 >= h) bands.push({ ...cur, height: cur.y1 - cur.y0 });
        cur = null;
      }
    }
    if (cur && cur.y1 - cur.y0 >= h) bands.push({ ...cur, height: cur.y1 - cur.y0 });
    return bands;
  }

  /**
   * Split the canvas into n equal columns and report each column's available
   * width (widest free run over the full height, by row sampling).
   */
  columns(n, minFree = 0.9) {
    const v = this.view;
    const out = [];
    const cw = v.w / n;
    for (let i = 0; i < n; i++) {
      const x = v.x + i * cw;
      let best = 0;
      let bestY = v.y;
      for (let y = v.y; y < v.y + v.h; y += this.cellH) {
        const f = this.freeRatio({ x, y, w: cw, h: this.cellH });
        if (f >= minFree) {
          best = cw;
          bestY = y;
          break;
        }
        best = Math.max(best, cw * f);
      }
      out.push({ index: i, x, w: cw, free: best / cw, sampleY: bestY });
    }
    return out;
  }

  /** Diagnostic: foreground coverage of the view, 0..1. */
  subjectCoverage() {
    return this.coverage;
  }

  /** Browser: load a mask PNG (alpha channel) and build a Boundary. */
  static async load(url, opts = {}) {
    const img = await loadImage(url);
    return Boundary.fromImage(img, opts);
  }

  /** Browser: build from a loaded HTMLImageElement / canvas / video frame. */
  static fromImage(img, opts = {}) {
    const grid = { ...DEFAULT_GRID, ...(opts.grid || {}) };
    const canvasSize = opts.canvas || { w: img.naturalWidth || img.width, h: img.naturalHeight || img.height };
    const srcW = img.naturalWidth || img.width;
    const srcH = img.naturalHeight || img.height;
    const view = opts.view || { x: 0, y: 0, w: canvasSize.w, h: canvasSize.h };
    const c = makeCanvas(grid.w, grid.h);
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.clearRect(0, 0, grid.w, grid.h);
    // The mask image covers `view`. Stretch exactly onto the grid; `view`
    // carries the scale/offset, so no resampling ambiguity remains.
    ctx.drawImage(img, 0, 0, srcW, srcH, 0, 0, grid.w, grid.h);
    const data = ctx.getImageData(0, 0, grid.w, grid.h).data;
    const alpha = new Uint8Array(grid.w * grid.h);
    for (let i = 0, p = 3; i < alpha.length; i++, p += 4) alpha[i] = data[p];
    return new Boundary({ alpha, w: grid.w, h: grid.h, canvas: canvasSize, view, label: opts.label || url || 'image', threshold: opts.threshold });
  }

  /** Any environment: build from a raw alpha array. */
  static fromAlpha(alpha, opts = {}) {
    const grid = { ...DEFAULT_GRID, ...(opts.grid || {}) };
    return new Boundary({
      alpha,
      w: grid.w,
      h: grid.h,
      canvas: opts.canvas,
      view: opts.view,
      threshold: opts.threshold,
      label: opts.label,
    });
  }

  /**
   * NOTE: there used to be a `fromConfidenceMask` here that warped a square
   * confidence mask onto the full canvas with cover semantics. It had no
   * callers and its crop assumptions disagreed with the displayed video crop
   * (see realtime.js `segmentGeometry`), so it was removed. The realtime path
   * now samples the confidence mask directly into a 192x256 alpha grid and
   * passes the exact canvas-space `view` that the segmentation crop covers.
   */
}

/** How a vw x vh frame is cropped to cover a dw x dh viewport. */
export function coverCrop(vw, vh, dw, dh) {
  const scale = Math.max(dw / vw, dh / vh);
  const sw = dw / scale;
  const sh = dh / scale;
  return { sx: (vw - sw) / 2, sy: (vh - sh) / 2, sw, sh, scale };
}

function makeCanvas(w, h) {
  if (typeof OffscreenCanvas !== 'undefined') {
    const c = new OffscreenCanvas(w, h);
    return c;
  }
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Boundary.load: cannot load ${url}`));
    img.src = url;
  });
}

export default Boundary;
