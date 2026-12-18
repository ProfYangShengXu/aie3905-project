/**
 * textpresets.mjs — five text placement strategies for the realtime collage.
 *
 * The static posters go through solve.mjs (13-principle score + soft subject
 * gate). The realtime page has one requirement the scorer cannot express:
 * **a text rectangle must never touch the figureBox** — the axis-aligned box
 * around the segmented person, with a hard 24 px clearance. That is a
 * geometric constraint, not an aesthetic score, so it gets its own solver.
 *
 * Five presets, one placement preference each:
 *
 *   P1 上      head stack pinned to the top band; body next; meta bottom
 *   P2 左      every group hugs the left rail, stacked downwards
 *   P3 右      every group hugs the right rail
 *   P4 下      meta, body then head stacked upwards from the bottom band
 *   P5 四角    head→top-left, leadEn→top-right, body→bottom-right, meta→bottom-left
 *
 * Each group of text blocks is placed as one rectangle. Candidates come from
 * the 12x24 layout grid, from the figure's inflated edges (`fig.x - 24 - w`
 * etc.) and from the previous accepted position. Candidates are sorted by the
 * preset's preference score and the first candidate that clears *all* hard
 * constraints wins:
 *
 *   - inside the canvas content box (6%/5% margins)
 *   - no intersection with figureBox inflated by PRESET_MARGIN (24 px)
 *   - no intersection with an already placed text group (+ TEXT_GAP)
 *
 * If no candidate at a shrink level fits, the caller re-measures one level
 * smaller (font + tracking) and calls again. Only when the smallest level has
 * no fit does this module return a least-bad layout, and it says so: `forced`
 * is non-empty and `violations` records the clearance. Quietly overlapping the
 * person is the one thing it must never do without reporting it.
 *
 * Everything here is pure: rectangles in, rectangles out. No DOM, so
 * `scripts/preset-solver-test.mjs` sweeps it in Node.
 */

import { GRID } from './solve.mjs';

export const PRESET_IDS = Object.freeze(['P1', 'P2', 'P3', 'P4', 'P5']);

/** Hard clearance between a text rectangle and figureBox, in canvas px. */
export const PRESET_MARGIN = 24;
/** Minimum gap between two text groups. */
export const TEXT_GAP = 10;
/** L4: minimum vertical gap between the head group and the body group. */
export const HEAD_BODY_GAP = 24;
/** Vertical gap between members of one group (a stack). */
export const GROUP_GAP = 18;

/** Shrink ladder: font scale and tracking scale per level. */
export const LEVEL_SCALES = Object.freeze([1, 0.86, 0.74, 0.64]);
export const LEVEL_TRACK = Object.freeze([1, 0.8, 0.6, 0.45]);
export const MAX_LEVEL = LEVEL_SCALES.length - 1;

export const PRESETS = Object.freeze({
  P1: { id: 'P1', name: '上', desc: '文字组贴上边，正文顺次向下，meta 落底' },
  P2: { id: 'P2', name: '左', desc: '文字全部贴左轨向下堆叠' },
  P3: { id: 'P3', name: '右', desc: '文字全部贴右轨向下堆叠' },
  P4: { id: 'P4', name: '下', desc: '文字组贴下边向上堆叠' },
  P5: { id: 'P5', name: '四角', desc: 'head/leadEn/body/meta 分占左上/右上/右下/左下' },
});

const DEFAULT_PRESET = 'P1';

export function normalizePreset(value) {
  const id = String(value || '').toUpperCase();
  return PRESET_IDS.includes(id) ? id : DEFAULT_PRESET;
}

/**
 * Per-preset maximum text width, in canvas px.
 *
 * Side and corner presets must fit a column, so their boxes are narrower than
 * the natural full-width box; the wrap then produces more lines and the solver
 * trades width for height. The value is deliberately *static* (canvas-derived,
 * not figureBox-derived): if it followed the live subject, a re-solve could
 * change a box's width and force a layout every frame.
 */
