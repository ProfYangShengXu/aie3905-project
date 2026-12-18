/**
 * solve.mjs — grid-sampled candidates + hard gates + the thirteen-principle
 * score. Fully automatic: the author supplies copy + seed, never coordinates.
 *
 * Candidate positions come from a *grid* (levels are written down in
 * `GRID`), not from random search. The seeded RNG is only used to break exact
 * ties and to vary candidate batches deterministically, so the same JSON +
 * seed always yields the same layout.
 *
 * Hard gates (architecture §三): free of the subject, no component overlap,
 * WCAG contrast, inside the canvas unless the component declares a bleed.
 * If no candidate clears every gate, the solver relaxes the subject gate (up
 * to a documented overlap budget) and records why — it never silently drops a
 * component.
 */

import { makeRng } from './rng.mjs';
import { scoreLayout, DEFAULT_WEIGHTS } from './score.mjs';
import { fragmentComponents } from './fragments.mjs';

export const GRID = Object.freeze({
  columns: 12,
  rows: 24,
  marginX: 0.06,
  marginY: 0.05,
});

export const FAMILY = Object.freeze({
  display: '"Noto Serif CJK SC", "Source Han Serif SC", "Songti SC", serif',
  text: '"Noto Sans CJK SC", "Source Han Sans SC", "PingFang SC", sans-serif',
  mono: '"Noto Sans Mono CJK SC", "DejaVu Sans Mono", monospace',
});

/** Modular scale, ratio 1.333 (perfect fourth), base 18. */
export const TYPE_SCALE = {
  ratio: 1.333,
  base: 18,
  sizes: [18, 24, 32, 42.7, 56.9, 75.9, 101.2, 134.9],
};

const r2 = (v) => Math.round(v * 100) / 100;

export function gridSpec(canvas) {
  const g = GRID;
  const contentW = canvas.w * (1 - 2 * g.marginX);
  const contentH = canvas.h * (1 - 2 * g.marginY);
  return {
    canvas,
    marginX: canvas.w * g.marginX,
    marginY: canvas.h * g.marginY,
    contentW,
    contentH,
    colW: contentW / g.columns,
    rowH: contentH / g.rows,
    columns: g.columns,
    rows: g.rows,
  };
}

export function artBoxPx(poster) {
  const c = poster.canvas;
  const b = poster.artBox || { x: 0.5, y: 0.12, w: 0.44, h: 0.76 };
  return { x: b.x * c.w, y: b.y * c.h, w: b.w * c.w, h: b.h * c.h };
}

/* ------------------------------------------------------------------ */
/* component model                                                     */
/* ------------------------------------------------------------------ */

