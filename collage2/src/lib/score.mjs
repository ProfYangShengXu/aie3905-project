/**
 * score.mjs — the thirteen aesthetic composition principles, each with a
 * computable proxy. Every item returns a value, a target range, a 0..1 score
 * and a human-readable explanation, so `out/<id>.score.json` is auditable.
 *
 * The thirteen (architecture §三 "分四族，共十三条"):
 *   构图   光心 / 三分 / 非对称平衡 / 张力
 *   格式塔 分组间距 / 对齐 / 邻近度
 *   排版   字阶 / 行宽 / 行距
 *   层次   尺寸对比 / 明度对比 / 留白
 *
 * 明度对比 is also a hard gate, so it carries weight 0 in the weighted sum
 * (the doc's "剩下十二项打分"). All thirteen are still reported.
 *
 * Target ranges are the ones written in ARCHITECTURE.md; the provenance is
 * documented in README.md (WCAG 2.2, Bringhurst, Müller-Brockmann).
 */

import { wcagContrast } from 'culori';

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const lerp = (a, b, t) => a + (b - a) * t;

/** Weights: one set for every poster. Tuned on the three example artworks. */
export const DEFAULT_WEIGHTS = Object.freeze({
  'optical-center': 1.0,
  thirds: 1.15,
  balance: 0.95,
  tension: 0.7,
  'group-spacing': 1.0,
  alignment: 0.85,
  proximity: 0.8,
  'type-scale': 0.8,
  measure: 0.9,
  leading: 0.65,
  'size-contrast': 0.85,
  // contrast is a hard gate; weight 0 keeps it out of the sum
  contrast: 0,
  whitespace: 1.1,
});

/** An intentionally over-fitted weight set used by the negative construction. */
export const OVERFIT_WEIGHTS = Object.freeze({
  ...DEFAULT_WEIGHTS,
  thirds: 0,
  balance: 0,
  whitespace: 0,
  measure: 4,
  leading: 4,
});

export function weightedTotal(items, weights = DEFAULT_WEIGHTS) {
  let num = 0;
  let den = 0;
  for (const item of items) {
    const w = weights[item.id] ?? 0;
    if (!w) continue;
    num += w * item.score;
    den += w;
  }
  return den ? num / den : 0;
}

/** Visual weight: area x tonal contrast x log(size). */
function visualWeight(c, palette) {
  const area = Math.abs(c.w * c.h) / (c.canvasW * c.canvasH);
  const l = c.fontSize ? Math.log10(1 + c.fontSize) : 1;
  const tonal = c.tonalDelta ?? paletteDelta(c, palette);
  const kindFactor = c.kind === 'art' ? 0.65 : c.kind === 'frag' ? 0.45 : 1;
  return Math.max(1e-9, area * (0.35 + tonal) * l * kindFactor);
}

function paletteDelta(c, palette) {
  if (!palette) return 0.6;
  if (c.color && c.color !== palette.ink) {
    try {
      return Math.abs(0.5 - luminanceOf(c.color)) + 0.3;
    } catch {
      return 0.6;
    }
  }
  try {
    return Math.abs(luminanceOf(palette.paper) - luminanceOf(palette.ink));
  } catch {
    return 0.6;
  }
}

function luminanceOf(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex).trim());
  if (!m) return 0.5;
  const n = parseInt(m[1], 16);
  const srgb = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * srgb[0] + 0.7152 * srgb[1] + 0.0722 * srgb[2];
}

function gapBetween(a, b) {
  const dx = Math.max(0, Math.max(a.x - (b.x + b.w), b.x - (a.x + a.w)));
  const dy = Math.max(0, Math.max(a.y - (b.y + b.h), b.y - (a.y + a.h)));
  return Math.hypot(dx, dy);
}

