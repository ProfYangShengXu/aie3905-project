/**
 * poster.js — client for the static poster pages.
 *
 * Decorative paradigm: solve every component, then position the DOM nodes.
 * Negative paradigm: text stays in normal flow and wraps via shape-outside;
 * decorations are placed by the same Boundary, and the score is read from the
 * *real* line boxes (Range.getClientRects), not from an estimate.
 *
 * Nothing here is asynchronous in a non-deterministic way: fonts are awaited,
 * the solve is synchronous, and `window.__collage` exposes the readings the
 * acceptance script consumes.
 */

import { Boundary } from './lib/boundary.mjs';
import { createMeasure } from './lib/measure.mjs';
import { scoreLayout, DEFAULT_WEIGHTS, OVERFIT_WEIGHTS } from './lib/score.mjs';
import { solvePoster, solveFragments, layoutToJSON, withTitleMoved } from './lib/solve.mjs';
import { makeRng } from './lib/rng.mjs';

const stage = document.getElementById('stage');
const posterEl = stage?.querySelector('.poster');
const dataEl = document.getElementById('poster-data');
const data = JSON.parse(dataEl.textContent);
const poster = data.poster;
const canvas = poster.canvas;
const params = new URLSearchParams(location.search);
const variant = Number(params.get('variant') || data.variant || 0);
const tBoot = performance.now();

if (params.get('export') === '1') document.documentElement.classList.add('exporting');

const api = {
  id: poster.id,
  paradigm: poster.paradigm,
  ready: false,
  error: null,
  variant,
  perf: {},
  weightPresets: { default: DEFAULT_WEIGHTS, overfit: OVERFIT_WEIGHTS },
};
window.__collage = api;
window.__layoutReady = api;

boot().catch((err) => {
  api.error = String(err && err.stack ? err.stack : err);
  api.ready = false;
  console.error('[collage]', err);
  // Leave the static flow layout in place: every word is still readable.
});