export function widthCap(preset, canvas, naturalW) {
  const W = canvas.w;
  const cap =
    preset === 'P2' || preset === 'P3'
      ? W * 0.4
      : preset === 'P5'
        ? W * 0.42
        : W * 0.92;
  return Math.min(naturalW, Math.round(cap * 100) / 100);
}

/**
 * Group layout per preset. Roles are listed in reading order; members of a
 * group are stacked vertically with GROUP_GAP.
 */
export function presetGroups(preset) {
  const head = ['kicker', 'title', 'lead', 'leadEn'];
  if (preset === 'P2') {
    return [
      { id: 'head', roles: head, pref: 'left' },
      { id: 'body', roles: ['body'], pref: 'left' },
      { id: 'meta', roles: ['meta'], pref: 'left' },
    ];
  }
  if (preset === 'P3') {
    return [
      { id: 'head', roles: head, pref: 'right', align: 'right' },
      { id: 'body', roles: ['body'], pref: 'right', align: 'right' },
      { id: 'meta', roles: ['meta'], pref: 'right', align: 'right' },
    ];
  }
  if (preset === 'P4') {
    return [
      { id: 'meta', roles: ['meta'], pref: 'bottom' },
      { id: 'body', roles: ['body'], pref: 'bottom' },
      { id: 'head', roles: head, pref: 'bottom' },
    ];
  }
  if (preset === 'P5') {
    // Body before leadEn: with grid-only x lines a wide body cannot fit in the
    // bottom-right after the narrow leadEn has been pushed there by the figure.
    return [
      { id: 'head', roles: ['kicker', 'title', 'lead'], pref: 'tl' },
      { id: 'body', roles: ['body'], pref: 'br' },
      { id: 'leadEn', roles: ['leadEn'], pref: 'tr' },
      { id: 'meta', roles: ['meta'], pref: 'bl' },
    ];
  }
  return [
    { id: 'head', roles: head, pref: 'top' },
    { id: 'body', roles: ['body'], pref: 'top' },
    { id: 'meta', roles: ['meta'], pref: 'bottom' },
  ];
}

/**
 * Re-measure every text block for one preset + shrink level.
 *
 * `blocks` are the boot-time components (text / family / baseFontSize /
 * baseLineHeight / track / baseW). Returns new block records; the caller owns
 * the DOM and applies these numbers. `measure.wrap` must honour
 * `letterSpacing` (it does — see measure.mjs) or tracked lines would overflow
 * the fixed box they were measured for.
 */
export function measurePresetBlocks(blocks, { preset, level = 0, measure, canvas, titleScale = 1 }) {
  const lv = Math.min(MAX_LEVEL, Math.max(0, level));
  const scale = LEVEL_SCALES[lv];
  const trackScale = LEVEL_TRACK[lv];
  return blocks.map((b) => {
    const baseFont = b.baseFontSize ?? b.fontSize;
    const baseLine = b.baseLineHeight ?? b.lineHeight;
    // L2 step ③: after every optional block is hidden the title may still not
    // fit; the caller re-measures it at 0.8× instead of letting it overlap.
    const roleScale = b.role === 'title' ? titleScale : 1;
    const fontSize = r2(baseFont * scale * roleScale);
    const lineHeight = r2(fontSize * (baseLine / baseFont));
    const letterSpacing = r3((b.track || 0) * fontSize * trackScale);
    const naturalW = b.baseW ?? b.w;
    // L4: body line length <= 22 CJK chars. widthCap still applies, so this can
    // only narrow the box, never widen it.
    const bodyW = b.role === 'body' ? 22 * fontSize : Infinity;
    const w = Math.min(widthCap(preset, canvas, naturalW), bodyW);
    const m = measure.wrap(b.text, {
      fontSize,
      maxWidth: w,
      family: b.family,
      lineHeight,
      letterSpacing,
    });
    return {
      ...b,
      preset,
      level: lv,
      baseW: naturalW,
      w,
      h: r2(m.height),
      lines: m.lines,
      fontSize,
      lineHeight,
      letterSpacing,
    };
  });
}