export function buildTextComponents(poster, palette) {
  const copy = poster.copy || {};
  // Per-poster type overrides: the realtime page types its short body larger
  // and looser than the static posters, so the shared defaults stay put and the
  // page declares {role: {fontSize, leading, cols}} in POSTER.typeOverrides.
  const typeOf = (role) => (poster.typeOverrides && poster.typeOverrides[role]) || {};
  const comps = [];
  const add = (spec) => {
    if (!spec.text) return;
    const leading = spec.leading || 1.2;
    const lineHeight = Math.round(spec.fontSize * leading * 100) / 100;
    comps.push({
      id: spec.id,
      role: spec.role,
      kind: 'text',
      group: spec.group,
      priority: spec.priority,
      text: String(spec.text),
      fontSize: spec.fontSize,
      lineHeight,
      family: spec.family,
      color: spec.color || palette.ink,
      track: spec.track || 0,
      cols: spec.cols,
      align: spec.align || 'left',
      bleedAllowed: !!spec.bleedAllowed,
    });
  };

  add({ id: 'kicker', role: 'kicker', group: 'head', priority: 3, text: copy.kicker, fontSize: 18, leading: 1.2, family: FAMILY.text, color: palette.muted, cols: 5, track: 0.14 });
  add({ id: 'title', role: 'title', group: 'head', priority: 1, text: copy.title, fontSize: TYPE_SCALE.sizes[6], leading: 1.06, family: FAMILY.display, color: palette.ink, cols: 8, bleedAllowed: true });
  const leadType = typeOf('lead');
  add({ id: 'lead', role: 'lead', group: 'head', priority: 2, text: copy.lead, fontSize: leadType.fontSize ?? TYPE_SCALE.sizes[2], leading: leadType.leading ?? 1.32, family: FAMILY.display, color: palette.ink, cols: leadType.cols ?? 6 });
  add({ id: 'leadEn', role: 'leadEn', group: 'head', priority: 5, text: copy.leadEn, fontSize: 18, leading: 1.2, family: FAMILY.mono, color: palette.accent, cols: 5, track: 0.26 });
  const bodyType = typeOf('body');
  add({ id: 'body', role: 'body', group: 'body', priority: 4, text: copy.body, fontSize: bodyType.fontSize ?? TYPE_SCALE.sizes[1], leading: bodyType.leading ?? 1.5, family: FAMILY.text, color: palette.ink, cols: bodyType.cols ?? 7 });
  const metaText = Array.isArray(copy.meta) ? copy.meta.filter(Boolean).join('   ') : copy.meta;
  add({ id: 'meta', role: 'meta', group: 'meta', priority: 6, text: metaText, fontSize: 18, leading: 1.25, family: FAMILY.mono, color: palette.muted, cols: 6 });

  const frags = fragmentComponents(poster.fragments ?? 'auto', poster.canvas, palette);
  frags.forEach((f, i) => comps.push({ ...f, priority: 7 + i }));
  return comps;
}

/* ------------------------------------------------------------------ */
/* candidate generation                                                */
/* ------------------------------------------------------------------ */

function widthOptions(comp, grid) {
  if (comp.fixedSize) return [comp.w];
  const base = comp.cols || 6;
  // Include genuinely narrow options (2-4 columns). With only cols±1 the body
  // could never go below 6 columns (~454 px), so when the subject covered the
  // centre there was no candidate left and the solver silently overlapped the
  // person. Narrow widths let a line box sit in the side margins.
  const opts = [base, base - 1, base + 1, Math.min(base, 4), 3, 2]
    .filter((c) => c >= 2)
    .map((c) => c * grid.colW)
    .map((w) => Math.min(w, grid.canvas.w * 0.92));
  return [...new Set(opts.map(r2))];
}