async function boot() {
  await loadFonts();
  const tFonts = performance.now();

  let boundary;
  if (data.gridAlpha) {
    // Embedded 192x256 alpha (49 KB, base64). No PNG decode and no extra HTTP
    // round-trip on first paint.
    const bin = atob(data.gridAlpha);
    const alpha = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) alpha[i] = bin.charCodeAt(i);
    boundary = Boundary.fromAlpha(alpha, {
      canvas,
      view: data.box,
      grid: { w: 192, h: 256 },
      label: poster.id,
    });
  } else if (data.gridBin) {
    const buf = await (await fetch(data.gridBin)).arrayBuffer();
    boundary = Boundary.fromAlpha(new Uint8Array(buf), {
      canvas,
      view: data.box,
      grid: { w: 192, h: 256 },
      label: poster.id,
    });
  } else {
    boundary = await Boundary.load(data.gridUrl || data.maskUrl, {
      canvas,
      view: data.box,
      grid: { w: 192, h: 256 },
      label: poster.id,
    });
  }
  api.perf.maskMs = round(performance.now() - tFonts);
  api.boundary = boundary;

  const measure = createMeasure();
  let layout;
  let score;
  let frags = [];

  if (poster.paradigm === 'decor') {
    const t0 = performance.now();
    layout = solvePoster(poster, {
      boundary,
      palette: data.palette,
      measure,
      canvas,
      variant,
      K: 20,
      paradigm: 'decor',
    });
    api.perf.solveMs = round(performance.now() - t0);
    score = layout.score;
    applyDecor(layout);
    frags = layout.components.filter((c) => c.kind === 'frag');
  } else {
    const t0 = performance.now();
    const dom = readDomComponents(stage, canvas);
    const art = {
      id: 'art',
      role: 'art',
      kind: 'art',
      group: 'art',
      x: data.box.x,
      y: data.box.y,
      w: data.box.w,
      h: data.box.h,
      fontSize: 72,
      lineHeight: 72,
      lines: [],
      color: data.palette.ink,
      tonalDelta: 0.55,
    };
    const fr = solveFragments(poster, {
      placed: dom,
      boundary,
      palette: data.palette,
      canvas,
    });
    frags = fr.components;
    applyFrags(frags, 'accent');
    api.fragDropped = fr.diagnostics.dropped;
    const comps = [art, ...dom, ...frags];
    score = scoreLayout({ canvas, components: comps, boundary, palette: data.palette });
    layout = {
      posterId: poster.id,
      paradigm: 'negative',
      canvas,
      components: comps,
      art,
      palette: data.palette,
      boundary,
      score,
      weights: DEFAULT_WEIGHTS,
      diagnostics: { dom: true, frags: fr.diagnostics },
      seed: poster.seed,
      variant,
    };
    api.perf.solveMs = round(performance.now() - t0);
  }

  posterEl.dataset.solved = 'true';
  api.result = layoutToJSON(layout);
  api.result.score = api.result.items;
  api.result.palette = data.palette;
  api.perf.readyMs = round(performance.now() - tBoot);
  api.perf.totalMs = round(performance.now() - tBoot);
  api.perf.timeOriginReady = round(performance.now());
  api.layout = layout;
  api.frags = frags;
  // Acceptance hook: re-read the real DOM boxes and rescore without a reload.
  // Used by scripts/check.mjs for the shape-outside negative construction.
  api.recheck = () => {
    if (poster.paradigm !== 'negative') return null;
    const dom = readDomComponents(stage, canvas);
    const comps = [api.layout.art, ...dom, ...(api.frags || [])];
    const s = scoreLayout({ canvas, components: comps, boundary: api.boundary, palette: data.palette });
    return {
      total: s.total,
      items: s.items,
      gates: s.gates,
      components: dom.map((c) => ({
        id: c.id,
        kind: c.kind,
        x: round(c.x),
        y: round(c.y),
        w: round(c.w),
        h: round(c.h),
        occupancy: round(1 - api.boundary.freeRatio(c), 4),
      })),
    };
  };
  // Warm re-solve with the same inputs. The first solve pays V8 JIT and canvas
  // measure warm-up (~60 ms on the 11-component decor page); the budget in
  // ARCHITECTURE §三 is a steady-state number, so the check reports both.
  api.resolve = () => {
    if (poster.paradigm !== 'decor') return null;
    const t = performance.now();
    solvePoster(poster, {
      boundary: api.boundary,
      palette: data.palette,
      measure,
      canvas,
      variant,
      K: 20,
      paradigm: 'decor',
    });
    return round(performance.now() - t);
  };
  api.ready = true;
  api.solvedAt = performance.now();
  window.dispatchEvent(new CustomEvent('collage:ready', { detail: { id: poster.id, total: score.total } }));
}

async function loadFonts() {
  if (!document.fonts) return;
  const jobs = [
    '101.2px "Noto Serif CJK SC"',
    '32px "Noto Serif CJK SC"',
    '24px "Noto Sans CJK SC"',
    '18px "Noto Sans CJK SC"',
    '18px "Noto Sans Mono CJK SC"',
  ].map((f) => document.fonts.load(f).catch(() => null));
  await Promise.all(jobs);
  await document.fonts.ready;
}

/* ------------------------------------------------------------------ */
/* decor rendering                                                     */
/* ------------------------------------------------------------------ */

function applyDecor(layout) {
  for (const c of layout.components) {
    if (c.kind === 'frag') continue;
    if (c.kind === 'art') continue;
    const el = posterEl.querySelector(`[data-role="${c.role}"]`);
    if (!el) continue;
    el.style.left = c.x + 'px';
    el.style.top = c.y + 'px';
    el.style.width = c.w + 'px';
    el.style.margin = '0';
    el.style.fontSize = c.fontSize + 'px';
    el.style.lineHeight = c.lineHeight + 'px';
    if (c.track) el.style.letterSpacing = c.track + 'em';
    const spans = c.lines.map((line) => {
      const s = document.createElement('span');
      s.className = 'line';
      s.textContent = line;
      return s;
    });
    el.replaceChildren(...spans);
  }
  applyFrags(layout.components.filter((c) => c.kind === 'frag'), 'deco');
}

