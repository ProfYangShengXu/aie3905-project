/**
 * mode-solver-test.mjs — Node-level proof for src/lib/textmodes.mjs.
 *
 *   node scripts/mode-solver-test.mjs [--verbose]
 *
 * No browser: the classifier and the placement solver are pure rectangle
 * math. The measurement step is the same stub model as
 * scripts/preset-solver-test.mjs (CJK advance = font-size, Latin ~0.55x),
 * which is enough because every assertion is about *boxes*.
 *
 * What is asserted:
 *   1. each of the five modes classifies its representative boxes;
 *   2. the enter/exit bands are real hysteresis (a box on the boundary does
 *      not flip a mode that is already active);
 *   3. a candidate needs MODE_CONFIRM_FRAMES consecutive wins, and an
 *      alternating candidate never gets there;
 *   4. preset <-> mode is a bijection (keyboard 1-5 can lock a mode);
 *   5. for three boxes per mode, placePreset either produces a legal layout
 *      (every text rect >= 24 px from figureBox and no text overlap) or
 *      reports `degraded` (forced/violations) instead of silently painting on
 *      the person. The mode->preset mapping is the one used by realtime.js.
 *
 * The painted DOM rects are checked separately in scripts/verify-modes.mjs
 * (browser, real fonts, getBoundingClientRect).
 */