function intersectArea(a, b) {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

function clusterCount(values, tol) {
  const sorted = values.slice().sort((a, b) => a - b);
  let count = 0;
  let last = -Infinity;
  for (const v of sorted) {
    if (v - last > tol) {
      count++;
      last = v;
    }
  }
  return count;
}

function intervalScore(value, lo, hi, falloff) {
  if (value >= lo && value <= hi) return 1;
  const d = value < lo ? lo - value : value - hi;
  return clamp01(1 - d / falloff);
}

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;
const LATIN_RE = /[A-Za-z0-9]/;

/* ------------------------------------------------------------------------ */
/* raster helpers for the whitespace item (coarse grid, never per-pixel)     */
/* ------------------------------------------------------------------------ */

function maskRaster(boundary, gw, gh, canvas) {
  const key = `${gw}x${gh}`;
  boundary._rasterCache = boundary._rasterCache || new Map();
  if (boundary._rasterCache.has(key)) return boundary._rasterCache.get(key);
  const out = new Uint8Array(gw * gh);
  const v = boundary.view;
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      const x = (gx + 0.5) / gw * canvas.w;
      const y = (gy + 0.5) / gh * canvas.h;
      if (x < v.x || x >= v.x + v.w || y < v.y || y >= v.y + v.h) continue;
      const cx = Math.min(boundary.w - 1, Math.max(0, Math.floor((x - v.x) / boundary.cellW)));
      const cy = Math.min(boundary.h - 1, Math.max(0, Math.floor((y - v.y) / boundary.cellH)));
      out[gy * gw + gx] = boundary.alpha[cy * boundary.w + cx] > 127 ? 1 : 0;
    }
  }
  boundary._rasterCache.set(key, out);
  return out;
}

function whitespaceStats(layout, gw = 48) {
  const { canvas, components } = layout;
  const gh = Math.max(1, Math.round((gw * canvas.h) / canvas.w));
  let grid;
  if (layout.boundary && typeof layout.boundary.alpha !== 'undefined') {
    grid = maskRaster(layout.boundary, gw, gh, canvas);
    grid = Uint8Array.from(grid);
  } else {
    grid = new Uint8Array(gw * gh);
  }
  for (const c of components) {
    if (c.kind === 'art') continue;
    const x0 = Math.max(0, Math.floor((c.x / canvas.w) * gw));
    const x1 = Math.min(gw, Math.ceil(((c.x + c.w) / canvas.w) * gw));
    const y0 = Math.max(0, Math.floor((c.y / canvas.h) * gh));
    const y1 = Math.min(gh, Math.ceil(((c.y + c.h) / canvas.h) * gh));
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) grid[y * gw + x] = 1;
  }
  let free = 0;
  for (let i = 0; i < grid.length; i++) if (!grid[i]) free++;
  const total = gw * gh;
  // connected components of free cells (4-neighbour), count large ones
  const seen = new Uint8Array(total);
  const minArea = Math.max(16, Math.round(total * 0.01));
  let regions = 0;
  const sizes = [];
  for (let i = 0; i < total; i++) {
    if (grid[i] || seen[i]) continue;
    let area = 0;
    const stack = [i];
    seen[i] = 1;
    while (stack.length) {
      const p = stack.pop();
      area++;
      const x = p % gw;
      const y = (p / gw) | 0;
      if (x > 0 && !grid[p - 1] && !seen[p - 1]) { seen[p - 1] = 1; stack.push(p - 1); }
      if (x < gw - 1 && !grid[p + 1] && !seen[p + 1]) { seen[p + 1] = 1; stack.push(p + 1); }
      if (y > 0 && !grid[p - gw] && !seen[p - gw]) { seen[p - gw] = 1; stack.push(p - gw); }
      if (y < gh - 1 && !grid[p + gw] && !seen[p + gw]) { seen[p + gw] = 1; stack.push(p + gw); }
    }
    sizes.push(area);
    if (area >= minArea) regions++;
  }
  return { free: free / total, regions, sizes, gw, gh };
}

/* ------------------------------------------------------------------------ */
/* the thirteen items                                                        */
/* ------------------------------------------------------------------------ */

/**
 * @param {object} layout {canvas, components, boundary?, palette?, art?}
 * @returns {{items:Array, total:number, gates:object, warnings:string[], whitespace:object}}
 */