function applyFrags(frags, kind) {
  const host = posterEl.querySelector('[data-frags]');
  if (!host) return;
  host.replaceChildren();
  for (const f of frags) {
    const d = document.createElement('div');
    d.className = 'frag';
    d.dataset.frag = f.id;
    d.style.left = f.x + 'px';
    d.style.top = f.y + 'px';
    d.style.width = f.w + 'px';
    d.style.height = f.h + 'px';
    const tone = f.tone || 'accent';
    d.style.background =
      tone === 'ink'
        ? 'var(--ink)'
        : tone === 'rule'
          ? 'var(--rule)'
          : tone === 'accent'
            ? 'var(--accent)'
            : 'var(--tint-2)';
    d.style.opacity = kind === 'deco' ? '0.9' : '0.85';
    host.appendChild(d);
  }
}

/* ------------------------------------------------------------------ */
/* negative: read the real flow boxes                                  */
/* ------------------------------------------------------------------ */

function readDomComponents(root, canvasSize) {
  const stageRect = root.getBoundingClientRect();
  const scale = canvasSize.w / stageRect.width;
  const out = [];
  for (const el of root.querySelectorAll('[data-role]')) {
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') continue;
    const rects = lineRects(el, stageRect, scale);
    if (!rects.length) continue;
    const x = Math.min(...rects.map((r) => r.x));
    const y = Math.min(...rects.map((r) => r.y));
    const x1 = Math.max(...rects.map((r) => r.x + r.w));
    const y1 = Math.max(...rects.map((r) => r.y + r.h));
    out.push({
      id: el.dataset.role,
      role: el.dataset.role,
      kind: 'text',
      group: el.dataset.group || 'solo',
      text: el.textContent || '',
      x,
      y,
      w: x1 - x,
      h: y1 - y,
      fontSize: parseFloat(cs.fontSize) * scale,
      lineHeight: (parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.2) * scale,
      family: cs.fontFamily,
      color: cs.color,
      lines: rects.map((r) => r.text),
      track: parseFloat(cs.letterSpacing) / (parseFloat(cs.fontSize) || 1) || 0,
    });
  }
  return out;
}

/** Split an element's text into visual lines using per-character client rects. */
function lineRects(el, stageRect, scale) {
  const node = el.firstChild;
  if (!node || node.nodeType !== Node.TEXT_NODE) return [];
  const text = node.textContent;
  const lines = [];
  let cur = null;
  for (let i = 0; i < text.length; i++) {
    const r = document.createRange();
    r.setStart(node, i);
    r.setEnd(node, i + 1);
    const rects = r.getClientRects();
    if (!rects.length) continue;
    const rect = rects[0];
    const top = Math.round((rect.top - stageRect.top) / scale);
    const left = (rect.left - stageRect.left) / scale;
    if (!cur || Math.abs(cur.top - rect.top) > 1.5) {
      if (cur) lines.push(cur);
      cur = { text: text[i], x: left, y: top, right: left + rect.width / scale, top: rect.top, h: rect.height / scale };
    } else {
      cur.text += text[i];
      cur.right = Math.max(cur.right, left + rect.width / scale);
    }
  }
  if (cur) lines.push(cur);
  return lines
    .map((l) => ({
      text: l.text,
      x: l.x,
      y: l.y,
      w: Math.max(1, l.right - l.x),
      h: Math.max(1, l.h),
    }))
    .filter((l) => l.text.trim().length > 0);
}

/* ------------------------------------------------------------------ */
/* check hooks                                                         */
/* ------------------------------------------------------------------ */

/** Criterion 8 negative: move the title to 0.1H and rescore. */
api.withTitleOffset = (frac = 0.1) => {
  if (!api.layout || !api.layout.components) return null;
  return withTitleMoved(api.layout, frac);
};

/** Rescore the current components with another weight set. */
api.scoreWithWeights = (weights) => {
  if (!api.layout) return null;
  return scoreLayout(
    {
      canvas: api.layout.canvas,
      components: api.layout.components,
      boundary: api.boundary,
      palette: data.palette,
    },
    { weights }
  );
};