/**
 * Place the preset's groups around figureBox.
 *
 * @param {Array} components blocks from measurePresetBlocks (needs role/w/h)
 * @param {object} opts
 * @param {string} opts.preset
 * @param {{w:number,h:number}} opts.canvas
 * @param {{x:number,y:number,w:number,h:number}|null} opts.figureBox
 * @param {Map<string,{x:number,y:number}>|null} [opts.prev] last accepted group positions
 * @param {number} [opts.margin] clearance from figureBox (default 24)
 * @param {number} [opts.gap] min gap between text groups (default 10)
 * @returns {{preset:string, level:number, components:Array, groups:Map, forced:Array, violations:Array, minClearance:number|null}}
 */
export function placePreset(components, opts) {
  const canvas = opts.canvas;
  const preset = normalizePreset(opts.preset);
  const margin = opts.margin ?? PRESET_MARGIN;
  const gap = opts.gap ?? TEXT_GAP;
  // L2: roles the caller has already decided to hide (meta → leadEn → lead).
  const hidden = new Set(opts.hide || []);
  const figureBox = validBox(opts.figureBox);
  const prev = opts.prev instanceof Map ? opts.prev : new Map();
  const byRole = new Map(components.map((c) => [c.role, c]));

  const box = contentBox(canvas);
  const fig = figureBox ? inflate(figureBox, margin) : null;
  // L3: P5 may only use the editorial column/row lines.
  const p5Lines = preset === 'P5' ? editorialLines(canvas, box) : null;

  const placed = [];
  const placedGroups = new Map();
  const memberRects = new Map();
  // L3: the two blocks on the same side of P5 share one column line.
  const sideLock = { left: null, right: null };
  const forced = [];
  const violations = [];
  let minClearance = Infinity;
  let hasFigure = false;

  for (const spec of presetGroups(preset)) {
    const members = spec.roles
      .filter((r) => !hidden.has(r))
      .map((r) => byRole.get(r))
      .filter(Boolean);
    if (!members.length) continue;
    const gw = Math.max(...members.map((m) => m.w));
    let gh = -GROUP_GAP;
    for (const m of members) gh += m.h + GROUP_GAP;
    // L4: head ↔ body need 24 px; the remaining neighbours keep TEXT_GAP.
    const groupGap = spec.id === 'head' || spec.id === 'body' ? Math.max(gap, HEAD_BODY_GAP) : gap;

    const p5side = p5Lines ? { tl: 'left', bl: 'left', tr: 'right', br: 'right' }[spec.pref] : null;
    const cands = groupCandidates({
      box,
      fig,
      gw,
      gh,
      pref: spec.pref,
      placed,
      prev: prev.get(spec.id) || null,
      gap: groupGap,
      adjacency: preset !== 'P5',
      lines: p5Lines,
      lockX: p5side ? sideLock[p5side] : null,
    });
    let chosen = null;
    let bestBad = null;
    for (const cand of cands) {
      const verdict = checkRect(cand, { box, fig, figureBox, placed, gap: groupGap, margin });
      if (verdict.ok) {
        chosen = { ...cand, figureClearance: verdict.figureClearance, textClearance: verdict.textClearance };
        break;
      }
      const bad = { ...cand, figureClearance: verdict.figureClearance, textClearance: verdict.textClearance, why: verdict.why };
      if (!bestBad || compareBad(bad, bestBad)) bestBad = bad;
    }
    if (!chosen) {
      chosen = bestBad || { x: box.x, y: box.y, figureClearance: -Infinity, textClearance: -Infinity };
      forced.push({
        group: spec.id,
        why: chosen.why || 'no candidate',
        clearance: Number.isFinite(chosen.figureClearance) ? r2(chosen.figureClearance) : null,
      });
    }
    // L3: the first legal block on a side fixes that side's column line.
    if (p5side && sideLock[p5side] == null) sideLock[p5side] = chosen.x;
    if (figureBox) {
      hasFigure = true;
      if (Number.isFinite(chosen.figureClearance)) minClearance = Math.min(minClearance, chosen.figureClearance);
      // A violation is an actual overlap with figureBox, not the 24 px margin
      // (the margin is the *selection* rule; the hard rule is "no intersection").
      if (chosen.figureClearance < -EPS) violations.push({ group: spec.id, clearance: r2(chosen.figureClearance) });
    }

    const groupRect = { x: chosen.x, y: chosen.y, w: gw, h: gh };
    placed.push(groupRect);
    placedGroups.set(spec.id, groupRect);

    const alignRight = spec.align === 'right';
    let y = chosen.y;
    for (const m of members) {
      const x = alignRight ? chosen.x + gw - m.w : chosen.x;
      memberRects.set(m.role, { x: r2(x), y: r2(y), w: m.w, h: m.h });
      y += m.h + GROUP_GAP;
    }
  }

  const outComponents = components.map((c) => {
    if (hidden.has(c.role)) return { ...c, hidden: true };
    const r = memberRects.get(c.role);
    return r ? { ...c, x: r.x, y: r.y, w: r.w, h: r.h, rect: r } : { ...c };
  });

  return {
    preset,
    level: components.length ? (components[0].level ?? 0) : 0,
    components: outComponents,
    groups: placedGroups,
    forced,
    violations,
    hidden: [...hidden],
    minClearance: hasFigure && Number.isFinite(minClearance) ? r2(minClearance) : null,
  };
}

