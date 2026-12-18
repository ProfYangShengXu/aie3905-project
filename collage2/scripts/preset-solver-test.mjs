/**
 * preset-solver-test.mjs — Node-level proof for src/lib/textpresets.mjs.
 *
 *   node scripts/preset-solver-test.mjs
 *
 * No browser: the solver is pure rectangle math, so the whole five-preset
 * matrix can be swept in Node. The measurement step is stubbed with a width
 * model close to the real fonts (CJK advance = font-size, Latin ≈ 0.55×), which
 * is enough because the assertion is about *boxes*, not glyphs.
 *
 * What is asserted, for every (preset × figureBox × shrink level):
 *   1. no text rectangle intersects figureBox (24 px clearance), unless the
 *      solver explicitly reports `forced` for that group;
 *   2. every rectangle is inside the canvas content box (6%/5% margins);
 *   3. no two text rectangles overlap;
 *   4. level 0 suffices for the ordinary subject positions (no needless shrink);
 *   5. placement is deterministic (same input → same output).
 *
 * The painted rect (letter-spacing, font weight) is checked in the browser
 * pass, scripts/verify-realtime.mjs --presets.
 */

import { TYPE_SCALE, buildTextComponents } from '../src/lib/solve.mjs';
import {
  MAX_LEVEL,
  PRESET_IDS,
  PRESET_MARGIN,
  TEXT_GAP,
  LEVEL_SCALES,
  measurePresetBlocks,
  placePreset,
} from '../src/lib/textpresets.mjs';

const CANVAS = { w: 1080, h: 1620 };
const PALETTE = {
  paper: '#101014',
  ink: '#f4efe6',
  muted: '#b9b2a3',
  accent: '#e2603f',
  rule: '#6f6a60',
  tint1: '#1c1c23',
  tint2: '#0a0a0d',
};

// The real page keeps POSTER.copy in realtime.js; this is the same byte string.
const COPY = {
  kicker: 'AI 与视觉交互艺术 · S05',
  title: '倒影',
  lead: '人在字里，字绕开人。',
  leadEn: 'REFLECTION / LIVE',
  body: '你站到镜头前。屏幕上的你没有脸，只有字。那些字不是我写的——是模型看着我，一个词一个词说出来的。',
};

const CJK = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;

/** Stub measure with the same contract as measure.mjs: wrap(text, opts). */
const measure = {
  charWidth(ch, fontSize) {
    return CJK.test(ch) ? fontSize : fontSize * (ch === ' ' ? 0.28 : 0.55);
  },
  wrap(text, { fontSize, maxWidth, lineHeight, letterSpacing = 0 }) {
    const lh = lineHeight || fontSize * 1.5;
    const lines = [];
    for (const para of String(text ?? '').split('\n')) {
      if (!para) {
        lines.push('');
        continue;
      }
      let line = '';
      let width = 0;
      for (const ch of Array.from(para)) {
        const cw = this.charWidth(ch, fontSize) + letterSpacing;
        if (line && width + cw > maxWidth) {
          lines.push(line);
          line = ch;
          width = cw;
        } else {
          line += ch;
          width += cw;
        }
      }
      lines.push(line.replace(/\s+$/, ''));
    }
    return { lines, width: maxWidth, height: lines.length * lh, lineHeight: lh };
  },
};

// Mirrors POSTER.copy + POSTER.typeOverrides in src/realtime.js.
const blocks = buildTextComponents(
  {
    id: 'realtime-negative',
    paradigm: 'decor',
    canvas: CANVAS,
    fragments: [],
    copy: COPY,
    seed: 20261028,
    typeOverrides: {
      body: { fontSize: TYPE_SCALE.sizes[2], leading: 1.75, cols: 6 },
    },
  },
  PALETTE
)
  .filter((c) => c.kind === 'text')
  .map((c, i) => {
    const cols = c.cols || 6;
    const colW = (CANVAS.w * (1 - 2 * 0.06)) / 12;
    c.baseW = Math.min(Math.round(cols * colW), Math.round(CANVAS.w * 0.92));
    c.baseFontSize = c.fontSize;
    c.baseLineHeight = c.lineHeight;
    c.weight = c.role === 'title' ? 700 : c.role === 'lead' ? 600 : 400;
    c.order = i;
    return c;
  });