function groupAnchor(comp, placed) {
  if (!comp.group) return null;
  const members = placed.filter((p) => p.group === comp.group && p.kind !== 'frag');
  if (!members.length) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const m of members) {
    x0 = Math.min(x0, m.x);
    y0 = Math.min(y0, m.y);
    x1 = Math.max(x1, m.x + m.w);
    y1 = Math.max(y1, m.y + m.h);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

function candidateXs(comp, w, anchor, grid, allowBleed) {
  const W = grid.canvas.w;
  const xs = new Set();
  // left rail, thirds, right rail — the lines alignment scores care about
  xs.add(r2(grid.marginX));
  xs.add(r2(W / 3));
  xs.add(r2((2 * W) / 3 - w));
  xs.add(r2(W - grid.marginX - w));
  for (let i = 0; i <= grid.columns; i++) {
    const x = grid.marginX + i * grid.colW;
    if (x + w <= W - grid.marginX + 0.5) xs.add(r2(x));
  }
  if (anchor) {
    xs.add(r2(anchor.x));
    xs.add(r2(anchor.x + anchor.w - w));
    xs.add(r2(anchor.x + (anchor.w - w) / 2));
    xs.add(r2(anchor.x - w - grid.colW * 0.5));
    xs.add(r2(anchor.x + anchor.w + grid.colW * 0.5));
  }
  if (allowBleed && comp.bleedAllowed) {
    xs.add(r2(-0.06 * W));
    xs.add(r2(W - w + 0.06 * W));
  }
  return [...xs].filter((x) => x > -W * 0.2 && x < W);
}

function candidateYs(comp, h, anchor, grid) {
  const H = grid.canvas.h;
  const ys = new Set();
  ys.add(r2(grid.marginY));
  ys.add(r2(H / 3 - h / 2));
  ys.add(r2((2 * H) / 3 - h / 2));
  ys.add(r2(H - grid.marginY - h));
  for (let j = 0; j <= grid.rows; j++) {
    const y = grid.marginY + j * grid.rowH;
    if (y + h <= H - grid.marginY + 0.5) ys.add(r2(y));
  }
  if (anchor) {
    const gap = grid.rowH * 0.45;
    ys.add(r2(anchor.y - h - gap));
    ys.add(r2(anchor.y + anchor.h + gap));
    ys.add(r2(anchor.y));
    ys.add(r2(anchor.y + anchor.h - h));
  }
  return [...ys].filter((y) => y > -H * 0.2 && y < H);
}

function sampleDeterministic(list, K) {
  if (list.length <= K) return list;
  const out = [];
  const step = list.length / K;
  for (let i = 0; i < K; i++) out.push(list[Math.min(list.length - 1, Math.floor(i * step))]);
  return out;
}

export function generateCandidates(comp, state) {
  const { grid, measure, placed, allowBleed, K } = state;
  const anchor = groupAnchor(comp, placed);
  const widths = widthOptions(comp, grid);
  const boxes = [];
  const seen = new Set();
  for (const w of widths) {
    let lines;
    let h;
    if (comp.fixedSize) {
      // A fixed-box component (realtime text: measured once, never re-wrapped)
      // keeps its line breaks so the score's measure/leading items still read
      // the real text instead of an empty line list.
      lines = comp.lines || [];
      h = comp.h;
    } else {
      const m = measure.wrap(comp.text, {
        fontSize: comp.fontSize,
        maxWidth: w,
        family: comp.family,
        lineHeight: comp.lineHeight,
      });
      if (!m.lines.length || !m.lines[0]) continue;
      lines = m.lines;
      h = m.height;
    }
    let xs = candidateXs(comp, w, anchor, grid, allowBleed);
    let ys = candidateYs(comp, h, anchor, grid);
    // Cap the generated grid before materialising every x*y box. The old code
    // generated the full product and only sampled afterwards; on the 11-component
    // decor poster that was 720+ boxes per component and 368 ms of solve.
    const budget = K ? Math.max(24, K * 4) : 1e9;
    if (xs.length * ys.length > budget) {
      const keepX = Math.max(2, Math.min(xs.length, Math.round(Math.sqrt((budget * xs.length) / ys.length))));
      const keepY = Math.max(2, Math.min(ys.length, Math.ceil(budget / keepX)));
      xs = sampleDeterministic(xs, keepX);
      ys = sampleDeterministic(ys, keepY);
    }
    for (const x of xs) {
      for (const y of ys) {
        const box = {
          ...comp,
          x: r2(x),
          y: r2(y),
          w: r2(w),
          h: r2(h),
          lines,
        };
        box.bleed =
          !!comp.bleedAllowed &&
          (box.x < -0.5 || box.y < -0.5 || box.x + box.w > grid.canvas.w + 0.5 || box.y + box.h > grid.canvas.h + 0.5);
        const key = `${box.x}|${box.y}|${box.w}|${box.h}`;
        if (seen.has(key)) continue;
        seen.add(key);
        boxes.push(box);
      }
    }
  }
  return boxes;
}

/* ------------------------------------------------------------------ */
/* the solve                                                           */
/* ------------------------------------------------------------------ */

/**
 * @param {object} poster parsed poster JSON
 * @param {object} opts {boundary, palette, measure, weights, K, canvas, variant, paradigm}
 */
export function solvePoster(poster, opts = {}) {
  const canvas = opts.canvas || poster.canvas;
  const palette = opts.palette;
  const measure = opts.measure;
  const boundary = opts.boundary;
  const weights = opts.weights || DEFAULT_WEIGHTS;
  const K = opts.K ?? 48;
  const variant = opts.variant ?? 0;
  const seed = poster.seed;
  const rng = makeRng(`${seed}|${poster.id}|v${variant}`);

  const grid = gridSpec(canvas);
  // The realtime path solves *fixed-box* components: their widths/heights are
  // measured once at boot, so a re-solve can only choose x/y. That is what keeps
  // the 6 Hz solve from ever changing a DOM box (and therefore from ever
  // triggering layout). Static posters keep the original auto-width behaviour.
  const all = opts.components ? opts.components.slice() : buildTextComponents(poster, palette);
  // Deterministic priority order; stable sort keeps author intent for ties.
  const order = all
    .slice()
    .sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));

  const placed = [];
  const diagnostics = {
    id: poster.id,
    paradigm: opts.paradigm || poster.paradigm,
    seed,
    variant,
    components: [],
    candidates: 0,
    forced: [],
    relaxed: [],
    timings: {},
  };
  const t0 = now();
  let genMs = 0;
  let scoreMs = 0;
  const art = opts.includeArt === false ? null : {
    id: 'art',
    role: 'art',
    kind: 'art',
    group: 'art',
    x: artBoxPx(poster).x,
    y: artBoxPx(poster).y,
    w: artBoxPx(poster).w,
    h: artBoxPx(poster).h,
    fontSize: 72,
    lineHeight: 72,
    lines: [],
    color: palette.ink,
    tonalDelta: 0.55,
  };

  for (const comp of order) {
    const state = { grid, measure, placed, allowBleed: true, boundary, K };
    const g0 = now();
    let cands = generateCandidates(comp, state);
    genMs += now() - g0;
    // Spread deterministic sampling across the grid: shuffle-order is fixed by
    // the RNG, then evenly sampled so each width/region is represented.
    const ordered = rng.shuffle(cands);
    cands = sampleDeterministic(ordered, K);
    diagnostics.candidates += cands.length;

    let best = null;
    let fallback = null;
    for (const cand of cands) {
      const testComponents = art ? [art, ...placed, cand] : [...placed, cand];
      const s0 = now();
      const sc = scoreLayout(
        { canvas, components: testComponents, boundary, palette },
        { weights }
      );
      scoreMs += now() - s0;
      const hard = sc.gates.failures.filter(
        (f) => f.gate === 'overlap' || f.gate === 'wcag' || f.gate === 'canvas'
      );
      const free = boundary ? boundary.freeRatio(cand) : 1;
      if (sc.gates.passed) {
        if (!best || sc.total > best.total + 1e-9) best = { cand, total: sc.total, free, sc };
      } else if (hard.length === 0) {
        // Only the subject gate failed: keep as a ranked fallback.
        const key = free * 10 + sc.total;
        if (!fallback || key > fallback.key) fallback = { cand, total: sc.total, free, sc, key, gap: 1 - free };
      }
    }

    if (!best && fallback) {
      best = fallback;
      diagnostics.relaxed.push({ id: comp.id, free: r2(fallback.free), gap: r2(fallback.gap) });
    }
    if (!best) {
      // Last resort: least-overlapping candidate, explicitly recorded.
      let least = null;
      for (const cand of cands) {
        const free = boundary ? boundary.freeRatio(cand) : 1;
        if (!least || free > least.free) least = { cand, free, total: 0 };
      }
      best = least;
      diagnostics.forced.push({ id: comp.id, reason: 'no candidate cleared overlap/canvas gates', free: r2(least.free) });
    }

    const chosen = { ...best.cand };
    placed.push(chosen);
    diagnostics.components.push({ id: chosen.id, x: chosen.x, y: chosen.y, w: chosen.w, h: chosen.h, free: r2(best.free) });
  }

  const components = art ? [art, ...placed] : placed;
  const finalScore = scoreLayout({ canvas, components, boundary, palette }, { weights });
  const t1 = now();
  diagnostics.timings.solveMs = r2(t1 - t0);
  diagnostics.timings.genMs = r2(genMs);
  diagnostics.timings.scoreMs = r2(scoreMs);
  diagnostics.gates = finalScore.gates;
  return {
    posterId: poster.id,
    paradigm: opts.paradigm || poster.paradigm,
    canvas,
    components,
    art,
    palette,
    boundary,
    score: finalScore,
    weights,
    diagnostics,
    seed,
    variant,
  };
}