/** Prefer the least-bad candidate: larger figure clearance, then larger text gap. */
function compareBad(a, b) {
  const fa = Number.isFinite(a.figureClearance) ? a.figureClearance : -Infinity;
  const fb = Number.isFinite(b.figureClearance) ? b.figureClearance : -Infinity;
  if (fa !== fb) return fa > fb;
  const ta = Number.isFinite(a.textClearance) ? a.textClearance : -Infinity;
  const tb = Number.isFinite(b.textClearance) ? b.textClearance : -Infinity;
  return ta > tb;
}

/* ------------------------------------------------------------------ */
/* internals                                                           */
/* ------------------------------------------------------------------ */

/**
 * Reject a non-null but malformed figureBox loudly. Without this, NaN makes
 * every clearance comparison false (`NaN < 24.5` is false), so the solver
 * silently lays text out as if there were no subject at all.
 */
function validBox(box) {
  if (box == null) return null;
  const ok =
    Number.isFinite(box.x) &&
    Number.isFinite(box.y) &&
    Number.isFinite(box.w) &&
    Number.isFinite(box.h) &&
    box.w > 0 &&
    box.h > 0;
  if (!ok) throw new Error(`placePreset: invalid figureBox ${JSON.stringify(box)}`);
  return box;
}

function contentBox(canvas) {
  const mx = canvas.w * GRID.marginX;
  const my = canvas.h * GRID.marginY;
  return { x: mx, y: my, w: canvas.w - 2 * mx, h: canvas.h - 2 * my };
}

/**
 * L3: the only x/y lines P5 may use — the page's 12-column grid (32 px side
 * margin) and its 12 equal rows, clipped to the canvas content box.
 */
function editorialLines(canvas, box) {
  const colW = (canvas.w - 64) / GRID.columns;
  const rowH = canvas.h / 12;
  const xs = [];
  for (let k = 0; k <= GRID.columns; k++) {
    const x = r2(32 + k * colW);
    if (x >= box.x - 0.01 && x <= box.x + box.w + 0.01) xs.push(x);
  }
  const ys = [];
  for (let k = 0; k <= 12; k++) {
    const y = r2(32 + k * rowH);
    if (y >= box.y - 0.01 && y <= box.y + box.h + 0.01) ys.push(y);
  }
  return { xs, ys };
}