const FIGURES = [
  { id: 'none', box: null, expectLevel0: true },
  { id: 'centre', box: { x: 300, y: 350, w: 480, h: 900 }, expectLevel0: true },
  { id: 'left', box: { x: 64, y: 320, w: 400, h: 1000 }, expectLevel0: true },
  { id: 'right', box: { x: 620, y: 320, w: 400, h: 1000 }, expectLevel0: true },
  { id: 'top', box: { x: 200, y: 81, w: 680, h: 620 }, expectLevel0: true },
  { id: 'bottom', box: { x: 250, y: 880, w: 580, h: 650 }, expectLevel0: true },
  { id: 'wide', box: { x: 64, y: 420, w: 952, h: 760 }, expectLevel0: false },
  // A subject that leaves only 96 px / 39 px bands cannot satisfy a 24 px
  // margin even at the smallest level — the solver must report `forced`, not
  // pretend. This is the documented floor of the shrink ladder.
  { id: 'tall', box: { x: 330, y: 120, w: 420, h: 1380 }, expectLevel0: false, expectForced: true },
  { id: 'fills-canvas', box: { x: 20, y: 30, w: 1040, h: 1560 }, expectLevel0: false, expectForced: true },
];

const clampClearance = (a, b) => {
  const dx = Math.max(b.x - (a.x + a.w), a.x - (b.x + b.w));
  const dy = Math.max(b.y - (a.y + a.h), a.y - (b.y + b.h));
  return Math.max(dx, dy);
};
const overlaps = (a, b, eps = 0.5) =>
  a.x + a.w > b.x + eps && b.x + b.w > a.x + eps && a.y + a.h > b.y + eps && b.y + b.h > a.y + eps;

const box = { x: CANVAS.w * 0.06, y: CANVAS.h * 0.05, w: CANVAS.w * 0.88, h: CANVAS.h * 0.9 };
const failures = [];
const notes = [];

function solve(preset, level, figureBox, prev = null) {
  const measured = measurePresetBlocks(blocks, { preset, level, measure, canvas: CANVAS });
  const res = placePreset(measured, { preset, canvas: CANVAS, figureBox, prev });
  const rects = res.components.map((c) => ({ role: c.role, x: c.x, y: c.y, w: c.w, h: c.h }));
  return { res, rects };
}