/**
 * Place decorative fragments around already-positioned (DOM) text.
 * Used by the negative template, where text wraps natively via shape-outside
 * and is not solved. Fragments still query the Boundary before landing.
 */
export function solveFragments(poster, { placed = [], boundary, palette, canvas, K = 40 } = {}) {
  const grid = gridSpec(canvas);
  const frags = fragmentComponents(poster.fragments ?? 'auto', canvas, palette);
  const out = [];
  const occupied = [...placed];
  const diagnostics = { placed: [], dropped: [] };
  for (const comp of frags) {
    const cands = generateCandidates(comp, { grid, measure: null, placed: occupied, allowBleed: true, K });
    let best = null;
    for (const c of cands) {
      const free = boundary ? boundary.freeRatio(c) : 1;
      if (free < 0.985) continue;
      if (occupied.some((p) => intersects(c, p))) continue;
      const aligned = occupied.some(
        (p) =>
          Math.abs(p.x - c.x) < 1 ||
          Math.abs(p.x + p.w - (c.x + c.w)) < 1 ||
          Math.abs(p.x - (c.x + c.w)) < 1
      );
      const score = free * 2 + (aligned ? 1 : 0) - (c.y / canvas.h) * 0.15 - (c.x / canvas.w) * 0.05;
      if (!best || score > best.score) best = { c, score, free };
    }
    if (!best) {
      // documented relaxation: accept any free, non-overlapping slot
      for (const c of cands) {
        const free = boundary ? boundary.freeRatio(c) : 1;
        if (free < 0.7) continue;
        if (occupied.some((p) => intersects(c, p))) continue;
        if (!best || free > best.free) best = { c, score: 0, free };
      }
    }
    if (!best) {
      diagnostics.dropped.push({ id: comp.id, reason: 'no free slot' });
      continue;
    }
    const chosen = { ...best.c, bleed: best.c.bleed || false };
    out.push(chosen);
    occupied.push(chosen);
    diagnostics.placed.push({ id: chosen.id, x: chosen.x, y: chosen.y, w: chosen.w, h: chosen.h, free: r2(best.free) });
  }
  return { components: out, diagnostics };
}