/** Criterion 7 negative: measure O(1) vs per-pixel freeRatio. */
api.bench = (mode = 'scan-full') => {
  const measure = createMeasure();
  const run = (boundary) => {
    const t0 = performance.now();
    const l = solvePoster(poster, {
      boundary,
      palette: data.palette,
      measure,
      canvas,
      variant,
      K: 20,
      paradigm: poster.paradigm === 'negative' ? 'decor' : poster.paradigm,
    });
    return { ms: performance.now() - t0, total: l.score.total };
  };
  const base = run(api.boundary);
  const scanBoundary = makeScanBoundary(api.boundary, canvas);
  const degraded = run(scanBoundary);
  return {
    baselineMs: round(base.ms),
    degradedMs: round(degraded.ms),
    ratio: degraded.ms / Math.max(1e-6, base.ms),
    mode,
    queries: api.boundary.w * api.boundary.h,
  };
};

api.freeRatioBench = (n = 100000) => {
  const rect = { x: 120, y: 180, w: 320, h: 96 };
  let t0 = performance.now();
  let acc = 0;
  for (let i = 0; i < n; i++) acc += api.boundary.freeRatio(rect);
  const satMs = performance.now() - t0;
  const scan = makeScanBoundary(api.boundary, canvas);
  const m = 400;
  t0 = performance.now();
  for (let i = 0; i < m; i++) acc += scan.freeRatio(rect);
  const scanMs = performance.now() - t0;
  return {
    satPerQueryMs: satMs / n,
    scanPerQueryMs: scanMs / m,
    ratio: scanMs / m / (satMs / n),
    n,
    m,
    acc,
  };
};

function makeScanBoundary(boundary, canvasSize) {
  const dim = Math.max(1, Math.round(canvasSize.w) * Math.round(canvasSize.h));
  const step = 2; // two-pixel stride keeps the negative construction finite
  return {
    ...boundary,
    freeRatio(rect) {
      const v = boundary.view;
      const x0 = Math.max(v.x, rect.x);
      const y0 = Math.max(v.y, rect.y);
      const x1 = Math.min(v.x + v.w, rect.x + rect.w);
      const y1 = Math.min(v.y + v.h, rect.y + rect.h);
      if (x1 <= x0 || y1 <= y0) return 1;
      let occ = 0;
      let n = 0;
      // Deliberately O(canvas): this is what "逐像素扫描" looks like when the
      // integral image is removed.
      for (let y = Math.max(0, Math.round(rect.y % step)); y < Math.round(canvasSize.h); y += step) {
        const cy = Math.min(boundary.h - 1, Math.max(0, Math.floor((y - v.y) / boundary.cellH)));
        const rowBase = cy * boundary.w;
        for (let x = 0; x < Math.round(canvasSize.w); x += step) {
          const cx = Math.min(boundary.w - 1, Math.max(0, Math.floor((x - v.x) / boundary.cellW)));
          occ += boundary.alpha[rowBase + cx] / 255;
          n++;
        }
      }
      return 1 - occ / Math.max(1, n);
    },
    _degraded: true,
    dim,
  };
}

/** Deterministic candidate batch for criterion 10 (varies grid/seed). */
api.candidates = (count = 12) => {
  const measure = createMeasure();
  const out = [];
  const rng = makeRng(`${poster.seed}|batch`);
  for (let i = 0; i < count; i++) {
    const l = solvePoster(poster, {
      boundary: api.boundary,
      palette: data.palette,
      measure,
      canvas,
      variant: i + 1,
      K: 20,
      paradigm: poster.paradigm === 'negative' ? 'decor' : poster.paradigm,
    });
    out.push({ variant: i + 1, total: l.score.total, components: layoutToJSON(l).components });
  }
  return out;
};

api.serialize = () => ({
  id: api.id,
  paradigm: api.paradigm,
  ready: api.ready,
  error: api.error,
  perf: api.perf,
  result: api.result,
});

function round(v) {
  return Math.round(v * 1000) / 1000;
}