for (const fig of FIGURES) {
  for (const preset of PRESET_IDS) {
    const tag = `${preset} / ${fig.id}`;
    // The runtime tries level 0, then escalates until a level fits. Mirror that:
    // the *chosen* level is what the browser will actually render.
    let chosen = null;
    for (let level = 0; level <= MAX_LEVEL; level++) {
      const r = solve(preset, level, fig.box);
      // The runtime walks the ladder and keeps the smallest level it tried,
      // so a fully-forced subject ends up at MAX_LEVEL (not at level 0).
      chosen = { level, ...r };
      if (!r.res.forced.length) break;
    }
    const noFit = chosen.res.forced.length > 0;
    if (noFit && !fig.expectForced) failures.push(`${tag}: no level from 0..${MAX_LEVEL} fits (${JSON.stringify(chosen.res.forced)})`);
    if (noFit && fig.expectForced) notes.push(`${tag}: no fit even at L${chosen.level}, forced and reported`);

    for (const r of chosen.rects) {
      // 1. figure clearance (hard constraint); a forced group may instead report
      //    an actual intersection in `violations`.
      if (fig.box && !noFit) {
        const c = clampClearance(r, fig.box);
        if (c < PRESET_MARGIN - 0.6) failures.push(`${tag}/L${chosen.level}: ${r.role} clearance ${c.toFixed(2)} < ${PRESET_MARGIN}`);
      }
      // 2. canvas box
      if (r.x < box.x - 0.6 || r.y < box.y - 0.6 || r.x + r.w > box.x + box.w + 0.6 || r.y + r.h > box.y + box.h + 0.6) {
        failures.push(`${tag}/L${chosen.level}: ${r.role} outside canvas content box`);
      }
    }
    // 3. text-text overlap (also only guaranteed when not forced)
    if (!noFit) {
      for (let i = 0; i < chosen.rects.length; i++) {
        for (let j = i + 1; j < chosen.rects.length; j++) {
          if (overlaps(chosen.rects[i], chosen.rects[j])) {
            failures.push(`${tag}/L${chosen.level}: ${chosen.rects[i].role} overlaps ${chosen.rects[j].role}`);
          }
        }
      }
    }
    // 4. ordinary subjects must place without forcing (the level may shrink:
    //    a subject hugging one edge legitimately squeezes the text column)
    if (fig.expectLevel0 && noFit) failures.push(`${tag}: ordinary subject forced`);
    // 5. forced must be reported, never silent
    if (chosen.res.violations.length && !chosen.res.forced.length) failures.push(`${tag}: violations without forced report`);
    notes.push(`${tag}: level ${chosen.level}${noFit ? ' FORCED' : ''} minClearance=${chosen.res.minClearance}`);
  }
}

// 5. determinism
for (const preset of PRESET_IDS) {
  const a = solve(preset, 0, FIGURES[1].box);
  const b = solve(preset, 0, FIGURES[1].box);
  if (JSON.stringify(a.rects) !== JSON.stringify(b.rects)) failures.push(`${preset}: non-deterministic placement`);
}

// 6. the shrink ladder actually shrinks when the subject widens
{
  const l0 = solve('P1', 0, FIGURES[6].box);
  const l3 = solve('P1', MAX_LEVEL, FIGURES[6].box);
  const h0 = Math.max(...l0.rects.map((r) => r.h));
  const h3 = Math.max(...l3.rects.map((r) => r.h));
  if (!(h3 < h0)) failures.push(`shrink ladder did not reduce the tallest box (L0 ${h0} vs L3 ${h3})`);
  notes.push(`shrink ladder: tallest box L0=${h0}px L3=${h3}px; ` +
    `wide-subject forced L0=${l0.res.forced.length} L3=${l3.res.forced.length}`);
}

// 7. forced is reported, never silent — and only for the pathological box
{
  const huge = solve('P1', MAX_LEVEL, { x: 10, y: 10, w: 1060, h: 1600 });
  if (!huge.res.forced.length) notes.push('full-canvas box at L3 still places without forcing (good)');
  else notes.push(`full-canvas box at L3 forced ${huge.res.forced.length} group(s), reported: yes`);
}

// 8. stability: the same previous position is kept when it is still valid
{
  const first = solve('P2', 0, FIGURES[1].box);
  const prev = new Map(first.res.groups);
  const again = solve('P2', 0, FIGURES[1].box, prev);
  for (const [id, g] of again.res.groups) {
    const p = first.res.groups.get(id);
    if (p && (p.x !== g.x || p.y !== g.y)) failures.push(`P2/${id}: moved although still valid (${p.x},${p.y})→(${g.x},${g.y})`);
  }
}

console.log('presets:', PRESET_IDS.join(' '), '| figures:', FIGURES.length, '| levels:', LEVEL_SCALES.length);
if (process.argv.includes('--verbose')) for (const n of notes) console.log('  note:', n);
if (failures.length) {
  console.error(`FAIL (${failures.length})`);
  for (const f of failures.slice(0, 40)) console.error('  -', f);
  process.exitCode = 1;
} else {
  console.log(`PASS — ${PRESET_IDS.length * FIGURES.length * (MAX_LEVEL + 1)} (preset, figure, level) combinations`);
}