import { TYPE_SCALE, buildTextComponents } from '../src/lib/solve.mjs';
import {
  MAX_LEVEL,
  PRESET_MARGIN,
  PRESETS,
  measurePresetBlocks,
  placePreset,
} from '../src/lib/textpresets.mjs';
import {
  MODE_CONFIRM_FRAMES,
  MODE_IDS,
  MODES,
  PRESET_TO_MODE,
  advanceCandidate,
  boxMetrics,
  classifyMode,
  modeForPreset,
  presetForMode,
} from '../src/lib/textmodes.mjs';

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
const COPY = {
  kicker: 'AI 与视觉交互艺术 · S05',
  title: '倒影',
  lead: '人在字里，字绕开人。',
  leadEn: 'REFLECTION / LIVE',
  body: '你站到镜头前。屏幕上的你没有脸，只有字。那些字不是我写的——是模型看着我，一个词一个词说出来的。',
};
const CJK = /[\u3400-\u9fff]/;
const measure = {
  wrap(text, { fontSize, maxWidth, lineHeight, letterSpacing = 0 }) {
    const lh = lineHeight || fontSize * 1.5;
    const lines = [];
    let line = '';
    let width = 0;
    for (const ch of Array.from(String(text ?? ''))) {
      const cw = (CJK.test(ch) ? fontSize : fontSize * (ch === ' ' ? 0.28 : 0.55)) + letterSpacing;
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
    return { lines, width: maxWidth, height: lines.length * lh, lineHeight: lh };
  },
};

// Mirrors POSTER.copy + POSTER.typeOverrides in src/realtime.js.
const blocks = buildTextComponents(
  {
    id: 'x',
    paradigm: 'decor',
    canvas: CANVAS,
    fragments: [],
    copy: COPY,
    seed: 1,
    typeOverrides: {
      body: { fontSize: TYPE_SCALE.sizes[2], leading: 1.75, cols: 6 },
    },
  },
  PALETTE,
)
  .filter((c) => c.kind === 'text')
  .map((c) => {
    const colW = (CANVAS.w * 0.88) / 12;
    c.baseW = Math.min(Math.round((c.cols || 6) * colW), Math.round(CANVAS.w * 0.92));
    c.baseFontSize = c.fontSize;
    c.baseLineHeight = c.lineHeight;
    c.weight = c.role === 'title' ? 700 : c.role === 'lead' ? 600 : 400;
    return c;
  });

const VERBOSE = process.argv.includes('--verbose');
const failures = [];
let checks = 0;
const ok = (cond, msg) => {
  checks += 1;
  if (!cond) failures.push(msg);
  return cond;
};
const clearance = (a, b) => {
  const dx = Math.max(b.x - (a.x + a.w), a.x - (b.x + b.w));
  const dy = Math.max(b.y - (a.y + a.h), a.y - (b.y + b.h));
  return Math.max(dx, dy);
};
const intersect = (a, b) => clearance(a, b) < 0;

/* ------------------------------------------------------------------ */
/* 1. classification                                                   */
/* ------------------------------------------------------------------ */

const MODE_BOXES = {
  center: [
    { x: 300, y: 350, w: 480, h: 900 },
    { x: 320, y: 380, w: 460, h: 880 },
    { x: 280, y: 330, w: 520, h: 920 },
  ],
  left: [
    { x: 64, y: 320, w: 400, h: 1000 },
    { x: 40, y: 360, w: 380, h: 980 },
    { x: 90, y: 300, w: 420, h: 1020 },
  ],
  right: [
    { x: 620, y: 320, w: 400, h: 1000 },
    { x: 660, y: 360, w: 380, h: 980 },
    { x: 600, y: 300, w: 420, h: 1020 },
  ],
  close: [
    { x: 130, y: 160, w: 820, h: 1300 },
    { x: 100, y: 100, w: 880, h: 1400 },
    { x: 160, y: 200, w: 760, h: 1220 },
  ],
  farLow: [
    { x: 380, y: 1000, w: 300, h: 500 },
    { x: 420, y: 1040, w: 280, h: 460 },
    { x: 350, y: 960, w: 320, h: 540 },
  ],
};

for (const id of MODE_IDS) {
  for (const box of MODE_BOXES[id]) {
    const got = classifyMode(box, { canvas: CANVAS, current: null });
    ok(got === id, `classify ${id} ${JSON.stringify(box)} -> ${got}`);
  }
}
ok(classifyMode(null, { canvas: CANVAS, current: 'left' }) === 'left', 'null box keeps current mode');
ok(classifyMode({ x: NaN, y: 0, w: 100, h: 100 }, { canvas: CANVAS, current: 'center' }) === 'center', 'NaN box is not a figure');

// Out-of-canvas bbox: visible intersection is used, not the raw area.
const edge = boxMetrics({ x: -260, y: 100, w: 600, h: 1400 }, CANVAS);
ok(edge && edge.cx >= 0 && edge.cx <= 1, 'cx clamped to [0,1]');
ok(edge && edge.area > 0 && edge.area < 0.5, `edge area uses visible intersection (${edge && edge.area})`);

// Hysteresis: a box just inside the right-enter line is centre when centre is
// active, but stays right when right is already active.
const near = { x: 0.54 * CANVAS.w - 200, y: 350, w: 400, h: 1000 };
ok(classifyMode(near, { canvas: CANVAS, current: 'center' }) === 'center', 'near-right does not enter from centre');
ok(classifyMode(near, { canvas: CANVAS, current: 'right' }) === 'right', 'near-right stays right');
const past = { x: 0.56 * CANVAS.w - 200, y: 350, w: 400, h: 1000 };
ok(classifyMode(past, { canvas: CANVAS, current: 'center' }) === 'right', 'past the enter line switches right');
const back = { x: 0.52 * CANVAS.w - 200, y: 350, w: 400, h: 1000 };
ok(classifyMode(back, { canvas: CANVAS, current: 'right' }) === 'center', 'past the exit line returns to centre');

// Close / farLow enter-exit bands.
const closeEdge = { x: 200, y: 300, w: 760, h: 900 }; // area ~0.39
ok(classifyMode({ x: 130, y: 160, w: 820, h: 1300 }, { canvas: CANVAS, current: 'close' }) === 'close', 'close stays close');
ok(classifyMode(closeEdge, { canvas: CANVAS, current: 'close' }) === 'close', 'close exit band keeps close');
ok(classifyMode(closeEdge, { canvas: CANVAS, current: 'center' }) === 'center', 'close enter band needs 0.42');
const farEdge = { x: 380, y: 900, w: 330, h: 540 }; // area ~0.11
ok(classifyMode(farEdge, { canvas: CANVAS, current: 'farLow' }) === 'farLow', 'farLow exit band keeps farLow');
ok(classifyMode(farEdge, { canvas: CANVAS, current: 'center' }) === 'center', 'farLow enter needs <=0.10');
ok(classifyMode({ x: 380, y: 1000, w: 300, h: 500 }, { canvas: CANVAS, current: 'center' }) === 'farLow', 'farLow enters');

/* ------------------------------------------------------------------ */
/* 2. candidate counter                                                */
/* ------------------------------------------------------------------ */

let c = null;
for (let i = 1; i < MODE_CONFIRM_FRAMES; i++) {
  c = advanceCandidate(c, 'right');
  ok(!c.ready, `candidate not ready at frame ${i}`);
}
c = advanceCandidate(c, 'right');
ok(c.ready, `candidate ready at frame ${MODE_CONFIRM_FRAMES}`);
let flip = null;
for (let i = 0; i < 20; i++) flip = advanceCandidate(flip, i % 2 ? 'left' : 'right');
ok(!flip.ready, 'alternating candidate never becomes ready');

/* ------------------------------------------------------------------ */
/* 3. mapping                                                          */
/* ------------------------------------------------------------------ */

const presets = Object.values(MODES).map((m) => m.preset);
ok(new Set(presets).size === MODE_IDS.length, 'each mode owns a distinct preset');
for (const id of MODE_IDS) {
  const p = presetForMode(id);
  ok(PRESETS[p], `mode ${id} maps to a known preset`);
  ok(modeForPreset(p) === id, `preset ${p} maps back to mode ${id}`);
  ok(PRESET_TO_MODE[p] === id, `PRESET_TO_MODE[${p}]`);
}

// placePreset must not silently treat a malformed figureBox as "no person".
let threw = false;
try {
  placePreset(measurePresetBlocks(blocks, { preset: 'P1', level: 0, measure, canvas: CANVAS }), {
    preset: 'P1',
    canvas: CANVAS,
    figureBox: { x: NaN, y: 0, w: 100, h: 100 },
  });
} catch {
  threw = true;
}
ok(threw, 'placePreset rejects a NaN figureBox');

/* ------------------------------------------------------------------ */
/* 4. placement per mode (three boxes, like three sampled frames)      */
/* ------------------------------------------------------------------ */

function solveForPreset(preset, box) {
  let chosen = null;
  let level = MAX_LEVEL;
  for (let l = 0; l <= MAX_LEVEL; l++) {
    const res = placePreset(measurePresetBlocks(blocks, { preset, level: l, measure, canvas: CANVAS }), {
      preset,
      canvas: CANVAS,
      figureBox: box,
    });
    chosen = res;
    if (!res.forced.length) {
      level = l;
      break;
    }
    level = l;
  }
  return { layout: chosen, level };
}

const modeReport = [];
for (const id of MODE_IDS) {
  const preset = presetForMode(id);
  for (const box of MODE_BOXES[id]) {
    const { layout, level } = solveForPreset(preset, box);
    const comps = layout.components.filter((c) => c.rect);
    const bad = [];
    for (const c of comps) {
      const cl = clearance(c.rect, box);
      if (cl < PRESET_MARGIN - 0.01) bad.push({ role: c.role, clearance: +cl.toFixed(2) });
    }
    // text-text overlap
    for (let i = 0; i < comps.length; i++) {
      for (let j = i + 1; j < comps.length; j++) {
        if (intersect(comps[i].rect, comps[j].rect)) bad.push({ roles: [comps[i].role, comps[j].role], kind: 'text-overlap' });
      }
    }
    const degraded = layout.violations.length > 0 || layout.forced.some((f) => f.why !== 'figure-margin' || f.clearance == null || f.clearance < PRESET_MARGIN - 0.01);
    const row = {
      mode: id,
      preset,
      box,
      level,
      forced: layout.forced.length,
      violations: layout.violations.length,
      minClearance: layout.minClearance,
      degraded,
      bad,
      texts: comps.map((c) => ({
        role: c.role,
        x: +c.rect.x.toFixed(2),
        y: +c.rect.y.toFixed(2),
        w: +c.rect.w.toFixed(2),
        h: +c.rect.h.toFixed(2),
      })),
    };
    modeReport.push(row);
    if (VERBOSE) {
      console.log(
        `[${id}/${preset}] L${level} fig=${JSON.stringify(box)} min=${row.minClearance} ` +
          `forced=${row.forced} viol=${row.violations} degraded=${degraded}\n` +
          row.texts.map((t) => `   ${t.role} ${t.x},${t.y} ${t.w}x${t.h}`).join('\n'),
      );
    }
    if (degraded) {
      // A close-up (or an extreme box) may have no legal slot; that is allowed
      // only if it is reported and something was actually attempted.
      ok(layout.forced.length > 0 || layout.violations.length > 0, `${id} degraded must report forced/violations`);
      ok(bad.length > 0, `${id} degraded box should show the overlap it reports`);
    } else {
      ok(bad.length === 0, `${id} legal layout must clear figureBox by ${PRESET_MARGIN}px and not overlap text: ${JSON.stringify(bad)}`);
    }
  }
}

if (VERBOSE) {
  console.log(JSON.stringify(modeReport, null, 2));
}

/* ------------------------------------------------------------------ */
/* summary                                                             */
/* ------------------------------------------------------------------ */

if (failures.length) {
  console.error(`FAIL (${failures.length}/${checks})`);
  for (const f of failures) console.error(' - ' + f);
  process.exit(1);
}
console.log(`PASS ${checks} checks; ${MODE_IDS.length} modes × 3 boxes; confirm=${MODE_CONFIRM_FRAMES} solves`);
for (const r of modeReport) {
  console.log(
    `  ${r.mode.padEnd(7)} ${r.preset} L${r.level} forced=${r.forced} viol=${r.violations} ` +
      `minClearance=${r.minClearance} degraded=${r.degraded} legal=${r.bad.length === 0}`,
  );
}
