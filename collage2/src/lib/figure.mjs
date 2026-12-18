/**
 * figure.mjs — assemble a person silhouette out of *components*.
 *
 * This is the realtime counterpart of solve.mjs: instead of putting five text
 * blocks in the free space, it decides where a fixed set of collage components
 * goes so their union reads as the segmented person. Pure functions only
 * (Boundary in, targets out); realtime.js owns the DOM elements and never lets
 * this module touch the document.
 *
 * Two component families, both real DOM nodes in the browser:
 *
 *   bars   — one horizontal run per (row, rank). `Boundary.occupiedSpansAt`
 *            gives the subject's x-extent on each row, so 44 rows reproduce the
 *            silhouette exactly. The bar is a full-width <div> whose scaleX is
 *            the run width: resizing it is a transform, never a layout.
 *   glyphs — a jittered lattice in *normalised subject space*. The mask bbox
 *            is smoothed once per solve, the lattice is mapped into it, and a
 *            component is shown only if the mask is occupied at its point.
 *            Size falls off with local occupancy, angle comes from the mask
 *            gradient (tangent to the edge), colour from the video frame.
 *
 * Why normalised-to-bbox instead of a fixed canvas lattice: the glyph cloud
 * then follows the person as they move *and* as they change scale (walk closer,
 * raise an arm). A fixed canvas lattice would only light cells on/off, which
 * reads as a stencil rather than as components tracking a body.
 *
 * Every target is a tiny plain object. The renderer interpolates between the
 * previous and the new target with EMA, so the 6 Hz solve does not have to be
 * smooth by itself.
 */

import { makeRng } from './rng.mjs';

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const r2 = (v) => Math.round(v * 100) / 100;

export const FIGURE = Object.freeze({
  rows: 44, // horizontal bands that trace the silhouette
  maxRuns: 3, // components reserved per row (a row can be split by a gap)
  minRunPx: 16, // drop slivers
  mergeGapPx: 20, // merge runs separated by < this (arms close to torso)
  barPadY: 0.12, // vertical padding inside each band, as a fraction of rowH
  glyphCols: 14, // glyph lattice columns in subject space
  glyphRows: 20, // glyph lattice rows in subject space
  glyphBasePx: 54, // base font size / box size of one glyph component
  chipBasePx: 26, // base size of a solid colour-block component
  chipEvery: 7, // 1 in N glyph slots is a colour block, not a glyph
  glyphMinOcc: 0.3, // below this local occupancy the component is hidden
  glyphFullOcc: 0.58, // above this it is fully opaque
  boxSmooth: 0.35, // bbox EMA per solve (only used while the subject exists)
  maxAngle: 6, // bar rotation clamp, degrees
  glyphFitBaseH: 1200, // subject height at which glyph scale == 1
});

/** Colourless fallback (no video frame yet): readable ink on the dark page. */
const FALLBACK_INK = '#f6dfc6';
/** Fill behind the ink; the dark page is the default backdrop. */
const FALLBACK_FILL = '#20202a';

const GLYPH_FAMILIES = [
  '"Noto Serif CJK SC", "Source Han Serif SC", serif',
  '"Noto Sans CJK SC", "Source Han Sans SC", sans-serif',
  '"Noto Sans Mono CJK SC", "DejaVu Sans Mono", monospace',
];

/**
 * Build the fixed slot set. Slots are created once; every solve only produces
 * new targets for them. That is what makes the DOM stable — component count
 * never changes at runtime, so React-style reconciliation never happens and
 * transforms can be interpolated.
 */
export function createFigure(canvas, { seed = 20261028, chars = ['负', '形', '人', '物'], copy = '' } = {}) {
  const rng = makeRng(`figure|${seed}`);
  const rowH = canvas.h / FIGURE.rows;
  const charPool = [...new Set([...String(copy), ...chars].filter((c) => c && c.trim()))];

  const bars = [];
  for (let row = 0; row < FIGURE.rows; row++) {
    for (let rank = 0; rank < FIGURE.maxRuns; rank++) {
      bars.push({ id: `b-${row}-${rank}`, kind: 'bar', row, rank });
    }
  }

  const cols = FIGURE.glyphCols;
  const rows = FIGURE.glyphRows;
  const glyphs = [];
  for (let i = 0; i < cols * rows; i++) {
    const c = i % cols;
    const r = (i / cols) | 0;
    const u = clamp((c + 0.5 + (rng.next() - 0.5) * 0.7) / cols, 0.02, 0.98);
    const v = clamp((r + 0.5 + (rng.next() - 0.5) * 0.7) / rows, 0.02, 0.98);
    const isChip = i % FIGURE.chipEvery === 3;
    glyphs.push({
      id: `g-${i}`,
      kind: isChip ? 'chip' : 'glyph',
      u,
      v,
      base: isChip ? FIGURE.chipBasePx : FIGURE.glyphBasePx,
      rotJitter: (rng.next() - 0.5) * 2 * 11,
      char: isChip ? '' : charPool.length ? charPool[rng.int(0, charPool.length - 1)] : '—',
      family: GLYPH_FAMILIES[rng.int(0, GLYPH_FAMILIES.length - 1)],
      weight: rng.bool(0.35) ? 700 : 500,
      accent: rng.bool(0.08),
    });
  }

  return { canvas: { w: canvas.w, h: canvas.h }, rows: FIGURE.rows, rowH, cols, glyphRows: rows, bars, glyphs };
}