function inflate(r, m) {
  return { x: r.x - m, y: r.y - m, w: r.w + 2 * m, h: r.h + 2 * m };
}

/** AABB clearance: positive = separation distance, negative = overlap depth. */
function clearance(a, b) {
  const dx = Math.max(b.x - (a.x + a.w), a.x - (b.x + b.w));
  const dy = Math.max(b.y - (a.y + a.h), a.y - (b.y + b.h));
  return Math.max(dx, dy);
}

const EPS = 0.5;

function checkRect(rect, { box, fig, figureBox, placed, gap, margin }) {
  if (rect.x < box.x - EPS || rect.y < box.y - EPS) return { ok: false, why: 'canvas', figureClearance: -Infinity, textClearance: -Infinity };
  if (rect.x + rect.w > box.x + box.w + EPS || rect.y + rect.h > box.y + box.h + EPS)
    return { ok: false, why: 'canvas', figureClearance: -Infinity, textClearance: -Infinity };
  // Clearance is measured against the *real* figureBox. `max(dx, dy) >= margin`
  // is exactly "does not intersect figureBox inflated by margin" (separation on
  // at least one axis), so the reported number and the selection rule agree.
  let figureClearance = Infinity;
  if (figureBox) {
    figureClearance = clearance(rect, figureBox);
    // 0.5 px of slack on the *selection* rule: box coordinates are rounded to
    // 0.01 and the DOM lays out fractions, so a slot chosen at exactly 24.00
    // printed 23.95 in the browser assertion. Requiring 24.5 keeps the painted
    // rect >= 24 px even after rounding.
    if (figureClearance < margin + 0.5) {
      return { ok: false, why: 'figure-margin', figureClearance, textClearance: Infinity };
    }
  }
  if (fig && clearance(rect, fig) < -EPS) {
    return { ok: false, why: 'figure', figureClearance, textClearance: Infinity };
  }
  let textClearance = Infinity;
  for (const p of placed) {
    const c = clearance(rect, inflate(p, gap));
    if (c < -EPS) return { ok: false, why: 'text-overlap', figureClearance, textClearance: c };
    textClearance = Math.min(textClearance, c);
  }
  return { ok: true, figureClearance, textClearance };
}

function prefScore(pref, rect, box) {
  // Every candidate carries its own w/h. A missing field used to make
  // `right`/`bottom` NaN, which silently turned the preference sort into
  // insertion order (P3 stayed left-aligned and P4 stacked downwards).
  const w = rect.w ?? rect.width ?? 0;
  const h = rect.h ?? rect.height ?? 0;
  const right = box.x + box.w - (rect.x + w);
  const bottom = box.y + box.h - (rect.y + h);
  switch (pref) {
    case 'top':
      return rect.y + 0.25 * rect.x;
    case 'bottom':
      return bottom + 0.25 * rect.x;
    case 'left':
      return rect.x + 0.25 * rect.y;
    case 'right':
      return right + 0.25 * rect.y;
    case 'tl':
      return rect.x + rect.y;
    case 'tr':
      return right + rect.y;
    case 'bl':
      return rect.x + bottom;
    case 'br':
      return right + bottom;
    default:
      return rect.x + rect.y;
  }
}

