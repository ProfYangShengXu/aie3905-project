/**
 * palette.mjs — original artwork -> CSS custom properties.
 *
 * Build-time only (uses sharp). The browser never samples the canvas; it
 * consumes the generated `src/generated/palette-<id>.json`. Colour maths goes
 * through culori (OKLCH for derivation, WCAG for the contrast gate).
 */

import { converter, formatHex, clampChroma, wcagContrast, hsl } from 'culori';
import { makeRng } from './rng.mjs';

const toOklch = converter('oklch');
const toRgb = converter('rgb');

function hex(color) {
  return formatHex(color);
}

function oklchOf(color) {
  const o = toOklch(color);
  return { l: o.l, c: o.c, h: Number.isFinite(o.h) ? o.h : 0 };
}

function fromOklch(l, c, h) {
  return hex(clampChroma({ mode: 'oklch', l, c, h }, 'rgb'));
}

/** Darken/lighten a colour in OKLCH until it meets a WCAG ratio. */
export function ensureContrast(fg, bg, min = 4.5) {
  let { l, c, h } = oklchOf(fg);
  let out = fg;
  for (let i = 0; i < 60 && wcagContrast(out, bg) < min; i++) {
    l = Math.max(0.02, l - 0.015);
    out = fromOklch(l, c, h);
  }
  if (wcagContrast(out, bg) < min) out = '#111111';
  return out;
}

/**
 * Extract a small, deterministic palette from an image.
 * @param {string|Buffer} input path or buffer
 * @param {{seed?:number|string, name?:string}} opts
 */