/**
 * Solve one frame of the collage.
 *
 * @param {import('./boundary.mjs').Boundary} boundary
 * @param {ReturnType<typeof createFigure>} figure
 * @param {object} opts
 * @param {{w:number,h:number}} opts.canvas
 * @param {(rect:{x:number,y:number,w:number,h:number}) => ({hex:string,fill:string,halo:string,lum:number}|null)} [opts.colorAt]
 * @param {{x:number,y:number,w:number,h:number}|null} [opts.prevBox] smoothed bbox from the previous solve
 * @returns {{bars:Array, glyphs:Array, box:object|null, rawBox:object|null, rowH:number}}
 */
export function solveFigure(boundary, figure, { canvas, colorAt, prevBox = null } = {}) {
  const rows = figure.rows;
  const rowH = figure.rowH;
  const minOcc = 0.5;

  /* ---- 1. silhouette runs, one occupied span per (row, rank) ---- */
  const runsByRow = [];
  for (let row = 0; row < rows; row++) {
    const y = (row + 0.5) * rowH;
    let runs = boundary
      ? boundary.occupiedSpansAt(y, { minOcc }).map((r) => ({
          x0: clamp(r.x0, 0, canvas.w),
          x1: clamp(r.x1, 0, canvas.w),
        }))
      : [];
    runs = mergeRuns(runs, FIGURE.mergeGapPx).filter((r) => r.x1 - r.x0 >= FIGURE.minRunPx);
    // Stable rank = left-to-right. Ranking by width would swap ranks (and the
    // components would teleport) whenever two runs changed size.
    runs.sort((a, b) => a.x0 - b.x0);
    runsByRow.push(runs.slice(0, FIGURE.maxRuns));
  }

  const centers = runsByRow.map((runs) => runs.map((r) => (r.x0 + r.x1) / 2));
  const barTargets = figure.bars.map((slot) => {
    const run = runsByRow[slot.row] && runsByRow[slot.row][slot.rank];
    if (!run) return { visible: false, opacity: 0, color: null };
    const next = nearestCenter(centers[slot.row + 1], (run.x0 + run.x1) / 2);
    const prev = nearestCenter(centers[slot.row - 1], (run.x0 + run.x1) / 2);
    let angle = 0;
    if (prev !== null && next !== null) {
      angle = clamp((Math.atan2(next - prev, 2 * rowH) * 180) / Math.PI, -FIGURE.maxAngle, FIGURE.maxAngle);
    }
    const rect = { x: run.x0, y: slot.row * rowH, w: run.x1 - run.x0, h: rowH };
    const col = colorAt ? colorAt(rect) : null;
    return {
      visible: true,
      // center in canvas px; the renderer turns this into a translate3d
      cx: r2((run.x0 + run.x1) / 2),
      cy: r2(slot.row * rowH + rowH / 2),
      sx: (run.x1 - run.x0) / canvas.w,
      sy: 1 - FIGURE.barPadY,
      rot: r2(angle),
      opacity: 0.94,
      color: col ? col.fill : FALLBACK_FILL,
      lum: col ? col.lum : 0.5,
      run: rect,
    };
  });

  /* ---- 2. smoothed subject bbox drives the glyph lattice ---- */
  let rawBox = boundary ? boundary.bbox({ minOcc }) : null;
  if (rawBox && (rawBox.w < 24 || rawBox.h < 24)) rawBox = null;
  let box = rawBox;
  if (rawBox && prevBox) {
    const t = FIGURE.boxSmooth;
    box = {
      x: prevBox.x + (rawBox.x - prevBox.x) * t,
      y: prevBox.y + (rawBox.y - prevBox.y) * t,
      w: prevBox.w + (rawBox.w - prevBox.w) * t,
      h: prevBox.h + (rawBox.h - prevBox.h) * t,
    };
  }

  const spacingX = box ? box.w / figure.cols : 0;
  const spacingY = box ? box.h / figure.glyphRows : 0;
  const fit = box ? clamp(box.h / FIGURE.glyphFitBaseH, 0.55, 1.35) : 1;

  const glyphTargets = figure.glyphs.map((slot) => {
    if (!box || !boundary) return { visible: false, opacity: 0, color: null };
    let x = box.x + slot.u * box.w;
    let y = box.y + slot.v * box.h;

    const boxW = slot.base * fit;
    const occ = 1 - boundary.freeRatio({ x: x - boxW / 2, y: y - boxW / 2, w: boxW, h: boxW });
    if (occ < FIGURE.glyphMinOcc) return { visible: false, opacity: 0, color: null };

    // Pull the component toward the local centre of mass. Bounded to 40% of a
    // lattice cell so neighbouring components cannot pile into the same spot.
    const pull = localCentroid(boundary, x, y, Math.max(28, spacingX * 1.05));
    x += clamp(pull.x, -spacingX * 0.4, spacingX * 0.4);
    y += clamp(pull.y, -spacingY * 0.4, spacingY * 0.4);

    const edge = tangentAngle(boundary, x, y);
    const rot = (edge === null ? 0 : edge) + slot.rotJitter;
    const scale = (0.55 + 0.85 * occ) * fit;
    const opacity =
      occ >= FIGURE.glyphFullOcc
        ? 0.93
        : 0.24 + ((occ - FIGURE.glyphMinOcc) / (FIGURE.glyphFullOcc - FIGURE.glyphMinOcc)) * 0.69;

    const rect = { x: x - boxW / 2, y: y - boxW / 2, w: boxW, h: boxW };
    const col = colorAt ? colorAt(rect) : null;
    const lum = col ? col.lum : 0.5;
    // L1 (spec2): colorAt picks the ink by local luminance (deep ink on bright
    // frames, raised warm ramp on dark ones) and the matching opposite halo.
    // Chips use the same ink, so they read on either background; the old
    // per-slot accent is gone because #e2603f cannot reach 4.5:1 on mid tones.
    const ink = col ? col.hex : FALLBACK_INK;
    return {
      visible: true,
      x: r2(x),
      y: r2(y),
      scale: r2(scale),
      rot: r2(rot),
      opacity: r2(opacity),
      color: ink,
      halo: col ? col.halo : null,
      lum: r2(lum),
      occ: r2(occ),
    };
  });

  return { bars: barTargets, glyphs: glyphTargets, box, rawBox, rowH, runsByRow };
}

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function mergeRuns(runs, gap) {
  if (!runs.length) return runs;
  const sorted = runs.slice().sort((a, b) => a.x0 - b.x0);
  const out = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const last = out[out.length - 1];
    if (sorted[i].x0 - last.x1 < gap) {
      last.x1 = Math.max(last.x1, sorted[i].x1);
    } else {
      out.push(sorted[i]);
    }
  }
  return out;
}