function groupCandidates({ box, fig, gw, gh, pref, placed, prev, gap, adjacency, lines, lockX }) {
  if (lines) {
    // L3: P5 is grid-only — no figure-edge or adjacency slots, so every x is a
    // column line of the page grid; `lockX` pins the second block of a side to
    // the first block's line.
    const snapped = [];
    const onLock = (x) => lockX == null || Math.abs(x - lockX) <= 0.51;
    // Stability: keep the previous slot when it is still a legal line pair.
    if (prev && onLock(prev.x) && lines.xs.some((x) => Math.abs(x - prev.x) <= 0.51) && lines.ys.some((y) => Math.abs(y - prev.y) <= 0.51)) {
      snapped.push({ x: prev.x, y: prev.y, w: gw, h: gh });
    }
    for (const x of lines.xs) {
      if (!onLock(x)) continue;
      for (const y of lines.ys) {
        if (x + gw > box.x + box.w + 0.01 || y + gh > box.y + box.h + 0.01) continue;
        if (prev && Math.abs(x - prev.x) <= 0.51 && Math.abs(y - prev.y) <= 0.51) continue;
        snapped.push({ x, y, w: gw, h: gh });
      }
    }
    snapped.sort((a, b) => prefScore(pref, a, box) - prefScore(pref, b, box) || a.x - b.x || a.y - b.y);
    return snapped;
  }
  const xs = new Set();
  const ys = new Set();
  const colW = box.w / GRID.columns;
  const rowH = box.h / GRID.rows;
  const maxX = box.x + box.w - gw;
  const maxY = box.y + box.h - gh;

  const addX = (v) => {
    if (v >= box.x - 0.01 && v <= maxX + 0.01) xs.add(clamp(r2(v), box.x, maxX));
  };
  const addY = (v) => {
    if (v >= box.y - 0.01 && v <= maxY + 0.01) ys.add(clamp(r2(v), box.y, maxY));
  };

  for (let i = 0; i <= GRID.columns; i++) addX(box.x + i * colW);
  for (let j = 0; j <= GRID.rows; j++) addY(box.y + j * rowH);

  // Hug the figure's inflated edge — the tightest "text avoids the person"
  // positions, and the ones a human would call "designed". `fig` is ALREADY
  // inflated by `margin`, so its edges are the legal text edges (adding the
  // margin again was an off-by-24 that made a 247 px header miss a 269 px band).
  if (fig) {
    addX(fig.x - gw);
    addX(fig.x + fig.w);
    addY(fig.y - gh);
    addY(fig.y + fig.h);
  }

  // Stack against an already placed group (keeps the head/body/meta column).
  const adjacent = [];
  for (const p of adjacency ? placed : []) {
    addX(p.x);
    addX(p.x + p.w - gw);
    addY(p.y - gap - gh);
    addY(p.y + p.h + gap);
    adjacent.push({ x: p.x, y: p.y + p.h + gap, w: gw, h: gh });
    adjacent.push({ x: p.x, y: p.y - gap - gh, w: gw, h: gh });
    adjacent.push({ x: p.x + p.w + gap, y: p.y, w: gw, h: gh });
    adjacent.push({ x: p.x - gap - gw, y: p.y, w: gw, h: gh });
  }

  const out = [];
  const seen = new Set();
  const push = (x, y) => {
    const r = { x: r2(x), y: r2(y), w: gw, h: gh };
    if (r.x < box.x - 0.01 || r.y < box.y - 0.01) return;
    if (r.x + gw > box.x + box.w + 0.01 || r.y + gh > box.y + box.h + 0.01) return;
    const key = `${r.x}|${r.y}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(r);
  };

  // Tier 0: stay where we were — stability beats a marginally prettier slot.
  if (prev) push(prev.x, prev.y);
  // Tier 1: stack/adjacency positions, sorted by preference.
  adjacent.sort((a, b) => prefScore(pref, a, box) - prefScore(pref, b, box));
  for (const a of adjacent) push(a.x, a.y);
  // Tier 2: the grid, sorted by preference.
  const grid = [];
  for (const x of xs) for (const y of ys) grid.push({ x, y, w: gw, h: gh });
  grid.sort((a, b) => prefScore(pref, a, box) - prefScore(pref, b, box) || a.x - b.x || a.y - b.y);
  for (const g of grid) push(g.x, g.y);
  return out;
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}
function r2(v) {
  return Math.round(v * 100) / 100;
}
function r3(v) {
  return Math.round(v * 1000) / 1000;
}