export async function extractPalette(input, opts = {}) {
  const sharp = (await import('sharp')).default;
  const rng = makeRng(opts.seed ?? 'palette');
  const { data, info } = await sharp(input)
    .rotate()
    .resize(96, 96, { fit: 'inside' })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width: w, height: h, channels } = info;
  const px = (x, y) => {
    const i = (y * w + x) * channels;
    return { r: data[i], g: data[i + 1], b: data[i + 2], a: data[i + 3] };
  };

  // border colour: if the border is mostly opaque, it is the paper tone
  const border = [];
  const bpad = Math.max(1, Math.round(Math.min(w, h) * 0.04));
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (x < bpad || x >= w - bpad || y < bpad || y >= h - bpad) border.push(px(x, y));
    }
  }
  const opaqueBorder = border.filter((p) => p.a > 200);
  const transparentBorder = border.length - opaqueBorder.length;

  // cluster all opaque pixels in HSL buckets
  const buckets = new Map();
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = px(x, y);
      if (p.a < 160) continue;
      const c = { mode: 'rgb', r: p.r / 255, g: p.g / 255, b: p.b / 255 };
      const hh = hsl(c);
      const key = `${Math.round((hh.h || 0) / 30)}|${Math.round((hh.s || 0) * 4)}|${Math.round(hh.l * 8)}`;
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = { n: 0, r: 0, g: 0, b: 0, s: 0, l: 0, h: 0, hs: 0 };
        buckets.set(key, bucket);
      }
      bucket.n++;
      bucket.r += p.r;
      bucket.g += p.g;
      bucket.b += p.b;
      bucket.h += hh.h || 0;
      bucket.s += hh.s || 0;
      bucket.l += hh.l;
    }
  }
  const clusters = [...buckets.values()]
    .map((b) => ({
      n: b.n,
      hex: hex({ mode: 'rgb', r: b.r / b.n / 255, g: b.g / b.n / 255, b: b.b / b.n / 255 }),
      h: b.h / b.n,
      s: b.s / b.n,
      l: b.l / b.n,
    }))
    .sort((a, b) => b.n - a.n);

  const total = clusters.reduce((s, c) => s + c.n, 0) || 1;
  const dominant = clusters[0];

  // paper: opaque border colour if it is light, otherwise a warm neutral
  let paper;
  if (opaqueBorder.length > border.length * 0.6) {
    const avg = opaqueBorder.reduce((a, p) => ({ r: a.r + p.r, g: a.g + p.g, b: a.b + p.b }), { r: 0, g: 0, b: 0 });
    const base = { mode: 'rgb', r: avg.r / opaqueBorder.length / 255, g: avg.g / opaqueBorder.length / 255, b: avg.b / opaqueBorder.length / 255 };
    const o = oklchOf(base);
    paper = o.l > 0.55 ? fromOklch(Math.min(0.97, Math.max(0.9, o.l)), Math.min(0.03, o.c), o.h) : fromOklch(0.95, 0.012, o.h);
  } else {
    const hue = dominant ? (oklchOf(dominant.hex).h + 180) % 360 : 60;
    paper = fromOklch(0.965, 0.012, hue);
  }
  const paperL = oklchOf(paper).l;
  if (paperL < 0.85) paper = fromOklch(0.93, 0.01, oklchOf(paper).h);

  // ink: darkest sizeable cluster
  const darkCandidates = clusters.filter((c) => c.n / total >= 0.015 && c.l < 0.62).sort((a, b) => a.l - b.l);
  let ink = darkCandidates[0]?.hex || '#1b1a17';
  const io = oklchOf(ink);
  ink = fromOklch(Math.min(0.38, io.l), Math.min(0.12, io.c), io.h);
  ink = ensureContrast(ink, paper, 7);

  // accent: most chromatic sizeable cluster
  const inkOklch = oklchOf(ink);
  const chroma = clusters
    .filter((c) => c.n / total >= 0.01)
    // The dominant 'chromatic' cluster is usually the ink itself (57-79% of the
    // art), which made accent ≈ ink (RGB distance 8-10/255, measured). Require
    // either a real lightness separation or actual chroma the ink does not have.
    .filter((c) => {
      const o = oklchOf(c.hex);
      return Math.abs(o.l - inkOklch.l) > 0.12 || o.c > Math.max(0.12, inkOklch.c + 0.06);
    })
    .map((c) => ({ ...c, score: c.s * Math.pow(c.n / total, 0.35) }))
    .sort((a, b) => b.score - a.score);
  let accent = chroma[0] && chroma[0].s > 0.18 ? chroma[0].hex : null;
  if (!accent) {
    const ih = oklchOf(ink).h;
    accent = fromOklch(0.6, 0.15, (ih + 35) % 360);
  }
  accent = ensureContrast(accent, paper, 3);

  // tints: rotate the accent hue a touch with the seeded RNG
  const ao = oklchOf(accent);
  const jitter = (rng.next() - 0.5) * 4;
  const tint1 = fromOklch(0.92, 0.035, (ao.h + 22 + jitter + 360) % 360);
  const tint2 = fromOklch(0.88, 0.05, (ao.h - 26 + jitter + 360) % 360);
  const muted = fromOklch(0.5, Math.min(0.04, ao.c * 0.25), oklchOf(ink).h);
  const rule = fromOklch(0.78, 0.02, oklchOf(ink).h);
  const paper2 = fromOklch(Math.max(0.86, paperL - 0.06), 0.015, oklchOf(paper).h);

  return {
    name: opts.name || 'auto',
    paper,
    paper2,
    ink: ensureContrast(ink, paper, 7),
    muted: ensureContrast(muted, paper, 4.5),
    accent,
    tint1,
    tint2,
    rule,
    contrast: {
      body: round(wcagContrast(ink, paper), 2),
      muted: round(wcagContrast(muted, paper), 2),
      accent: round(wcagContrast(accent, paper), 2),
    },
    swatches: clusters.slice(0, 6).map((c) => ({ hex: c.hex, share: round(c.n / total, 3) })),
    source: opts.source || null,
  };
}

export function cssVars(p) {
  return {
    '--paper': p.paper,
    '--paper-2': p.paper2,
    '--ink': p.ink,
    '--muted': p.muted,
    '--accent': p.accent,
    '--tint-1': p.tint1,
    '--tint-2': p.tint2,
    '--rule': p.rule,
  };
}

export function cssVarsText(p) {
  return Object.entries(cssVars(p))
    .map(([k, v]) => `${k}: ${v};`)
    .join('\n  ');
}

export { wcagContrast, hex, oklchOf, fromOklch };

function round(v, d = 2) {
  const f = Math.pow(10, d);
  return Math.round(v * f) / f;
}

export default { extractPalette, cssVars, cssVarsText, ensureContrast };