function nearestCenter(centers, x) {
  if (!centers || !centers.length) return null;
  let best = null;
  let bestD = Infinity;
  for (const c of centers) {
    const d = Math.abs(c - x);
    if (d < bestD) {
      bestD = d;
      best = c;
    }
  }
  return best;
}

/**
 * Occupancy-weighted centroid of a neighbourhood, returned as an offset from
 * (x, y). Reads the Boundary's alpha grid directly; O(cells), not O(pixels).
 */
function localCentroid(boundary, x, y, radius) {
  const { view, cellW, cellH, w, h, alpha } = boundary;
  const cx0 = clamp(Math.floor((x - radius - view.x) / cellW), 0, w - 1);
  const cx1 = clamp(Math.ceil((x + radius - view.x) / cellW), 0, w - 1);
  const cy0 = clamp(Math.floor((y - radius - view.y) / cellH), 0, h - 1);
  const cy1 = clamp(Math.ceil((y + radius - view.y) / cellH), 0, h - 1);
  let sum = 0;
  let sx = 0;
  let sy = 0;
  for (let cy = cy0; cy <= cy1; cy++) {
    const base = cy * w;
    for (let cx = cx0; cx <= cx1; cx++) {
      const a = alpha[base + cx];
      if (!a) continue;
      sum += a;
      sx += a * (cx + 0.5);
      sy += a * (cy + 0.5);
    }
  }
  if (!sum) return { x: 0, y: 0 };
  return {
    x: view.x + (sx / sum) * cellW - x,
    y: view.y + (sy / sum) * cellH - y,
  };
}

/**
 * Tangent direction of the silhouette edge at (x, y), in degrees. The alpha
 * gradient points across the edge, so tangent = gradient + 90deg. Returns null
 * in flat regions (interior), where the caller falls back to the slot jitter.
 */
function tangentAngle(boundary, x, y) {
  const d = boundary.cellW * 2.2;
  const l = boundary.occupancyAt(x - d, y);
  const r = boundary.occupancyAt(x + d, y);
  const t = boundary.occupancyAt(x, y - d);
  const b = boundary.occupancyAt(x, y + d);
  const gx = r - l;
  const gy = b - t;
  if (Math.abs(gx) + Math.abs(gy) < 0.08) return null;
  return (Math.atan2(gy, gx) * 180) / Math.PI + 90;
}