export function scoreLayout(layout, { weights = DEFAULT_WEIGHTS, gridW = 48 } = {}) {
  const { canvas, components } = layout;
  const palette = layout.palette || { paper: '#f4efe6', ink: '#1b1a17' };
  const H = canvas.h;
  const W = canvas.w;
  const textComps = components.filter((c) => c.kind !== 'art');
  // Typography/gestalt items look at text only; decorative fragments still
  // count for balance, whitespace and the overlap/subject gates.
  const typeComps = textComps.filter((c) => c.kind === 'text');
  const withCanvas = textComps.map((c) => ({ ...c, canvasW: W, canvasH: H }));

  const totalWeight = withCanvas.reduce((s, c) => s + visualWeight(c, palette), 0) || 1;
  const items = [];

  // 1. 光心 — weighted centroid y should sit at 0.40–0.48H
  {
    let cy = 0;
    for (const c of withCanvas) {
      const w = visualWeight(c, palette);
      cy += w * (c.y + c.h / 2) / totalWeight;
    }
    const value = cy / H;
    const score = intervalScore(value, 0.4, 0.48, 0.18);
    items.push({
      id: 'optical-center',
      label: '光心',
      value: round(value, 4),
      target: [0.4, 0.48],
      pass: value >= 0.4 && value <= 0.48,
      score: round(score, 4),
      explain: `area×tonal×log(size) 加权重心 y=${value.toFixed(3)}H`,
    });
  }

  // 2. 三分 — title left or top on a 1/3 or 2/3 line (+-3%)
  {
    const title = components.find((c) => c.role === 'title');
    let value = 1;
    let detail = 'no title component';
    if (title) {
      const dx = Math.min(Math.abs(title.x / W - 1 / 3), Math.abs(title.x / W - 2 / 3));
      const dy = Math.min(Math.abs(title.y / H - 1 / 3), Math.abs(title.y / H - 2 / 3));
      value = Math.min(dx, dy);
      detail = `title edge x=${(title.x / W).toFixed(3)}W y=${(title.y / H).toFixed(3)}H; dist=${value.toFixed(3)}`;
    }
    const pass = value <= 0.03;
    items.push({
      id: 'thirds',
      label: '三分',
      value: round(value, 4),
      target: [0, 0.03],
      pass,
      score: round(clamp01(1 - value / 0.06), 4),
      explain: detail,
    });
  }

  // 3. 非对称平衡 — left/right moment ratio 0.6–1.4
  {
    let L = 0;
    let R = 0;
    for (const c of withCanvas) {
      const w = visualWeight(c, palette);
      const cx = c.x + c.w / 2;
      if (cx < W / 2) L += w * (W / 2 - cx);
      else R += w * (cx - W / 2);
    }
    const max = Math.max(L, R);
    const value = max > 0 ? Math.min(L, R) / max : 1;
    const pass = value >= 0.6 && value <= 1.4;
    items.push({
      id: 'balance',
      label: '非对称平衡',
      value: round(value, 4),
      target: [0.6, 1.4],
      pass,
      score: round(intervalScore(value, 0.6, 1.4, 0.35), 4),
      explain: `左右力矩 min/max=${value.toFixed(3)} (L=${L.toFixed(1)}, R=${R.toFixed(1)})`,
    });
  }

  // 4. 张力 — at least one element bleeds >5% of a canvas dimension
  {
    let value = 0;
    let who = '-';
    for (const c of components) {
      const over = Math.max(
        Math.max(0, -(c.x)) / W,
        Math.max(0, c.x + c.w - W) / W,
        Math.max(0, -(c.y)) / H,
        Math.max(0, c.y + c.h - H) / H
      );
      if (over > value) {
        value = over;
        who = c.id;
      }
    }
    const pass = value >= 0.05;
    items.push({
      id: 'tension',
      label: '张力',
      value: round(value, 4),
      target: [0.05, 1],
      pass,
      score: round(clamp01(value / 0.1), 4),
      explain: pass ? `${who} 出血 ${(value * 100).toFixed(1)}%` : '没有元素出血 >5%',
    });
  }

  // 5. 分组间距 — inter-group gap / intra-group max gap >= 1.6
  {
    const groups = new Map();
    for (const c of typeComps) {
      const g = c.group || 'solo';
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(c);
    }
    let maxIntra = 0;
    let minInter = Infinity;
    let hasIntra = false;
    let hasInter = false;
    for (const [g, members] of groups) {
      if (members.length > 1) {
        for (let i = 0; i < members.length; i++)
          for (let j = i + 1; j < members.length; j++) {
            maxIntra = Math.max(maxIntra, gapBetween(members[i], members[j]));
            hasIntra = true;
          }
      }
      for (const [g2, other] of groups) {
        if (g2 === g) continue;
        for (const a of members)
          for (const b of other) {
            minInter = Math.min(minInter, gapBetween(a, b));
            hasInter = true;
          }
      }
    }
    const value = hasIntra && hasInter && maxIntra > 0 ? minInter / maxIntra : 0;
    const pass = value >= 1.6;
    items.push({
      id: 'group-spacing',
      label: '分组间距',
      value: round(value, 4),
      target: [1.6, Infinity],
      pass,
      score: round(clamp01(value / 1.6), 4),
      explain: `minInter=${fmt(minInter)} / maxIntra=${fmt(maxIntra)} = ${value.toFixed(2)}`,
    });
  }

  // 6. 对齐 — left/right edges on at most four vertical lines
  {
    const edges = [];
    for (const c of typeComps) {
      edges.push(c.x);
      edges.push(c.x + c.w);
    }
    const count = clusterCount(edges, W * 0.02);
    const pass = count <= 4;
    items.push({
      id: 'alignment',
      label: '对齐',
      value: count,
      target: [0, 4],
      pass,
      score: round(pass ? 1 : clamp01(1 - (count - 4) * 0.2), 4),
      explain: `左右边界聚成 ${count} 条竖线（容差 2%W）`,
    });
  }

  // 7. 邻近度 — intra-group max gap <= half of inter-group min gap
  {
    const groups = new Map();
    for (const c of typeComps) {
      const g = c.group || 'solo';
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(c);
    }
    let maxIntra = 0;
    let minInter = Infinity;
    for (const [g, members] of groups) {
      if (members.length > 1) {
        for (let i = 0; i < members.length; i++)
          for (let j = i + 1; j < members.length; j++)
            maxIntra = Math.max(maxIntra, gapBetween(members[i], members[j]));
      }
      for (const [g2, other] of groups) {
        if (g2 === g) continue;
        for (const a of members) for (const b of other) minInter = Math.min(minInter, gapBetween(a, b));
      }
    }
    const value = minInter === Infinity || maxIntra === 0 ? 0 : maxIntra / minInter;
    const pass = value > 0 && value <= 0.5;
    items.push({
      id: 'proximity',
      label: '邻近度',
      value: round(value, 4),
      target: [0, 0.5],
      pass,
      score: round(pass ? 1 : clamp01(1 - (value - 0.5) * 1.5), 4),
      explain: `maxIntra=${fmt(maxIntra)} / minInter=${fmt(minInter)} = ${value.toFixed(2)}`,
    });
  }

  // 8. 字阶 — sizes on a modular scale (1.25 or 1.333), 3–4 levels
  {
    const sizes = [...new Set(typeComps.map((c) => Math.round(c.fontSize * 10) / 10))].sort((a, b) => a - b);
    let best = { ratio: 1.333, err: 1 };
    if (sizes.length >= 2) {
      const base = sizes[0];
      for (const ratio of [1.25, 1.333]) {
        let err = 0;
        for (const s of sizes) {
          const n = Math.log(s / base) / Math.log(ratio);
          err += Math.abs(n - Math.round(n));
        }
        err /= sizes.length;
        if (err < best.err) best = { ratio, err };
      }
    }
    const levels = sizes.length;
    const levelsScore = levels >= 3 && levels <= 4 ? 1 : levels === 2 ? 0.4 : clamp01(1 - Math.abs(levels - 3.5) * 0.25);
    const ratioScore = clamp01(1 - best.err * 2);
    const score = levelsScore * 0.5 + ratioScore * 0.5;
    const pass = levels >= 3 && levels <= 4 && best.err <= 0.12;
    items.push({
      id: 'type-scale',
      label: '字阶',
      value: { levels, ratio: best.ratio, err: round(best.err, 3), sizes },
      target: { levels: [3, 4], ratio: [1.25, 1.333] },
      pass,
      score: round(score, 4),
      explain: `${levels} 级 ${sizes.join('/')}；公比≈${best.ratio}，整数级误差 ${best.err.toFixed(3)}`,
    });
  }

  // 9. 行宽 — body CJK-equivalent characters per line
  {
    const body = components.find((c) => c.role === 'body');
    let value = 0;
    const lines = body?.lines?.length ? body.lines : [];
    if (lines.length) {
      const counts = lines.map((line) => {
        let cjk = 0;
        let latin = 0;
        for (const ch of line) {
          if (CJK_RE.test(ch)) cjk++;
          else if (LATIN_RE.test(ch)) latin++;
        }
        return cjk + latin / 2.2;
      });
      counts.sort((a, b) => a - b);
      value = counts[Math.floor(counts.length / 2)];
    }
    const pass = value >= 18 && value <= 34;
    items.push({
      id: 'measure',
      label: '行宽',
      value: round(value, 2),
      target: [18, 34],
      pass,
      score: round(intervalScore(value, 18, 34, 18), 4),
      explain: lines.length ? `正文中位 ${value.toFixed(1)} 个汉字当量/行（${lines.length} 行）` : '没有正文',
    });
  }

  // 10. 行距 — leading / font-size in 1.4–1.6
  {
    const body = components.find((c) => c.role === 'body');
    let value = 0;
    if (body && body.lines?.length && body.lineHeight) value = body.lineHeight / body.fontSize;
    const pass = value >= 1.4 && value <= 1.6;
    items.push({
      id: 'leading',
      label: '行距',
      value: round(value, 3),
      target: [1.4, 1.6],
      pass,
      score: round(value ? intervalScore(value, 1.4, 1.6, 0.4) : 0, 4),
      explain: value ? `正文行距 ${value.toFixed(2)} × 字号` : '没有正文',
    });
  }

  // 11. 尺寸对比 — max size / body size >= 3.0
  {
    const body = components.find((c) => c.role === 'body');
    const max = typeComps.reduce((m, c) => Math.max(m, c.fontSize || 0), 0);
    const value = body?.fontSize ? max / body.fontSize : 0;
    const pass = value >= 3;
    items.push({
      id: 'size-contrast',
      label: '尺寸对比',
      value: round(value, 3),
      target: [3, Infinity],
      pass,
      score: round(clamp01(value / 3), 4),
      explain: `最大字号 ${max} / 正文字号 ${body?.fontSize ?? '-'} = ${value.toFixed(2)}`,
    });
  }

  // 12. 明度对比 — WCAG >= 4.5 (hard gate)
  {
    const body = components.find((c) => c.role === 'body') || components[0];
    const fg = body?.color || palette.ink;
    let ratio = 0;
    try {
      ratio = wcagContrast(fg, palette.paper);
    } catch {
      ratio = 0;
    }
    const pass = ratio >= 4.5;
    items.push({
      id: 'contrast',
      label: '明度对比',
      value: round(ratio, 3),
      target: [4.5, Infinity],
      pass,
      score: pass ? 1 : 0,
      explain: `正文 ${fg} / 纸色 ${palette.paper}，WCAG ${ratio.toFixed(2)}:1`,
    });
  }

  // 13. 留白 — 45–65% free, concentrated in at most three regions
  const ws = whitespaceStats(layout, gridW);
  {
    const freeScore = intervalScore(ws.free, 0.45, 0.65, 0.35);
    const regionScore = ws.regions <= 3 ? 1 : clamp01(1 - (ws.regions - 3) * 0.25);
    const pass = ws.free >= 0.45 && ws.free <= 0.65 && ws.regions <= 3;
    items.push({
      id: 'whitespace',
      label: '留白',
      value: { free: round(ws.free, 4), regions: ws.regions },
      target: { free: [0.45, 0.65], regions: [0, 3] },
      pass,
      score: round(freeScore * 0.5 + regionScore * 0.5, 4),
      explain: `留白 ${(ws.free * 100).toFixed(1)}%，大连通区 ${ws.regions} 块`,
    });
  }

  // Hard gates (not part of the weighted sum)
  const gateFailures = [];
  if (layout.boundary) {
    for (const c of textComps) {
      if (c.id === 'art') continue;
      const free = layout.boundary.freeRatio(c);
      if (free < 0.97) gateFailures.push({ gate: 'subject', id: c.id, free: round(free, 4) });
    }
  }
  for (let i = 0; i < textComps.length; i++) {
    for (let j = i + 1; j < textComps.length; j++) {
      const a = textComps[i];
      const b = textComps[j];
      if (intersectArea(a, b) > 1) gateFailures.push({ gate: 'overlap', a: a.id, b: b.id });
    }
  }
  for (const c of textComps) {
    if (c.bleed) continue;
    if (c.x < -0.5 || c.y < -0.5 || c.x + c.w > W + 0.5 || c.y + c.h > H + 0.5)
      gateFailures.push({ gate: 'canvas', id: c.id });
  }
  const contrastItem = items.find((i) => i.id === 'contrast');
  if (!contrastItem.pass) gateFailures.push({ gate: 'wcag', value: contrastItem.value });

  const total = weightedTotal(items, weights);
  const warnings = items.filter((i) => !i.pass && i.id !== 'contrast').map((i) => `${i.id}: ${i.explain}`);
  return { items, total: round(total, 4), gates: { passed: gateFailures.length === 0, failures: gateFailures }, warnings, weights, whitespace: ws };
}

/** Serialisable record for out/<id>.score.json */
export function scoreToJSON(score, extras = {}) {
  return {
    ...extras,
    weights: score.weights,
    total: score.total,
    gates: score.gates,
    warnings: score.warnings,
    items: score.items.map((it) => ({
      id: it.id,
      label: it.label,
      value: it.value,
      target: it.target,
      pass: it.pass,
      score: it.score,
      explain: it.explain,
    })),
  };
}

function round(v, d = 4) {
  const f = Math.pow(10, d);
  return Math.round(v * f) / f;
}

function fmt(v) {
  return Number.isFinite(v) ? v.toFixed(1) : String(v);
}

export { whitespaceStats, gapBetween, intersectArea, visualWeight };