function intersects(a, b) {
  return !(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y);
}

function now() {
  if (typeof performance !== 'undefined' && performance.now) return performance.now();
  return Date.now();
}

/** A JSON-safe dump of a solved layout (no Boundary / no functions). */
export function layoutToJSON(layout) {
  return {
    id: layout.posterId,
    paradigm: layout.paradigm,
    canvas: layout.canvas,
    seed: layout.seed,
    components: layout.components.map((c) => ({
      id: c.id,
      role: c.role,
      kind: c.kind,
      group: c.group,
      x: r2(c.x),
      y: r2(c.y),
      w: r2(c.w),
      h: r2(c.h),
      fontSize: c.fontSize,
      lineHeight: c.lineHeight,
      color: c.color,
      lines: c.lines || [],
      text: c.text || '',
      bleed: !!c.bleed,
    })),
    total: layout.score.total,
    items: layout.score.items,
    gates: layout.score.gates,
    diagnostics: layout.diagnostics,
  };
}

/** Criterion 8 negative construction: move the title to 0.1H and rescore. */
export function withTitleMoved(layout, yFrac = 0.1) {
  const components = layout.components.map((c) =>
    c.role === 'title' ? { ...c, y: layout.canvas.h * yFrac } : c
  );
  return scoreLayout(
    { canvas: layout.canvas, components, boundary: layout.boundary, palette: layout.palette },
    { weights: layout.weights }
  );
}
