/**
 * realtime.js — camera -> in-browser segmentation -> a person made of DOM
 * components, moving with the person.
 *
 * What this file is NOT: a canvas renderer. The previous version drew the
 * composition with `ctx.fillText`, which is exactly the mistake ARCHITECTURE.md
 * §一 warns about — re-implementing layout in our own code. Every visible thing
 * here (the camera frame aside, which is a plain <video>) is a real DOM node:
 *
 *   .cf-bar    horizontal colour blocks tracing each occupied run of the mask
 *   .cf-glyph  individual <span> characters placed inside the subject bbox
 *   .cf-chip   solid colour-block components, also inside the subject bbox
 *   .rt-text    the poster copy, one <div> per text block
 *
 * The split described in ARCHITECTURE.md §零 is preserved:
 *
 *   segmentation  every frame  (MediaPipe Selfie Segmentation, local wasm)
 *   layout solve  6 Hz         (Boundary -> figure targets + text targets)
 *   render        30 fps+      (EMA interpolation, writes only transform/opacity)
 *
 * The 6 Hz solve only produces *targets*. The render loop walks toward them,
 * and the only per-frame style writes are `transform` and `opacity` — no
 * `left/top/width/height/margin`. That is what makes LayoutCount 0 during
 * steady state: the components already have their layout box, and the
 * compositor-friendly transform moves that box.
 *
 * Honest scope of that claim (measured, not assumed): writing style.transform
 * from JS is not a CSS/WAAPI "compositor animation" — each write still costs one
 * recalculate-style on the main thread, linearly in the number of components.
 * It does not cost layout or paint, which is what the acceptance criterion
 * (LayoutCount ≈ 0 over 10 s) measures. RecalcStyleCount is reported too, and
 * frame p50/p95 says whether the main-thread cost actually fits.
 *
 * `window.__realtime` is the test/diagnostic surface:
 *   state fields are plain JSON; resetMetrics() / freeze(bool) / snapshot() /
 *   coverage() are the hooks scripts/realtime-test.mjs uses.
 */

import { FilesetResolver, ImageSegmenter } from '@mediapipe/tasks-vision';
import { Boundary, coverCrop } from './lib/boundary.mjs';
import { createMeasure } from './lib/measure.mjs';
import { TYPE_SCALE, buildTextComponents, gridSpec } from './lib/solve.mjs';
import {
  MAX_LEVEL,
  PRESETS,
  PRESET_IDS,
  PRESET_MARGIN,
  measurePresetBlocks,
  normalizePreset,
  placePreset,
} from './lib/textpresets.mjs';
import {
  MODE_CONFIRM_FRAMES,
  MODES,
  advanceCandidate,
  classifyMode,
  modeForPreset,
  presetForMode,
} from './lib/textmodes.mjs';
import { createFigure, solveFigure } from './lib/figure.mjs';
import { createEdgeQA } from './lib/edgeqa.mjs';

const W = 1080;
const H = 1620;
const CANVAS = { w: W, h: H };
const SEG = 256; // model input is 256x256
const COLOR_W = 96; // colour sampling grid (same aspect as the canvas)
const COLOR_H = 144;
const MAX_STEP = W * 0.035; // per-frame translation cap (canvas px)
const MAX_TARGET_STEP = W * 0.05; // per-solve target cap (canvas px)
const EMA_ALPHA_30FPS = 0.3; // the old renderer's EMA, kept for continuity
const BASE_FRAME_MS = 1000 / 30;

const PALETTE = {
  paper: '#F3EEE3',
  ink: '#111111',
  muted: '#6b655c',
  accent: '#D9541E',
  rule: '#8c857a',
  tint1: '#ebe4d6',
  tint2: '#ddd5c4',
};

const POSTER = {
  id: 'realtime-negative',
  paradigm: 'decor',
  canvas: CANVAS,
  fragments: [],
  seed: 20261028,
  copy: {
    kicker: 'AI 与视觉交互艺术 · S05',
    title: '倒影',
    lead: '人在字里，字绕开人。',
    leadEn: 'REFLECTION / LIVE',
    body: '你站到镜头前。屏幕上的你没有脸，只有字。那些字不是我写的——是模型看着我，一个词一个词说出来的。',
  },
  // Realtime-only typography. The body is three short sentences instead of the
  // old ~150-character block, so it takes one scale step up (32 px) with a
  // 1.75 CJK leading and a narrower 6-column measure. The lead stays at 32 px:
  // the next step (42.7 px) paints 435 px and overflows the 432 px P2/P3 rail,
  // so body/lead hierarchy comes from serif-600 vs sans-400 instead of size.
  typeOverrides: {
    body: { fontSize: TYPE_SCALE.sizes[2], leading: 1.75, cols: 6 },
  },
};



const GLYPH_CHARS = '倒影人物拼贴组件合成实时轮廓光影在字里绕开';

const PARAMS = new URLSearchParams(location.search);
const DELEGATE = (PARAMS.get('delegate') || 'CPU').toUpperCase();

// Text mode selection. Default is AUTO: the mode (and therefore the preset)
// follows the figureBox geometry. `?preset=Pn` keeps the old contract — it
// locks that preset; `?preset=auto` (or no param) starts automatic. Keyboard
// 1-5 lock the mode that owns that preset, 0 releases the lock.
const PRESET_PARAM = PARAMS.get('preset');
const PRESET_PARAM_LC = String(PRESET_PARAM || '').toLowerCase();
const PRESET_IS_AUTO = !PRESET_PARAM || PRESET_PARAM_LC === 'auto';
const PRESET_INVALID =
  !!PRESET_PARAM &&
  PRESET_PARAM_LC !== 'auto' &&
  !PRESET_IDS.includes(String(PRESET_PARAM).toUpperCase());
let autoMode = PRESET_IS_AUTO;
let manualPreset = autoMode ? null : normalizePreset(PRESET_PARAM);
let preset = autoMode ? presetForMode('center') : manualPreset;
let mode = autoMode ? 'center' : modeForPreset(preset);
// In auto mode the first real figureBox is adopted immediately (there is no
// previous layout to protect); every later change needs MODE_CONFIRM_FRAMES.
let modeInitialized = false;
let modeCandidate = mode;
let modeCandidateFrames = 0;

const DEBUG_MODE = String(PARAMS.get('debug') || '').toLowerCase() === 'mode';
if (DEBUG_MODE && typeof document !== 'undefined') document.body.classList.add('rt-debug');
if (!DEBUG_MODE) { const f = document.querySelector('.rt-foot'); if (f) f.classList.add('quiet'); }

// `?static=1` solves once against the first real camera mask, then freezes the
// targets (and the video frame) so five presets can be screenshotted from the
// same input. It is a demo/screenshot mode, not a rendering mode.
const STATIC = (PARAMS.get('static') || '') === '1';

// Segmentation cadence. The collage consumes the mask at the 6 Hz solve, so a
// mask older than one solve interval is the only thing that matters; 12 Hz
// keeps it at <=83 ms and removes 8 of the 20 main-thread stalls per second
// that 20 Hz caused (measured: each segment ~20 ms on CPU, so it alone overruns
// a 16.7 ms frame). `?seghz=N` (2..30) exists to A/B the trade-off; it is not
// part of the demo contract.
const SEG_HZ_RAW = PARAMS.get('seghz');
const SEG_HZ = SEG_HZ_RAW == null ? 12 : clampInt(Number(SEG_HZ_RAW), 2, 30, 12);
const SEG_INTERVAL = 1000 / SEG_HZ;


// `?anim=layout` is the negative construction: same components, same data, but
// the renderer writes left/top/width/height instead of transform. It must show
// a large LayoutCount, otherwise the measurer is not measuring anything.
const ANIM = PARAMS.get('anim') === 'layout' ? 'layout' : 'transform';

const $ = (id) => document.getElementById(id);
const stage = $('rt-stage');
const video = $('rt-video');
const figureLayer = $('rt-figure');
const typeLayer = $('rt-type');
const hint = $('rt-hint');
const live = $('rt-live');

/* ------------------------------------------------------------------ */
/* state (the diagnostic surface)                                      */
/* ------------------------------------------------------------------ */

const state = {
  version: 2,
  ready: false,
  camera: false,
  /** Where the picture comes from: 'camera' or a recorded sequence label. */
  sourceLabel: 'camera',
  /** Latest generated description, shown in the HUD so a stale loop is visible. */
  narrate: '',
  narrateErr: '',
  model: false,
  error: null,
  anim: ANIM,
  paused: false,
  frames: 0,
  segments: 0,
  solves: 0,
  fps: 0,
  frameMsAvg: 0,
  frameMsP50: 0,
  frameMsP95: 0,
  frameMsMax: 0,
  frameSamples: 0,
  droppedFrames: 0,
  longFrames: 0,
  renderMs: 0,
  renderMsMax: 0,
  solveMs: 0,
  solveMsMax: 0,
  figureMs: 0,
  textMs: 0,
  segmentMs: 0,
  segmentMsMax: 0,
  /** Text layout preset (P1..P5) and the coverage mode that chose it. */
  preset: PRESETS[preset],
  presetInvalid: PRESET_INVALID,
  mode: MODES[mode],
  modeAuto: autoMode,
  modeManualPreset: manualPreset,
  /** Candidate mode and how many consecutive solves it has won. */
  modeCandidate: mode,
  modeFrames: 0,
  modeConfirmFrames: MODE_CONFIRM_FRAMES,
  /** Monotonic counters (resetMetrics() clears them, like fps). */
  modeSwitches: 0,
  modeCounts: Object.fromEntries(Object.keys(MODES).map((id) => [id, 0])),
  modeRenderFrames: Object.fromEntries(Object.keys(MODES).map((id) => [id, 0])),
  modeSwitchLog: [],
  /** Per-frame hard-constraint state, surfaced by ?debug=mode. */
  modeDegraded: false,
  modeDegradedSolves: 0,
  modeDegradedGroups: 0,
  /** How often the text guard snapped instead of interpolating through bbox. */
  textGuardSnaps: 0,
  textLevel: 0,
  textForced: 0,
  textViolations: 0,
  textMinClearance: null,
  textCopy: {},
  /** L2: active degradation, exposed for the acceptance harness + debug HUD. */
  textHidden: [],
  textTitleScale: 1,
  diagnostics: {
    text: { hidden: [], titleScale: 1, level: 0, forced: [], violations: 0, chain: [] },
  },
  /** ?static=1 screenshot mode: solve once against a real mask, then freeze. */
  static: STATIC,
  staticFrozen: false,
  segHz: SEG_HZ,
  readyState: 0,
  maskCoverage: 0,
  maskSize: '',
  delegate: '',
  videoSize: '',
  maskBBox: null,
  maskCentroid: null,
  segView: null,
  score: null,
  gateFailures: 0,
  relaxed: 0,
  forced: 0,
  components: [],
  visibleBars: 0,
  visibleGlyphs: 0,
  visibleTexts: 0,
  maxStepPx: 0,
  maxStepFrac: 0,
  maxTargetStepPx: 0,
  maxTargetStepFrac: 0,
  dom: null,
  startedAt: 0,
  lastFrameAt: 0,
};
window.__realtime = state;

/* ------------------------------------------------------------------ */
/* edge Q&A layer (left bar = AI question, right bar = typed answer)    */
/* ------------------------------------------------------------------ */
// Opt-in, like ?narrate=1: existing screenshot/regression runs press 1–5 and
// must keep doing exactly that, while the layer's input mode deliberately
// swallows 1–5.  The demo launcher turns it on explicitly.
const edgeQA =
  (PARAMS.get('qa') || '') === '1' ? createEdgeQA({ stage, video, canvas: CANVAS }) : null;
if (edgeQA) state.edgeqa = edgeQA;

/* ------------------------------------------------------------------ */
/* boot                                                                */
/* ------------------------------------------------------------------ */

let segmenter = null;
let boundary = null;
let measure = null;
let figureSlots = null;
let barRecs = [];
let glyphRecs = [];
const textRecs = new Map(); // role -> { el, comp, target, cur }
let textComps = [];

let colorCanvas = null;
let colorCtx = null;
let colorData = null;

let figureBox = null;
let figureRawBox = null;
let lastSegmentAt = 0;
let lastSolveAt = 0;
let lastTimestamp = 0;
let lastFrameAt = 0;
let lastRenderAt = 0;
let frameTimes = [];
let statusAt = 0;
let hudAt = 0;
let debugHudAt = 0;
let segmentErrorLogged = false;
let paused = false;
let cameraStream = null;
// requestVideoFrameCallback flag: true when a *new* camera frame arrived since
// the last segmentation. Chromium's fake camera runs at 15 fps, so segmenting
// on a 20 Hz timer processed the same frame twice; this never does.
let newVideoFrame = true;
let videoFrameCb = 0;

// text preset state (see src/lib/textpresets.mjs)
let staticFrozen = false;
let textLevel = 0;
let textLevelAt = 0;
let textPrevGroups = new Map();
const textMetricsCache = new Map();
let degradedPrev = false;
//: L2 degradation chain. `textHidden` is ordered (meta → leadEn → lead) and
//: `textTitleScale` is 1 or 0.8; both persist until a clean layout has held for
//: TEXT_DEGRADE_RELEASE_SOLVES solves.
const HIDE_ORDER = ['meta', 'leadEn', 'lead'];
const TITLE_DEGRADE_SCALE = 0.8;
const TEXT_DEGRADE_RELEASE_SOLVES = 60;
let textHidden = [];
let textTitleScale = 1;
let appliedTitleScale = 1;
let textDegradeAt = 0;
/**
 * How many solves a smaller shrink level must stay free before we un-shrink.
 * Deliberately long: every level change rewrites width/height/font/letter-spacing
 * on five text nodes (one layout), and the project's steady-state claim is
 * LayoutCount 0. 50 s at 6 Hz means a change can never happen twice in a short
 * demo window; escalation itself is immediate (a hard constraint cannot wait).
 */
const LEVEL_RELEASE_SOLVES = 300;

// fitStage() is called immediately below and reads these; a `let` declared
// after the call would put them in the temporal dead zone, aborting module
// evaluation before boot() ever runs.
let fitQueued = 0;
let fitDone = false;

fitStage();
window.addEventListener('resize', fitStage);
$('rt-retry').addEventListener('click', () => location.reload());
window.addEventListener('keydown', (e) => {
  // While the audience is typing an answer, 1–5 and 0 are ordinary characters.
  // The edgeqa layer consumes them; the preset hotkeys must stay out of the way
  // (the reverse — no answer mode, hotkeys work — is covered by this returning).
  if (edgeQA && edgeQA.capturing()) return;
  // A composing keystroke is the IME's, not a shortcut (same guard edgeqa uses).
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'd' || e.key === 'D') refreshHud(true);
  else if (/^[1-5]$/.test(e.key)) setPreset(PRESET_IDS[Number(e.key) - 1]);
  else if (e.key === '0') setAutoMode(true);
});

boot().catch((err) => fail(err));

function fitStage() {
  // The resize event fires per pointer move during a drag.  Coalesce to one
  // update per animation frame: layout() reads the stage rect after writing
  // the transform, so an unthrottled handler would force one layout per event.
  if (fitDone) {
    if (fitQueued) return;
    fitQueued = requestAnimationFrame(() => {
      fitQueued = 0;
      applyFit();
    });
    return;
  }
  fitDone = true;
  applyFit();
}

function applyFit() {
  // Never upscale past the authored size: on a 4K window the poster stays
  // 1080x1620 CSS px and the compositor does not have to raster a larger area.
  // edgeqa.fit() may reserve a bottom strip when the side bars are too narrow,
  // which shrinks the stage slightly; it returns the scale to use.
  const s = edgeQA
    ? edgeQA.fit(window.innerWidth, window.innerHeight)
    : Math.min(1, window.innerWidth / W, window.innerHeight / H);
  stage.style.transform = `scale(${s})`;
  // S2: the vertical running head hugs the stage's left edge.  This is the only
  // layout value realtime.js exports to CSS; it must be measured *after* the
  // scale above (transform-origin is the stage centre, not the top-left).
  const stageLeft = stage.getBoundingClientRect().left;
  document.documentElement.style.setProperty('--stage-left', `${Math.round(stageLeft * 10) / 10}px`);
  if (edgeQA) edgeQA.layout();
}

function fail(err) {
  state.error = String((err && err.message) || err);
  state.ready = false;
  // The camera LED must go out behind the error panel.
  try {
    if (videoFrameCb && typeof video.cancelVideoFrameCallback === 'function') {
      try {
        video.cancelVideoFrameCallback(videoFrameCb);
      } catch {
        /* not fatal */
      }
    }
    cameraStream?.getTracks().forEach((t) => t.stop());
  } catch {
    /* ignore */
  }
  live.textContent = 'ERROR';
  live.dataset.state = 'error';
  hint.hidden = false;
  hint.querySelector('strong').textContent = '摄像头链路没有起来';
  hint.querySelector('span').textContent =
    '浏览器不支持或摄像头被占用。换 Chrome / Edge 最新版，或检查系统里的摄像头权限；原始错误见控制台。';
  refreshHud(true);
  console.error('[realtime]', err);
}

async function boot() {
  state.startedAt = performance.now();
  colorCanvas = document.createElement('canvas');
  colorCanvas.width = COLOR_W;
  colorCanvas.height = COLOR_H;
  colorCtx = colorCanvas.getContext('2d', { willReadFrequently: true });

  // Text measurement uses the real font; without this the wrap happens with a
  // fallback face and every fixed-width text box is subtly wrong.
  try {
    await document.fonts.ready;
  } catch {
    /* not fatal */
  }

  measure = createMeasure();
  // A zero boundary keeps the solver usable before the first mask and gives a
  // deterministic fallback composition if segmentation is unavailable.
  boundary = Boundary.fromAlpha(new Uint8Array(192 * 256), {
    canvas: CANVAS,
    view: { x: 0, y: 0, w: W, h: H },
    label: 'fallback',
  });

  buildTextDom();
  buildFigureDom();
  solveLayout(performance.now(), true);
  renderSnap();
  refreshHud(true);

  await startCamera();
  state.camera = true;
  state.videoSize = `${video.videoWidth}×${video.videoHeight}`;
  watchVideoFrames();
  if (edgeQA) edgeQA.start();

  try {
    await startSegmenter();
    state.model = true;
  } catch (err) {
    state.error = 'segmentation: ' + String((err && err.message) || err);
    console.error('[realtime] segmenter failed', err);
    hint.hidden = false;
    hint.querySelector('strong').textContent = '分割模型没加载起来';
    hint.querySelector('span').textContent =
      '模型文件没取到。检查网络后点重新连接；原始错误见控制台。';
    live.textContent = 'ERROR';
    live.dataset.state = 'error';
    throw err;
  }

  // ready is set by the loop after the first real mask, not here: "LIVE" must
  // never appear before a camera frame has actually been segmented.
  startNarration();
  requestAnimationFrame(loop);
}

/* ------------------------------------------------------------------ */
/* DOM construction (once; component count never changes at runtime)   */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* text DOM + the five presets                                         */
/* ------------------------------------------------------------------ */

/**
 * Build the five text nodes once. The *text* never changes; only the box
 * (width/height/font/letter-spacing/line breaks) is re-applied when the preset
 * or the shrink level changes, and only x/y move per solve.
 *
 * A component's natural box is measured here (fixed box, measured once) — the
 * preset solver narrows it but never widens it, so a re-solve cannot make the
 * text wider than what the fallback layout was sized for.
 */
function buildTextDom() {
  const grid = gridSpec(CANVAS);
  const all = buildTextComponents(POSTER, PALETTE);
  textComps = [];
  for (const comp of all) {
    if (comp.kind !== 'text') continue;
    const w = Math.min(Math.round((comp.cols || 6) * grid.colW), Math.round(W * 0.92));
    // Base numbers are what every preset/level derives from. `baseW` is the
    // painted-width source of truth: measure.wrap has already been given the
    // letter-spacing, so a tracked line cannot overflow this box.
    comp.baseW = w;
    comp.baseFontSize = comp.fontSize;
    comp.baseLineHeight = comp.lineHeight;
    comp.weight = ROLE_WEIGHT[comp.role] || 400;
    comp.fixedSize = true;
    comp.bleedAllowed = false;
    textComps.push(comp);

    const el = document.createElement('div');
    el.className = 'rt-text';
    el.dataset.component = 'text';
    el.dataset.role = comp.role;
    typeLayer.appendChild(el);
    textRecs.set(comp.role, { el, comp, target: null, cur: { x: 0, y: 0 } });
  }
  applyTextMetrics(preset, 0, true);
  state.textCopy = Object.fromEntries(textComps.map((c) => [c.role, c.text]));
}

/** Font weight per role — must match what the element paints (inline style). */
const ROLE_WEIGHT = { title: 700, lead: 600 };

/** Measured blocks for one (preset, level, titleScale). Cached: re-solve must not re-measure. */
function textBlocksFor(presetId, level, force, titleScale = textTitleScale) {
  const key = `${presetId}|${level}|${Number(titleScale).toFixed(2)}`;
  if (!force && textMetricsCache.has(key)) return textMetricsCache.get(key);
  const measured = measurePresetBlocks(textComps, {
    preset: presetId,
    level,
    measure,
    canvas: CANVAS,
    titleScale,
  });
  textMetricsCache.set(key, measured);
  return measured;
}

/**
 * Apply one measured level to the DOM. This is the only place that writes
 * width/height/font-size/letter-spacing, and it is called on preset switch,
 * level change or the L2 title shrink — never from the frame loop.
 */
function applyTextMetrics(presetId, level, force, titleScale = textTitleScale) {
  const measured = textBlocksFor(presetId, level, force, titleScale);
  for (const m of measured) {
    const rec = textRecs.get(m.role);
    if (!rec) continue;
    rec.comp = m;
    const el = rec.el;
    el.style.width = `${m.w}px`;
    el.style.height = `${m.h}px`;
    el.style.fontSize = `${m.fontSize}px`;
    el.style.lineHeight = `${m.lineHeight}px`;
    el.style.fontFamily = m.family;
    el.style.fontWeight = String(m.weight || 400);
    el.style.letterSpacing = `${m.letterSpacing.toFixed(2)}px`;
    el.textContent = '';
    for (const line of m.lines) {
      const lineEl = document.createElement('div');
      lineEl.className = 'rt-line';
      lineEl.textContent = line;
      el.appendChild(lineEl);
    }
    // Any box change invalidates the cached transform string.
    el.__w = null;
  }
  state.textLevel = level;
}

/**
 * The rectangle text must avoid. The smoothed `figureBox` lags a walking
 * presenter (~0.3 * velocity), so taking the union with the raw mask bbox
 * means text is placed against where the person actually was *and* is heading.
 */
function textConstraintBox() {
  const a = figureBox;
  const b = figureRawBox;
  if (!a) return b;
  if (!b) return a;
  const x0 = Math.min(a.x, b.x);
  const y0 = Math.min(a.y, b.y);
  const x1 = Math.max(a.x + a.w, b.x + b.w);
  const y1 = Math.max(a.y + a.h, b.y + b.h);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/**
 * Solve text placement for the current preset. Tries the current shrink level,
 * escalates a level at a time until every group clears figureBox(24px), and
 * only shrinks back after LEVEL_RELEASE_SOLVES solves at a larger level.
 * Placement itself is pure rect math (textpresets.mjs) — no measurement, no DOM.
 */
function solveTextPreset() {
  const t0 = performance.now();
  const constraint = textConstraintBox();
  let chosen = null;
  let usedLevel = textLevel;
  const chain = [];

  const attempt = (level, prev, hidden = textHidden, titleScale = textTitleScale) =>
    placePreset(textBlocksFor(preset, level, false, titleScale), {
      preset,
      canvas: CANVAS,
      figureBox: constraint,
      prev,
      hide: hidden,
    });

  // ① The existing ladder: one shrink level at a time until every group fits.
  for (let level = textLevel; level <= MAX_LEVEL; level++) {
    const res = attempt(level, level === textLevel ? textPrevGroups : null);
    chosen = res;
    usedLevel = level;
    if (!res.forced.length) break;
  }

  // ② L2 step ①: no legal slot even at MAX_LEVEL → hide the least important
  // block, in the documented order, and re-place. Nothing is swallowed: every
  // step lands in state.diagnostics.text.
  if (chosen.forced.length) {
    for (const role of HIDE_ORDER) {
      if (textHidden.includes(role)) continue;
      const blocks = textBlocksFor(preset, MAX_LEVEL, false, textTitleScale);
      if (!blocks.some((b) => b.role === role)) continue; // poster may not have it
      textHidden = [...textHidden, role];
      chain.push(`hide:${role}`);
      chosen = attempt(MAX_LEVEL, null);
      usedLevel = MAX_LEVEL;
      if (!chosen.forced.length) break;
    }
    // ③ Only title+body left and still not legal → title at 0.8×.
    if (chosen.forced.length && textTitleScale !== TITLE_DEGRADE_SCALE) {
      textTitleScale = TITLE_DEGRADE_SCALE;
      chain.push(`title:${TITLE_DEGRADE_SCALE}`);
      chosen = attempt(MAX_LEVEL, null);
      usedLevel = MAX_LEVEL;
    }
    if (chain.length) textDegradeAt = state.solves;
  }

  // Un-shrink / un-hide only after the lighter layout has been safe for a
  // while; the hysteresis stops a subject hovering on the boundary from
  // flapping the whole stack.
  if (!chosen.forced.length && state.solves - textDegradeAt >= TEXT_DEGRADE_RELEASE_SOLVES) {
    if (textTitleScale !== 1) {
      const res = attempt(usedLevel, null, textHidden, 1);
      if (!res.forced.length) {
        textTitleScale = 1;
        chosen = res;
        textDegradeAt = state.solves;
      }
    } else if (textHidden.length) {
      const lighter = textHidden.slice(0, -1);
      const res = attempt(usedLevel, null, lighter);
      if (!res.forced.length) {
        textHidden = lighter;
        chosen = res;
        textDegradeAt = state.solves;
      }
    }
  }
  if (!chosen.forced.length && usedLevel > 0 && state.solves - textLevelAt >= LEVEL_RELEASE_SOLVES) {
    const lower = attempt(usedLevel - 1, null);
    if (!lower.forced.length) {
      chosen = lower;
      usedLevel -= 1;
    }
  }
  if (usedLevel !== textLevel || textTitleScale !== appliedTitleScale) {
    textLevel = usedLevel;
    appliedTitleScale = textTitleScale;
    textLevelAt = state.solves;
    applyTextMetrics(preset, usedLevel, false, textTitleScale);
  }
  state.textHidden = [...textHidden];
  state.textTitleScale = textTitleScale;
  textPrevGroups = new Map([...chosen.groups].map(([id, g]) => [id, { x: g.x, y: g.y }]));
  state.textForced = chosen.forced.length;
  state.textViolations = chosen.violations.length;
  state.textMinClearance = chosen.minClearance;
  if (chosen.forced.length) {
    state.textForcedGroups = chosen.forced.map((f) => f.group);
  } else {
    state.textForcedGroups = [];
  }
  // L2: the degradation chain is never silent — it is recorded here and shown
  // in the debug HUD; a fresh escalation also warns once.
  state.diagnostics.text = {
    hidden: [...textHidden],
    titleScale: textTitleScale,
    level: usedLevel,
    forced: state.textForcedGroups.slice(),
    violations: chosen.violations.length,
    chain: chain.slice(),
    at: state.solves,
  };
  if (chain.length) {
    console.warn('[text] L2 degradation', chain.join(' '), {
      hidden: [...textHidden],
      titleScale: textTitleScale,
      level: usedLevel,
    });
  }

  // `degraded` means *no legal slot existed*, not merely "the 24.5px selection
  // slack was missed". A group forced only by `figure-margin` but still at
  // >= 24px clearance is legal by the hard rule and must not be counted as
  // degraded; a forced group with an actual overlap / no candidate / false
  // canvas or text-overlap reason is. `violations` is the independent proof.
  const degraded =
    chosen.violations.length > 0 ||
    chosen.forced.some((f) => {
      if (f.why === 'figure-margin' && f.clearance != null && f.clearance >= PRESET_MARGIN - 0.01) {
        return false;
      }
      return true;
    });
  state.modeDegraded = degraded;
  state.modeDegradedGroups = chosen.forced.length;
  if (degraded) {
    state.modeDegradedSolves += 1;
    if (!degradedPrev) {
      console.warn(
        `[realtime] text degraded mode=${mode} preset=${preset} ` +
          `groups=${state.textForcedGroups.join(',')} minClearance=${chosen.minClearance}`
      );
    }
  }
  degradedPrev = degraded;

  state.textMs = round(performance.now() - t0, 2);
  return chosen;
}

/**
 * Manual override: keyboard 1–5 or `?preset=Pn`. Locks the preset *and* the
 * mode it owns, so the automatic classifier stops driving the layout. Applies
 * the new box, then a snapped solve — a rate-limited slide would drag text
 * across the presenter for up to two seconds, which is exactly what the hard
 * constraint forbids.
 */
function setPreset(id) {
  const next = normalizePreset(id);
  const nextMode = modeForPreset(next);
  const wasAuto = autoMode;
  const prevMode = mode;
  const switched = next !== preset || nextMode !== mode;
  autoMode = false;
  manualPreset = next;
  mode = nextMode;
  modeInitialized = true;
  modeCandidate = nextMode;
  modeCandidateFrames = 0;
  state.modeAuto = false;
  state.modeManualPreset = next;
  state.mode = MODES[mode];
  state.modeCandidate = nextMode;
  state.modeFrames = 0;
  state.preset = PRESETS[next];
  state.presetInvalid = false;
  if (switched) {
    state.modeSwitches += 1;
    state.modeSwitchesFrom = prevMode;
    state.modeSwitchLog.push({
      at: round(performance.now() - state.startedAt, 1),
      from: prevMode,
      to: mode,
      preset: next,
      source: 'manual',
    });
    if (state.modeSwitchLog.length > 100) state.modeSwitchLog.shift();
  }
  if (!wasAuto && next === preset) {
    // Already locked to this preset: nothing to re-layout, but the call is
    // still a successful "lock" acknowledgement. Bypass the HUD throttle: a
    // lock is a user action and must be visible on the next paint.
    hudAt = 0;
    refreshHud(true);
    return false;
  }
  preset = next;
  // A key press before boot finished (measure/DOM not ready yet) only records
  // the choice; the first solve uses it.
  if (!measure || !textComps.length) return true;
  textPrevGroups = new Map();
  textLevel = 0;
  textLevelAt = state.solves;
  textHidden = [];
  textTitleScale = 1;
  appliedTitleScale = 1;
  textDegradeAt = 0;
  applyTextMetrics(preset, 0);
  if (staticFrozen) {
    // The composition is frozen: keep the sampled figureBox and re-place the
    // text only, so all five static screenshots share the same figure.
    const layout = solveTextPreset();
    applyTextTargets(layout, true);
    renderSnap();
    state.solves++;
    if (switched) fadeTextSwap();
  } else {
    solveLayout(performance.now(), false, true, switched);
  }
  hudAt = 0;
  refreshHud(true);
  return true;
}

/**
 * Release the manual lock and let the mode follow the figure again. The first
 * box is adopted immediately (there is no previous auto layout to protect),
 * then normal MODE_CONFIRM_FRAMES hysteresis applies.
 */
function setAutoMode(enabled = true) {
  if (!enabled) {
    setPreset(preset);
    return;
  }
  autoMode = true;
  manualPreset = null;
  modeInitialized = false;
  modeCandidate = mode;
  modeCandidateFrames = 0;
  state.modeAuto = true;
  state.modeManualPreset = null;
  state.modeCandidate = mode;
  state.modeFrames = 0;
  if (measure && textComps.length) solveLayout(performance.now(), false, false, false);
  hudAt = 0;
  refreshHud(true);
}

/**
 * One classification step, called after the figure solve has produced a fresh
 * figureBox. Returns true when the mode (and therefore the preset) changed.
 *
 * The candidate must be observed for MODE_CONFIRM_FRAMES consecutive solves.
 * A candidate equal to the current mode just extends that mode's run; a
 * different candidate restarts the counter, so an alternating mask cannot
 * reach the threshold.
 */
function updateAutoMode(now) {
  if (!autoMode) return false;
  const box = textConstraintBox();
  if (!box || !(box.w > 0) || !(box.h > 0)) {
    modeCandidate = mode;
    modeCandidateFrames = 0;
    state.modeCandidate = mode;
    state.modeFrames = 0;
    return false;
  }
  const candidate = classifyMode(box, { canvas: CANVAS, current: mode });
  const next = advanceCandidate({ mode: modeCandidate, frames: modeCandidateFrames }, candidate);
  modeCandidate = next.mode;
  modeCandidateFrames = next.frames;
  state.modeCandidate = candidate;
  state.modeFrames = modeCandidateFrames;

  const immediate = !modeInitialized;
  if (candidate !== mode && (immediate || next.ready)) {
    const from = mode;
    mode = candidate;
    preset = presetForMode(candidate);
    modeInitialized = true;
    modeCandidate = candidate;
    modeCandidateFrames = 0;
    state.mode = MODES[mode];
    state.preset = PRESETS[preset];
    state.modeSwitches += 1;
    state.modeSwitchesFrom = from;
    state.modeSwitchLog.push({
      at: round(now - state.startedAt, 1),
      from,
      to: candidate,
      preset,
    });
    if (state.modeSwitchLog.length > 100) state.modeSwitchLog.shift();
    // The preset owns the text metrics (width/font/tracking); they must be
    // applied before placePreset uses the new blocks.
    textPrevGroups = new Map();
    textLevel = 0;
    textLevelAt = state.solves;
    textHidden = [];
    textTitleScale = 1;
    appliedTitleScale = 1;
    textDegradeAt = 0;
    applyTextMetrics(preset, 0);
    return true;
  }
  if (immediate) modeInitialized = true;
  return false;
}

/**
 * Short (180 ms) cross-fade at the new position. The position itself is
 * snapped before this runs, so the text never travels across the subject:
 * the eye sees a fade, not a slide through the face. Honours
 * prefers-reduced-motion (then it is a plain cut, still far below 240 ms).
 */
function fadeTextSwap() {
  if (typeof window === 'undefined') return;
  const reduce =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduce) return;
  for (const rec of textRecs.values()) {
    const el = rec.el;
    if (!el || typeof el.animate !== 'function') continue;
    try {
      for (const anim of el.getAnimations?.() || []) {
        if (anim.__modeSwap) anim.cancel();
      }
      const anim = el.animate([{ opacity: 0.18 }, { opacity: 1 }], {
        duration: 180,
        easing: 'cubic-bezier(.2,.7,.3,1)',
      });
      anim.__modeSwap = true;
    } catch {
      // A browser without WAAPI simply cuts; the geometry is already final.
    }
  }
}


function buildFigureDom() {
  figureSlots = createFigure(CANVAS, { seed: POSTER.seed, chars: [...GLYPH_CHARS], copy: POSTER.copy.title + POSTER.copy.lead });
  const rowH = figureSlots.rowH;

  for (const slot of figureSlots.bars) {
    const el = document.createElement('div');
    el.className = 'cf-bar';
    el.dataset.component = 'collage';
    el.dataset.slot = slot.id;
    el.dataset.kind = 'bar';
    el.style.width = `${W}px`;
    el.style.height = `${rowH}px`;
    figureLayer.appendChild(el);
    barRecs.push({
      slot,
      el,
      target: { visible: false, opacity: 0 },
      cur: { cx: 0, cy: 0, sx: 0, sy: 1, rot: 0, opacity: 0 },
      color: '',
      written: false,
    });
  }

  for (const slot of figureSlots.glyphs) {
    const el = document.createElement(slot.kind === 'chip' ? 'div' : 'span');
    el.className = slot.kind === 'chip' ? 'cf-chip' : 'cf-glyph';
    el.dataset.component = 'collage';
    el.dataset.slot = slot.id;
    el.dataset.kind = slot.kind;
    el.style.width = `${slot.base}px`;
    el.style.height = `${slot.base}px`;
    if (slot.kind === 'glyph') {
      el.textContent = slot.char;
      el.style.fontSize = `${slot.base}px`;
      el.style.fontFamily = slot.family;
      el.style.fontWeight = String(slot.weight);
      el.style.color = '#F3EEE3';
    }
    figureLayer.appendChild(el);
    glyphRecs.push({
      slot,
      el,
      target: { visible: false, opacity: 0 },
      cur: { x: 0, y: 0, scale: 0, rot: 0, opacity: 0 },
      color: '',
      written: false,
    });
  }

  state.dom = {
    stageElements: stage.querySelectorAll('*').length,
    textBlocks: textRecs.size,
    collage: figureSlots.bars.length + figureSlots.glyphs.length,
    bars: figureSlots.bars.length,
    glyphs: figureSlots.glyphs.filter((g) => g.kind === 'glyph').length,
    chips: figureSlots.glyphs.filter((g) => g.kind === 'chip').length,
    textNodes: typeLayer.querySelectorAll('*').length,
  };
}

/* ------------------------------------------------------------------ */
/* narration: describe the subject, then re-letter the figure with it  */
/* ------------------------------------------------------------------ */

//: How often to ask for a new description.  The frame is already visually
//: stable at this interval, and asking faster only burns tokens: the words are
//: what the viewer reads, and reading takes seconds, not milliseconds.
const NARRATE_MS = 2600;
//: Long-side cap for the JPEG sent upstream.  456 prompt tokens at 512 px; the
//: model does not need more to name a subject.
const NARRATE_SIDE = 512;

let narrateTimer = 0;
let narrateBusy = false;
let narrateChars = '';
const NARRATE = (PARAMS.get('narrate') || '') === '1';

const narrateCanvas = document.createElement('canvas');

/**
 * Re-letter every glyph slot from a character pool.
 *
 * This is the cheap path on purpose: the slots and their DOM nodes were built
 * once in ``buildFigureDom``, and only ``slot.char`` / ``textContent`` change.
 * Rebuilding the figure instead would re-run the solver and drop a frame —
 * exactly the kind of hitch that makes a live demo look broken.
 *
 * Characters are dealt round-robin rather than randomly so the same word does
 * not land twice in a row; the row/column position stays where it was, which is
 * what keeps the silhouette readable while the words change.
 */
function applyNarration(chars) {
  if (!chars || !glyphRecs.length) return;
  narrateChars = chars;
  let i = 0;
  for (const rec of glyphRecs) {
    if (rec.slot.kind !== 'glyph') continue;
    const ch = chars[i % chars.length];
    i += 1;
    if (rec.slot.char === ch) continue;
    rec.slot.char = ch;
    rec.el.textContent = ch;
  }
  state.narrate = chars.slice(0, 24);
  refreshHud();
}

async function narrateTick() {
  if (narrateBusy || paused || staticFrozen) return;
  if (!video.videoWidth || video.readyState < 2) return;

  const scale = Math.min(1, NARRATE_SIDE / Math.max(video.videoWidth, video.videoHeight));
  const w = Math.max(1, Math.round(video.videoWidth * scale));
  const h = Math.max(1, Math.round(video.videoHeight * scale));
  if (narrateCanvas.width !== w || narrateCanvas.height !== h) {
    narrateCanvas.width = w;
    narrateCanvas.height = h;
  }
  const ctx = narrateCanvas.getContext('2d', { alpha: false });
  ctx.drawImage(video, 0, 0, w, h);

  narrateBusy = true;
  try {
    const res = await fetch('/api/narrate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image: narrateCanvas.toDataURL('image/jpeg', 0.72) }),
    });
    const data = await res.json();
    if (data && data.ok && data.chars) {
      applyNarration(data.chars);
      state.narrateErr = '';
    } else if (data) {
      // Keep the previous words.  A silent blank frame looks like a crash;
      // stale words look like a poster that is thinking.
      state.narrateErr = String(data.reason || 'rejected');
    }
  } catch (err) {
    state.narrateErr = String((err && err.message) || err);
  } finally {
    narrateBusy = false;
    refreshHud();
  }
}

function startNarration() {
  if (!NARRATE) return;
  narrateTick();
  narrateTimer = setInterval(narrateTick, NARRATE_MS);
}

/* ------------------------------------------------------------------ */
/* camera + segmentation                                               */
/* ------------------------------------------------------------------ */

/**
 * Mark "a new video frame is available". Where supported this is exact; where
 * it is not, the flag stays true and the SEG_INTERVAL timer alone decides, i.e.
 * the pre-existing behaviour.
 */
function watchVideoFrames() {
  if (typeof video.requestVideoFrameCallback !== 'function') return;
  const onFrame = () => {
    newVideoFrame = true;
    try {
      videoFrameCb = video.requestVideoFrameCallback(onFrame);
    } catch {
      videoFrameCb = 0;
    }
  };
  try {
    videoFrameCb = video.requestVideoFrameCallback(onFrame);
  } catch {
    videoFrameCb = 0;
  }
}

async function startCamera() {
  // A recorded sequence can stand in for the camera.  Without this the demo is
  // a blank screen whenever no webcam is attached or permission is refused —
  // and on a projector that is indistinguishable from "broken".
  if ((PARAMS.get('src') || '') === 'frames') {
    return startFrameSource();
  }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error('navigator.mediaDevices.getUserMedia 不可用（需要 https 或 localhost）');
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: {
      width: { ideal: 1280 },
      height: { ideal: 720 },
      frameRate: { ideal: 30, max: 30 },
      facingMode: 'user',
    },
  });
  cameraStream = stream;
  video.srcObject = stream;
  await video.play();
  if (!video.videoWidth) {
    await new Promise((resolve) => video.addEventListener('loadedmetadata', resolve, { once: true }));
  }
}

/**
 * Play a folder of JPEGs as if it were a camera.
 *
 * The frames are drawn into an offscreen canvas whose `captureStream` becomes
 * the video's source, so everything downstream — segmentation, component
 * layout, animation — runs through exactly the same code path as a real camera.
 * The canvas is a *video source* here, never a render target: the person is
 * still assembled from DOM components.
 */
async function startFrameSource() {
  const dir = PARAMS.get('dir') || 'camera-src';
  const count = Number(PARAMS.get('count') || 120);
  const fps = Number(PARAMS.get('fps') || 30);

  const off = document.createElement('canvas');
  off.width = 1280;
  off.height = 720;
  const octx = off.getContext('2d', { alpha: false });

  const frames = [];
  for (let i = 0; i < count; i += 1) {
    const img = new Image();
    img.decoding = 'async';
    img.src = new URL(`${dir}/${String(i).padStart(4, '0')}.jpg`, document.baseURI).href;
    frames.push(img);
  }
  await Promise.all(
    frames.map(
      (img) =>
        new Promise((resolve) => {
          img.onload = resolve;
          img.onerror = resolve; // a missing frame must not hang the boot
        }),
    ),
  );
  const loaded = frames.filter((f) => f.naturalWidth > 0);
  if (!loaded.length) {
    throw new Error(`没有可用的录像帧（${dir}），检查 dist/${dir}/0000.jpg 是否存在`);
  }

  const stream = off.captureStream(fps);
  cameraStream = stream;
  video.srcObject = stream;

  // ★ Start pushing frames BEFORE awaiting play()/metadata.  captureStream only
  // emits when the canvas changes, so waiting for `loadedmetadata` first is a
  // deadlock: no frame -> no metadata -> never resolves -> the page sits on the
  // "point the camera at yourself" empty state forever.
  let idx = 0;
  let last = 0;
  const interval = 1000 / fps;
  const drawNext = () => {
    const img = loaded[idx % loaded.length];
    idx += 1;
    const scale = Math.min(off.width / img.naturalWidth, off.height / img.naturalHeight);
    const w = img.naturalWidth * scale;
    const h = img.naturalHeight * scale;
    octx.fillStyle = '#000';
    octx.fillRect(0, 0, off.width, off.height);
    octx.drawImage(img, (off.width - w) / 2, (off.height - h) / 2, w, h);
  };
  drawNext(); // prime the canvas so the stream has something to send
  const tick = (now) => {
    if (now - last >= interval) {
      last = now;
      drawNext();
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);

  await video.play();
  if (!video.videoWidth) {
    await new Promise((resolve) => {
      const done = () => resolve();
      video.addEventListener('loadedmetadata', done, { once: true });
      // Bounded wait: a stream that never reports metadata must not hang boot.
      setTimeout(done, 3000);
    });
  }
  state.sourceLabel = `录像 ${loaded.length} 帧`;
  if (typeof refreshHud === 'function') refreshHud();
}


async function startSegmenter() {
  const base = new URL('mediapipe/', document.baseURI).href;
  const model = new URL('mediapipe/selfie_segmenter.tflite', document.baseURI).href;
  const vision = await FilesetResolver.forVisionTasks(base);
  const options = (delegate) => ({
    baseOptions: { modelAssetPath: model, delegate },
    runningMode: 'VIDEO',
    outputCategoryMask: false,
    outputConfidenceMasks: true,
  });
  // GPU is faster on a real laptop, but its per-frame ReadPixels dominates on
  // software/headless Chromium. CPU at 256x256 measured faster there, so CPU is
  // the default; `?delegate=GPU` selects the other path.
  try {
    segmenter = await ImageSegmenter.createFromOptions(vision, options(DELEGATE));
    state.delegate = DELEGATE;
  } catch (err) {
    const other = DELEGATE === 'GPU' ? 'CPU' : 'GPU';
    console.warn(`[realtime] ${DELEGATE} delegate failed, retrying ${other}`, err);
    segmenter = await ImageSegmenter.createFromOptions(vision, options(other));
    state.delegate = other;
  }
}

/**
 * The segmentation frame and the displayed video are *different crops* of the
 * same camera frame. The model needs a square (256x256), the poster is 2:3, so
 * the square crop is wider than the visible area. Mapping the mask onto the
 * full canvas anyway would stretch the subject horizontally (measured: 1.5x on
 * a 640x480 camera). We therefore keep the mask in the canvas rectangle that
 * the *segmentation crop* actually covers, and let Boundary's `view` carry the
 * offset/scale. `Boundary.freeRatio` and friends then work in canvas pixels.
 */
function segmentGeometry(vw, vh) {
  const seg = coverCrop(vw, vh, SEG, SEG);
  const disp = coverCrop(vw, vh, W, H);
  return {
    crop: seg,
    view: {
      x: ((seg.sx - disp.sx) / disp.sw) * W,
      y: ((seg.sy - disp.sy) / disp.sh) * H,
      w: (seg.sw / disp.sw) * W,
      h: (seg.sh / disp.sh) * H,
    },
  };
}

function maskToBoundary(prob, mw, mh, view) {
  const GW = 192;
  const GH = 256;
  const alpha = new Uint8Array(GW * GH);
  for (let gy = 0; gy < GH; gy++) {
    const my = Math.min(mh - 1, Math.max(0, Math.floor(((gy + 0.5) / GH) * mh)));
    const row = my * mw;
    for (let gx = 0; gx < GW; gx++) {
      const mx = Math.min(mw - 1, Math.max(0, Math.floor(((gx + 0.5) / GW) * mw)));
      const p = prob[row + mx];
      alpha[gy * GW + gx] = p >= 0.5 ? 255 : Math.round(p * 255 * 0.45);
    }
  }
  return new Boundary({
    alpha,
    w: GW,
    h: GH,
    canvas: CANVAS,
    view,
    threshold: 0.5,
    label: 'mediapipe',
  });
}

/* ------------------------------------------------------------------ */
/* loop                                                                */
/* ------------------------------------------------------------------ */

function loop(now) {
  requestAnimationFrame(loop);
  if (!paused) {
    if (staticFrozen) {
      // ?static=1: the composition is a still. Keep interpolating only so the
      // EMA can settle; once it has, the dirty-write checks make this loop
      // write nothing at all.
      const r0 = performance.now();
      renderFrame(now);
      const rms = performance.now() - r0;
      state.renderMs = round(rms, 2);
      if (rms > state.renderMsMax) state.renderMsMax = round(rms, 2);
    } else if (video.videoWidth && video.readyState >= 2) {
      // Never let the 6 Hz solve share a frame with segmentation: measured on a
      // software renderer, the coincidence is what pushes a frame past 33 ms.
      // Segmentation runs at 20 Hz instead of 30 Hz because the fake/real
      // camera only produces ~15 fps anyway; the mask is never older than one
      // solve interval either way.
      const solveDue = now - lastSolveAt >= 1000 / 6;
      if (solveDue) {
        lastSolveAt = now;
        solveLayout(now, false);
      }
      if (!solveDue && newVideoFrame && now - lastSegmentAt >= SEG_INTERVAL) {
        lastSegmentAt = now;
        newVideoFrame = false;
        segmentFrame(now);
      }
      const r0 = performance.now();
      renderFrame(now);
      const rms = performance.now() - r0;
      state.renderMs = round(rms, 2);
      if (rms > state.renderMsMax) state.renderMsMax = round(rms, 2);
    }
  }
  trackFrame(now);
}

/**
 * ?static=1: solve once against the first *real* mask (not the zero fallback
 * boundary boot starts with), snap the renderer to the resulting targets, then
 * stop camera-driven updates and pause the video so two screenshots of the
 * stage are pixel-identical.
 */
function freezeStatic(now) {
  solveLayout(now, false, true);
  staticFrozen = true;
  state.staticFrozen = true;
  try {
    video.pause();
  } catch {
    /* a paused media element is a nicety, not a requirement */
  }
  refreshHud(true);
  console.log(
    `[realtime] static frozen preset=${preset} figureBox=${state.maskBBox ? 'yes' : 'none'} ` +
      `forced=${state.textForced} minClearance=${state.textMinClearance}`
  );
}

function segmentFrame(now) {
  if (!segmenter) return;
  const ts = Math.max(lastTimestamp + 1, Math.round(now));
  try {
    const t0 = performance.now();
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    const geo = segmentGeometry(vw, vh);
    state.segView = {
      x: round(geo.view.x, 1),
      y: round(geo.view.y, 1),
      w: round(geo.view.w, 1),
      h: round(geo.view.h, 1),
    };
    // Feed the square segmentation crop (not the displayed crop): the model is
    // trained square, and `view` maps its output back onto the canvas exactly.
    segCtxDraw(video, geo.crop);
    const result = segmenter.segmentForVideo(segCanvas, ts);
    try {
      const mask = result.confidenceMasks && result.confidenceMasks[0];
      if (mask) {
        const mw = mask.width;
        const mh = mask.height;
        // getAsFloat32Array() may expose a reused buffer; copy before close().
        const src = mask.getAsFloat32Array();
        const prob = new Float32Array(src.length);
        prob.set(src);
        boundary = maskToBoundary(prob, mw, mh, geo.view);
        state.maskCoverage = round(boundary.subjectCoverage(), 3);
        state.maskSize = `${mw}×${mh}`;
        state.segments++;
        if (state.error && state.error.startsWith('segment:')) state.error = null;
        if (!state.ready && state.camera && state.model) {
          state.ready = true;
          state.readyAt = round(performance.now(), 1);
          hint.hidden = true;
          live.dataset.state = 'live';
          live.textContent = 'LIVE';
          // S10: one 600 ms settle entrance on the first real LIVE, not on boot.
          figureLayer.dataset.first = '1';
          refreshHud(true);
        }
        // Freeze only after a few real masks: the boot-time solve runs against
        // an all-zero boundary (audit finding C3), and the *first* mask is often
        // a partial warm-up frame (measured: one run froze on a 455 px-tall
        // bbox vs the usual ~900 px). Eight masks at 12 Hz is well under a
        // second and lands on a representative frame.
        if (STATIC && !staticFrozen && state.ready && state.segments >= 8) freezeStatic(now);
      }
    } finally {
      result.close?.();
    }
    const ms = performance.now() - t0;
    state.segmentMs = round(ms, 2);
    if (ms > state.segmentMsMax) state.segmentMsMax = round(ms, 2);
    lastTimestamp = ts;
  } catch (err) {
    if (!segmentErrorLogged) {
      segmentErrorLogged = true;
      console.warn('[realtime] segment failed', err);
    }
    state.error = 'segment: ' + String((err && err.message) || err);
  }
}

const segCanvas = document.createElement('canvas');
segCanvas.width = SEG;
segCanvas.height = SEG;
const segCtx = segCanvas.getContext('2d', { alpha: false, willReadFrequently: false });

function segCtxDraw(videoEl, crop) {
  segCtx.drawImage(videoEl, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, SEG, SEG);
}

/* ------------------------------------------------------------------ */
/* solve (6 Hz): figure targets + fixed-box text positions             */
/* ------------------------------------------------------------------ */

function refreshColors() {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh || video.readyState < 2) {
    colorData = null;
    return;
  }
  const disp = coverCrop(vw, vh, W, H);
  colorCtx.drawImage(video, disp.sx, disp.sy, disp.sw, disp.sh, 0, 0, COLOR_W, COLOR_H);
  colorData = colorCtx.getImageData(0, 0, COLOR_W, COLOR_H).data;
}

/** Average colour of a canvas rect, mapped to the warm ramp; O(samples). */
function colorAt(rect) {
  if (!colorData) return null;
  const x0 = clamp(Math.floor((rect.x / W) * COLOR_W), 0, COLOR_W - 1);
  const y0 = clamp(Math.floor((rect.y / H) * COLOR_H), 0, COLOR_H - 1);
  const x1 = clamp(Math.ceil(((rect.x + rect.w) / W) * COLOR_W), x0 + 1, COLOR_W);
  const y1 = clamp(Math.ceil(((rect.y + rect.h) / H) * COLOR_H), y0 + 1, COLOR_H);
  let sr = 0;
  let sg = 0;
  let sb = 0;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    let i = (y * COLOR_W + x0) * 4;
    for (let x = x0; x < x1; x++, i += 4) {
      sr += colorData[i];
      sg += colorData[i + 1];
      sb += colorData[i + 2];
      n++;
    }
  }
  if (!n) return null;
  const r = sr / n;
  const g = sg / n;
  const b = sb / n;
  const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  // L1 (spec2): the local frame luminance decides the ink, not the low end of a
  // ramp.  Bright local background → deep ink + light halo; dark background →
  // the raised warm ramp (inverted index: darker frame = brighter ink) + dark
  // halo.  `hex` is the fill behind the glyphs and is chosen opposite to the
  // ink so a word never sits on its own colour.
  const deep = lum > 0.55;
  const brightIdx = clamp(4 - Math.floor(lum * 2), 0, 4);
  return {
    // `hex` is the *ink* (spec2 L1); `fill` is the opposite tone behind it so a
    // word never sits on its own colour.
    hex: deep ? INK_DEEP : RAMP[brightIdx],
    fill: deep ? RAMP[4] : FILL_DARK,
    halo: deep ? HALO_DEEP : HALO_BRIGHT,
    lum,
  };
}

// L1 (spec2): raised warm ink ramp. The old low entries (#20202a / #4a3b36)
// measured 1.22 / 1.84:1 against the #0b0b0e page — invisible when used as ink.
const RAMP = ['#b3a794', '#c2b09a', '#d6c0a6', '#ead6bd', '#f6dfc6'];
const INK_DEEP = '#14120f';
const FILL_DARK = '#20202a';
const HALO_DEEP = '0 0 2px rgba(246,223,198,.85), 0 0 8px rgba(246,223,198,.35)';
const HALO_BRIGHT = '0 0 2px rgba(0,0,0,.9), 0 0 8px rgba(0,0,0,.45)';

function solveLayout(now, initial, snap, forceFade = false) {
  if (!measure || !figureSlots) return;
  const t0 = performance.now();
  try {
    refreshColors();
    const fig = solveFigure(boundary, figureSlots, {
      canvas: CANVAS,
      colorAt,
      prevBox: figureBox,
    });
    figureBox = fig.box;
    figureRawBox = fig.rawBox || null;

    // Coverage mode is decided from the same bbox the text solver is about to
    // avoid. A switch also swaps the preset's text metrics, so it must happen
    // before solveTextPreset() and before applyTextTargets().
    const modeSwitched = updateAutoMode(now);
    if (figureBox) state.modeCounts[mode] = (state.modeCounts[mode] || 0) + 1;

    applyFigureTargets(fig);
    const tFig = performance.now();

    // Text placement: hard constraint (figureBox + 24 px, no text overlap,
    // inside the canvas) instead of the thirteen-principle scorer. The scorer
    // stays the static-poster solver; see src/lib/textpresets.mjs for why the
    // realtime path needs its own geometric gate.
    const layout = solveTextPreset();
    const doSnap = snap || modeSwitched;
    applyTextTargets(layout, doSnap);
    const tText = performance.now();
    // A preset switch / auto mode switch / ?static=1 freeze must land on the
    // final targets, not mid-EMA (a slide would cross the presenter on the way).
    if (doSnap) renderSnap();
    if (modeSwitched || forceFade) fadeTextSwap();
    if (modeSwitched) {
      // A mode switch is a user-visible state change; do not wait for the
      // 200 ms HUD throttle (the ?debug=mode counters must match the switch).
      hudAt = 0;
      refreshHud(true);
    }

    const ms = tText - t0;
    state.solveMs = round(ms, 2);
    if (ms > state.solveMsMax) state.solveMsMax = round(ms, 2);
    state.figureMs = round(tFig - t0, 2);
    state.textMs = round(tText - tFig, 2);
    state.solves++;
    if (state.error && state.error.startsWith('solve:')) state.error = null;
    state.components = layout.components
      .filter((c) => !c.hidden)
      .map((c) => ({
        id: c.role,
        x: round(c.x, 2),
        y: round(c.y, 2),
        w: round(c.w, 2),
        h: round(c.h, 2),
        free: round(boundary.freeRatio(c), 3),
      }));
    state.maskBBox = figureBox
      ? {
          x: round(figureBox.x, 1),
          y: round(figureBox.y, 1),
          w: round(figureBox.w, 1),
          h: round(figureBox.h, 1),
        }
      : null;
    state.maskBBoxRaw = figureRawBox
      ? {
          x: round(figureRawBox.x, 1),
          y: round(figureRawBox.y, 1),
          w: round(figureRawBox.w, 1),
          h: round(figureRawBox.h, 1),
        }
      : null;
    state.maskCentroid = maskCentroid();
    state.boundaryLabel = boundary.label;
  } catch (err) {
    console.error('[realtime] solve failed', err);
    state.error = 'solve: ' + String((err && err.message) || err);
  }
}

function maskCentroid() {
  const { alpha, w, h, view, cellW, cellH } = boundary;
  let sum = 0;
  let sx = 0;
  let sy = 0;
  for (let cy = 0; cy < h; cy++) {
    const base = cy * w;
    for (let cx = 0; cx < w; cx++) {
      const a = alpha[base + cx];
      if (!a) continue;
      sum += a;
      sx += a * (cx + 0.5);
      sy += a * (cy + 0.5);
    }
  }
  if (!sum) return null;
  return { x: round(view.x + (sx / sum) * cellW, 1), y: round(view.y + (sy / sum) * cellH, 1) };
}

function applyFigureTargets(fig) {
  for (let i = 0; i < barRecs.length; i++) {
    const rec = barRecs[i];
    let t = fig.bars[i];
    if (t && t.visible) {
      t = limitTarget(rec.target, t, 'bar');
      bumpTargetJump(rec.target, t, 'bar');
      rec.target = t;
      if (rec.color !== t.color) {
        // 2026-11-23: 条块不再填色，字直接压在纸色上（不出暗底）
        rec.el.style.backgroundColor = 'transparent';
        rec.color = t.color;
      }
    } else if (rec.target.visible) {
      rec.target = { ...rec.target, visible: false, opacity: 0 };
    }
  }
  for (let i = 0; i < glyphRecs.length; i++) {
    const rec = glyphRecs[i];
    let t = fig.glyphs[i];
    if (t && t.visible) {
      t = limitTarget(rec.target, t, 'glyph');
      bumpTargetJump(rec.target, t, 'glyph');
      rec.target = t;
      if (rec.color !== t.color) {
        if (rec.slot.kind === 'chip') rec.el.style.backgroundColor = t.color;
        else rec.el.style.color = t.color;
        rec.color = t.color;
      }
      // L1: the opposite-colour halo is what keeps the word readable when the
      // frame luminance sits right at the flip threshold.
      if (rec.slot.kind === 'glyph' && t.halo && rec.halo !== t.halo) {
        rec.el.style.textShadow = t.halo;
        rec.halo = t.halo;
      }
    } else if (rec.target.visible) {
      rec.target = { ...rec.target, visible: false, opacity: 0 };
    }
  }
  countVisible();
}

function applyTextTargets(layout, snap) {
  const constraint = textConstraintBox();
  for (const c of layout.components) {
    const rec = textRecs.get(c.role);
    if (!rec) continue;
    // L2: a hidden group keeps its DOM node but paints nothing and stops
    // interpolating; it comes back on the same solve it is re-enabled.
    if (c.hidden) {
      rec.target = null;
      if (rec.el.style.display !== 'none') rec.el.style.display = 'none';
      continue;
    }
    if (rec.el.style.display === 'none') rec.el.style.display = '';
    rec.comp = c;
    // A preset switch / mode switch / static freeze snaps: the hard constraint
    // must hold at every rendered frame, and the rate limiter would slide the
    // box across the presenter for up to two seconds.
    if (snap || !rec.target) {
      rec.target = { x: c.x, y: c.y };
      if (snap) rec.cur = { x: c.x, y: c.y };
      continue;
    }
    // Later solves are rate-limited like the figure components.
    const prev = { ...rec.target, visible: true };
    const next = limitTarget(prev, { visible: true, x: c.x, y: c.y }, 'text');
    bumpTargetJump(prev, next, 'text');
    // Hard-constraint guard: the rate limiter can place an intermediate target
    // inside the 24 px band even though the solver's own target is legal. In
    // that case the legal target wins; we never interpolate through the person.
    const w = c.w ?? rec.comp.w;
    const h = c.h ?? rec.comp.h;
    const limited = { x: next.x, y: next.y, w, h };
    const solved = { x: c.x, y: c.y, w, h };
    if (constraint) {
      const limitedClear = rectClearance(limited, constraint);
      const solvedClear = rectClearance(solved, constraint);
      // If interpolation would enter the band while the solver's own target is
      // better (legal, or at least less-overlapping in a degraded mode), use
      // the solver target. Never silently interpolate through the person.
      if (limitedClear < PRESET_MARGIN - 0.01 && solvedClear > limitedClear + 0.01) {
        rec.target = { x: c.x, y: c.y };
        state.textGuardSnaps += 1;
      } else {
        rec.target = { x: next.x, y: next.y };
      }
    } else {
      rec.target = { x: next.x, y: next.y };
    }
  }
}

/**
 * Rate-limit the solve target itself. The mask is quantised to a 192x256 grid
 * and the subject bbox can jump when a few dozen fringe cells flip; without
 * this, one noisy solve hands every glyph a target hundreds of px away and the
 * EMA then spends ~10 frames sliding there. Capping the target at 5%W per solve
 * keeps the motion bounded while still tracking a fast walk (5%W * 6Hz = 324
 * px/s).
 */
function limitTarget(prev, next, kind) {
  if (!prev || !prev.visible || !next || !next.visible) return next;
  const ax = kind === 'bar' ? prev.cx : prev.x;
  const ay = kind === 'bar' ? prev.cy : prev.y;
  const bx = kind === 'bar' ? next.cx : next.x;
  const by = kind === 'bar' ? next.cy : next.y;
  if (ax === undefined || bx === undefined) return next;
  const dx = bx - ax;
  const dy = by - ay;
  const mag = Math.hypot(dx, dy);
  if (mag <= MAX_TARGET_STEP) return next;
  const s = MAX_TARGET_STEP / mag;
  return kind === 'bar'
    ? { ...next, cx: round(ax + dx * s, 2), cy: round(ay + dy * s, 2) }
    : { ...next, x: round(ax + dx * s, 2), y: round(ay + dy * s, 2) };
}

function bumpTargetJump(prev, next, kind) {
  if (!prev || !prev.visible || !next || !next.visible) return;
  const ax = kind === 'bar' ? prev.cx : prev.x;
  const ay = kind === 'bar' ? prev.cy : prev.y;
  const bx = kind === 'bar' ? next.cx : next.x;
  const by = kind === 'bar' ? next.cy : next.y;
  if (ax === undefined || bx === undefined) return;
  const d = Math.hypot(bx - ax, by - ay);
  if (d > state.maxTargetStepPx) {
    state.maxTargetStepPx = round(d, 2);
    state.maxTargetStepFrac = round(d / W, 4);
  }
}

function countVisible() {
  let bars = 0;
  let glyphs = 0;
  let texts = 0;
  for (const r of barRecs) if (r.cur.opacity > 0.05) bars++;
  for (const r of glyphRecs) if (r.cur.opacity > 0.05) glyphs++;
  for (const r of textRecs.values()) if (r.el.style.display !== 'none') texts++;
  state.visibleBars = bars;
  state.visibleGlyphs = glyphs;
  state.visibleTexts = texts;
}

/* ------------------------------------------------------------------ */
/* render (30 fps+): EMA toward the 6 Hz targets, transform only       */
/* ------------------------------------------------------------------ */

function renderFrame(now) {
  const dt = lastRenderAt ? clamp(now - lastRenderAt, 1, 64) : BASE_FRAME_MS;
  lastRenderAt = now;
  // Frame-rate independent EMA: alpha 0.3 at 30 fps, shorter at 60 fps.
  const k = 1 - Math.pow(1 - EMA_ALPHA_30FPS, dt / BASE_FRAME_MS);
  let step = 0;
  step = Math.max(step, stepBars(k));
  step = Math.max(step, stepGlyphs(k));
  step = Math.max(step, stepTexts(k));
  if (step > 0) {
    if (step > state.maxStepPx) {
      state.maxStepPx = round(step, 2);
      state.maxStepFrac = round(step / W, 4);
    }
  }
  countVisible();
}

function stepBars(k) {
  const rowH = figureSlots.rowH;
  let maxStep = 0;
  for (const rec of barRecs) {
    const t = rec.target;
    const c = rec.cur;
    if (!t || (!t.visible && c.opacity < 0.01)) continue;
    if (t.visible && c.opacity < 0.01) {
      // First appearance: snap geometry so a component cannot fly across the
      // canvas when the subject enters a new row.
      c.cx = t.cx;
      c.cy = t.cy;
      c.sx = t.sx;
      c.sy = t.sy;
      c.rot = t.rot;
    }
    let dx = (t.cx - c.cx) * k;
    let dy = (t.cy - c.cy) * k;
    const mag = Math.hypot(dx, dy);
    if (mag > MAX_STEP) {
      dx *= MAX_STEP / mag;
      dy *= MAX_STEP / mag;
    }
    // maxStepFrac must be the displacement the viewer actually sees, i.e.
    // after the clamp. Recording the pre-clamp approach would make the jitter
    // criterion mechanically fail on legitimate target jumps.
    const actual = Math.hypot(dx, dy);
    c.cx += dx;
    c.cy += dy;
    c.sx += (t.sx - c.sx) * k;
    c.sy += ((t.sy ?? 1) - c.sy) * k;
    c.rot += (t.rot - c.rot) * k;
    c.opacity += ((t.visible ? t.opacity : 0) - c.opacity) * k;
    if (actual > maxStep) maxStep = actual;
    writeBar(rec, rowH);
  }
  return maxStep;
}

/**
 * Write one component's style, skipping anything whose serialised value did not
 * change. In steady state (subject still, EMA converged) this removes almost
 * every style write from the frame loop: a CSSOM write costs a recalc-style on
 * the main thread even when the value is identical, and 300+ of them per frame
 * was the second-largest frame cost after segmentation.
 */
function writeBar(rec, rowH) {
  const c = rec.cur;
  const el = rec.el;
  if (ANIM === 'layout') {
    const w = W * c.sx;
    const h = rowH * c.sy;
    setStyle(el, 'left', `${(c.cx - w / 2).toFixed(2)}px`);
    setStyle(el, 'top', `${(c.cy - h / 2).toFixed(2)}px`);
    setStyle(el, 'width', `${w.toFixed(2)}px`);
    setStyle(el, 'height', `${h.toFixed(2)}px`);
  } else {
    setStyle(
      el,
      'transform',
      `translate3d(${(c.cx - W / 2).toFixed(2)}px,${(c.cy - rowH / 2).toFixed(2)}px,0) ` +
        `rotate(${c.rot.toFixed(2)}deg) scale(${c.sx.toFixed(4)},${c.sy.toFixed(4)})`
    );
  }
  setStyle(el, 'opacity', c.opacity > 0.995 ? '1' : c.opacity.toFixed(3));
}

/** Last written value per (element, property), so identical writes are skipped. */
function setStyle(el, prop, value) {
  const cache = el.__w || (el.__w = {});
  if (cache[prop] === value) return;
  cache[prop] = value;
  el.style[prop] = value;
}

function stepGlyphs(k) {
  let maxStep = 0;
  for (const rec of glyphRecs) {
    const t = rec.target;
    const c = rec.cur;
    if (!t || (!t.visible && c.opacity < 0.01)) continue;
    if (t.visible && c.opacity < 0.01) {
      c.x = t.x;
      c.y = t.y;
      c.scale = t.scale;
      c.rot = t.rot;
    }
    let dx = (t.x - c.x) * k;
    let dy = (t.y - c.y) * k;
    const mag = Math.hypot(dx, dy);
    if (mag > MAX_STEP) {
      dx *= MAX_STEP / mag;
      dy *= MAX_STEP / mag;
    }
    const actual = Math.hypot(dx, dy);
    c.x += dx;
    c.y += dy;
    c.scale += (t.scale - c.scale) * k;
    c.rot += (t.rot - c.rot) * k;
    c.opacity += ((t.visible ? t.opacity : 0) - c.opacity) * k;
    if (actual > maxStep) maxStep = actual;
    writeGlyph(rec);
  }
  return maxStep;
}

function writeGlyph(rec) {
  const c = rec.cur;
  const el = rec.el;
  const base = rec.slot.base;
  if (ANIM === 'layout') {
    const size = base * c.scale;
    setStyle(el, 'left', `${(c.x - size / 2).toFixed(2)}px`);
    setStyle(el, 'top', `${(c.y - size / 2).toFixed(2)}px`);
    setStyle(el, 'width', `${size.toFixed(2)}px`);
    setStyle(el, 'height', `${size.toFixed(2)}px`);
  } else {
    setStyle(
      el,
      'transform',
      `translate3d(${(c.x - base / 2).toFixed(2)}px,${(c.y - base / 2).toFixed(2)}px,0) ` +
        `rotate(${c.rot.toFixed(2)}deg) scale(${c.scale.toFixed(4)})`
    );
  }
  setStyle(el, 'opacity', c.opacity > 0.995 ? '1' : c.opacity.toFixed(3));
}

function stepTexts(k) {
  let maxStep = 0;
  const guardBox = textConstraintBox();
  for (const rec of textRecs.values()) {
    const t = rec.target;
    if (!t) continue;
    const c = rec.cur;
    let dx = (t.x - c.x) * k;
    let dy = (t.y - c.y) * k;
    const mag = Math.hypot(dx, dy);
    if (mag > MAX_STEP) {
      dx *= MAX_STEP / mag;
      dy *= MAX_STEP / mag;
    }
    let nx = c.x + dx;
    let ny = c.y + dy;
    // Per-frame hard-constraint guard: the solver may have chosen a legal
    // target but the EMA path can still cross the 24 px band. Never leave a
    // legal position for an illegal one; if the current position is already
    // degraded, move to the least-bad target instead of interpolating through
    // something worse.
    if (guardBox && rec.comp) {
      const w = rec.comp.w;
      const h = rec.comp.h;
      const curClear = rectClearance({ x: c.x, y: c.y, w, h }, guardBox);
      const nextClear = rectClearance({ x: nx, y: ny, w, h }, guardBox);
      if (nextClear < PRESET_MARGIN - 0.01) {
        const targetClear = rectClearance({ x: t.x, y: t.y, w, h }, guardBox);
        if (curClear >= PRESET_MARGIN - 0.01) {
          if (targetClear >= PRESET_MARGIN - 0.01) {
            nx = t.x;
            ny = t.y;
            state.textGuardSnaps += 1;
          } else {
            // No legal destination yet (degraded): freeze rather than cross.
            nx = c.x;
            ny = c.y;
          }
        } else if (targetClear > nextClear + 0.01) {
          nx = t.x;
          ny = t.y;
          state.textGuardSnaps += 1;
        }
      }
    }
    const actual = Math.hypot(nx - c.x, ny - c.y);
    c.x = nx;
    c.y = ny;
    if (actual > maxStep) maxStep = actual;
    if (ANIM === 'layout') {
      setStyle(rec.el, 'left', `${c.x.toFixed(2)}px`);
      setStyle(rec.el, 'top', `${c.y.toFixed(2)}px`);
    } else {
      setStyle(rec.el, 'transform', `translate3d(${c.x.toFixed(2)}px,${c.y.toFixed(2)}px,0)`);
    }
  }
  return maxStep;
}

/** Write the current targets once, without interpolation (boot / screenshots). */
function renderSnap() {
  lastRenderAt = 0;
  for (const rec of barRecs) {
    const t = rec.target;
    if (!t) continue;
    if (t.visible) {
      rec.cur = { cx: t.cx, cy: t.cy, sx: t.sx, sy: t.sy, rot: t.rot, opacity: t.opacity };
    }
    writeBar(rec, figureSlots.rowH);
  }
  for (const rec of glyphRecs) {
    const t = rec.target;
    if (!t) continue;
    if (t.visible) {
      rec.cur = { x: t.x, y: t.y, scale: t.scale, rot: t.rot, opacity: t.opacity };
    }
    writeGlyph(rec);
  }
  for (const rec of textRecs.values()) {
    if (!rec.target) continue;
    rec.cur = { x: rec.target.x, y: rec.target.y };
    stepTexts(1);
  }
  countVisible();
}

/* ------------------------------------------------------------------ */
/* telemetry                                                           */
/* ------------------------------------------------------------------ */

function trackFrame(now) {
  state.frames++;
  if (state.ready) {
    state.modeRenderFrames[mode] = (state.modeRenderFrames[mode] || 0) + 1;
  }
  if (lastFrameAt) {
    const dt = now - lastFrameAt;
    frameTimes.push(dt);
    if (frameTimes.length > 900) frameTimes.shift();
    if (frameTimes.length > 20 && state.frames % 10 === 0) {
      const sorted = frameTimes.slice().sort((a, b) => a - b);
      const n = sorted.length;
      const avg = frameTimes.reduce((s, v) => s + v, 0) / n;
      const p50 = sorted[Math.floor(n * 0.5)];
      const p95 = sorted[Math.floor(n * 0.95)];
      state.frameMsAvg = round(avg, 2);
      state.frameMsP50 = round(p50, 2);
      state.frameMsP95 = round(p95, 2);
      state.frameMsMax = round(sorted[n - 1], 2);
      state.frameSamples = n;
      state.fps = round(1000 / avg, 1);
      state.droppedFrames = frameTimes.filter((v) => v > p50 * 1.5).length;
      state.longFrames = frameTimes.filter((v) => v > 33.34).length;
    }
  }
  lastFrameAt = now;
  state.lastFrameAt = round(now, 1);
  state.readyState = video.readyState;
  if (DEBUG_MODE && now - debugHudAt >= 250) {
    debugHudAt = now;
    refreshHud(true);
  }
  if (state.error && live.dataset.state !== 'error') {
    live.textContent = 'ERROR';
    live.dataset.state = 'error';
    refreshHud(true);
  }
}

/** HUD numbers are refreshed on demand — never from the frame loop. A text
 *  write costs a layout; the collage render loop deliberately owns zero. */
function refreshHud(force) {
  if (!force) return;
  const now = performance.now();
  if (now - hudAt < 200) return;
  hudAt = now;
  const set = (id, text) => {
    const el = $(id);
    if (el) el.textContent = text;
  };
  set('rt-cam', state.videoSize || '—');
  set('rt-seg', state.maskSize ? `${state.maskSize} · ${state.segmentMs.toFixed(1)}ms` : '—');
  set('rt-solve', state.solves ? `${state.solveMs.toFixed(0)}ms · fig ${state.figureMs.toFixed(0)}` : '—');
  set('rt-fps', state.fps ? (DEBUG_MODE ? `${state.fps.toFixed(1)} fps · p95 ${state.frameMsP95.toFixed(1)}ms` : `${state.fps.toFixed(0)} fps`) : '—');
  set(
    'rt-preset',
    `${state.preset.id} ${state.preset.name}${state.textLevel ? ` · 缩字 ${state.textLevel}` : ''}${
      state.textForced ? ' · 降级' : ''
    }${STATIC ? (state.staticFrozen ? ' · 已冻结' : ' · 待冻结') : ''}`
  );
  set('rt-mode', modeHudText());
}

/**
 * ?debug=mode: current mode, consecutive candidate frames, this solve's
 * degraded flag and the monotonic switch/degraded counters. Without the flag
 * only the mode name and auto/lock state are shown, so the HUD stays legible.
 */
function modeHudText() {
  const m = MODES[mode] || MODES.center;
  let s = DEBUG_MODE ? `${m.name} · ${autoMode ? '自动' : `锁定 ${manualPreset}`}` : `${m.name}`;
  if (!DEBUG_MODE) {
    // L2: degradation must also be visible without ?debug=mode.
    const d0 = state.diagnostics && state.diagnostics.text;
    if (d0 && (d0.hidden.length || d0.titleScale !== 1)) {
      s += ` · 藏 ${d0.hidden.join('/') || '-'}${d0.titleScale !== 1 ? ` · 标题×${d0.titleScale}` : ''}`;
    }
    return s;
  }
  if (modeCandidate !== mode) {
    s += ` · 待切 ${(MODES[modeCandidate] || {}).name || modeCandidate} n=${modeCandidateFrames}/${MODE_CONFIRM_FRAMES}`;
  } else {
    s += ` · 连续 ${modeCandidateFrames}`;
  }
  s += ` · ${state.modeDegraded ? 'degraded' : 'ok'}`;
  s += ` · 切换=${state.modeSwitches}`;
  s += ` · Σdegraded=${state.modeDegradedSolves}`;
  if (state.textGuardSnaps) s += ` · guard=${state.textGuardSnaps}`;
  // L2: degradation must be inspectable from the HUD.
  const d = state.diagnostics && state.diagnostics.text;
  if (d && (d.hidden.length || d.titleScale !== 1)) {
    s += ` · 藏=${d.hidden.join('/') || '-'} · 标题×${d.titleScale}`;
  } else if (d && d.forced && d.forced.length) {
    s += ` · 未合规=${d.forced.join('/')}`;
  }
  return s;
}

/* ------------------------------------------------------------------ */
/* test / evidence hooks (not used by the render loop)                 */
/* ------------------------------------------------------------------ */

state.resetMetrics = () => {
  state.frames = 0;
  state.segments = 0;
  state.solves = 0;
  state.fps = 0;
  state.frameMsAvg = 0;
  state.frameMsP50 = 0;
  state.frameMsP95 = 0;
  state.frameMsMax = 0;
  state.frameSamples = 0;
  state.droppedFrames = 0;
  state.longFrames = 0;
  state.renderMs = 0;
  state.renderMsMax = 0;
  state.solveMs = 0;
  state.solveMsMax = 0;
  state.textMs = 0;
  state.segmentMsMax = 0;
  state.maxStepPx = 0;
  state.maxStepFrac = 0;
  state.maxTargetStepPx = 0;
  state.maxTargetStepFrac = 0;
  state.modeSwitches = 0;
  state.modeCounts = Object.fromEntries(Object.keys(MODES).map((id) => [id, 0]));
  state.modeRenderFrames = Object.fromEntries(Object.keys(MODES).map((id) => [id, 0]));
  state.modeSwitchLog = [];
  state.modeDegraded = false;
  state.modeDegradedSolves = 0;
  state.modeDegradedGroups = 0;
  state.textGuardSnaps = 0;
  // The shrink-level release timer is measured in solves; resetting solves
  // without resetting this stamp made the timer look "already expired" after
  // resetMetrics(). Keep the two in sync.
  textLevelAt = state.solves;
  frameTimes = [];
  lastFrameAt = 0;
  lastRenderAt = 0;
  return true;
};

state.frameDeltas = () => frameTimes.slice();

/** Switch preset programmatically (the keyboard handler calls this). */
state.setPreset = (id) => setPreset(id);

/** Release / re-apply the manual lock (keyboard 0 / `?preset=auto`). */
state.setAutoMode = (enabled = true) => setAutoMode(enabled);

/** Read the mode state without touching the DOM. */
state.modeState = () => ({
  mode: MODES[mode],
  preset: PRESETS[preset],
  auto: autoMode,
  manualPreset,
  candidate: MODES[modeCandidate] || modeCandidate,
  candidateFrames: modeCandidateFrames,
  confirmFrames: MODE_CONFIRM_FRAMES,
  initialized: modeInitialized,
  switches: state.modeSwitches,
  counts: { ...state.modeCounts },
  renderFrames: { ...state.modeRenderFrames },
  switchLog: state.modeSwitchLog.slice(),
  degraded: state.modeDegraded,
  degradedSolves: state.modeDegradedSolves,
  degradedGroups: state.modeDegradedGroups,
  guardSnaps: state.textGuardSnaps,
});

/**
 * Everything the preset screenshots need, without re-reading the DOM: the
 * constraint box actually used, the preset/level, and the copy that was typeset.
 * The acceptance script still reads getBoundingClientRect for the painted rect.
 */
state.textState = () => ({
  preset: PRESETS[preset],
  presetInvalid: state.presetInvalid,
  mode: MODES[mode],
  auto: autoMode,
  manualPreset,
  modeSwitches: state.modeSwitches,
  degraded: state.modeDegraded,
  degradedSolves: state.modeDegradedSolves,
  level: textLevel,
  figureBox: state.maskBBox,
  figureBoxRaw: state.maskBBoxRaw,
  constraintBox: textConstraintBox(),
  forced: state.textForced,
  violations: state.textViolations,
  minClearance: state.textMinClearance,
  copy: state.textCopy,
  static: STATIC,
  staticFrozen: state.staticFrozen,
  hidden: [...textHidden],
  titleScale: textTitleScale,
  diagnostics: state.diagnostics.text,
  texts: [...textRecs.entries()]
    .filter(([, rec]) => rec.el.style.display !== 'none')
    .map(([role, rec]) => ({
      role,
      x: round(rec.cur.x, 2),
      y: round(rec.cur.y, 2),
      w: rec.comp.w,
      h: rec.comp.h,
      lines: rec.comp.lines ? rec.comp.lines.length : 0,
    })),
});

/**
 * Converge the renderer to the current targets without a new solve. Used by
 * the acceptance harness after it freezes: `coverage()` then measures "do the
 * targets land on the silhouette" instead of "how far behind is the EMA".
 * The lag itself is measured separately (pre-settle vs post-settle snapshot).
 */
/**
 * Re-run the figure solver against the *current* boundary and settle. The
 * acceptance harness calls this after freezing so `coverage()` answers "does
 * the algorithm map this mask onto components" instead of "how far behind is
 * the 6 Hz solve". Tracking lag is measured separately (pre/post settle).
 * `freshBox` uses the current mask bbox instead of the smoothed one.
 */
state.resolveNow = () => {
  if (!figureSlots || !boundary) return false;
  // Bypass the per-solve rate limiter: this hook is for measurement, not for
  // the live loop. Marking the previous targets hidden makes applyFigureTargets
  // take the fresh solve verbatim.
  for (const rec of barRecs) rec.target = { ...rec.target, visible: false };
  for (const rec of glyphRecs) rec.target = { ...rec.target, visible: false };
  const fig = solveFigure(boundary, figureSlots, { canvas: CANVAS, colorAt: null, prevBox: null });
  figureBox = fig.box;
  applyFigureTargets(fig);
  state.maskBBox = figureBox
    ? { x: round(figureBox.x, 1), y: round(figureBox.y, 1), w: round(figureBox.w, 1), h: round(figureBox.h, 1) }
    : null;
  state.maskCentroid = maskCentroid();
  return true;
};

/**
 * Test-only geometry probe: force the classifier/solver to a supplied
 * figureBox without touching the camera. The mode hysteresis still runs
 * (call with {force:true} to accept the candidate immediately), so this
 * exercises the real auto path and the real placePreset/DOM code. Used by
 * scripts/verify-modes.mjs after state.freeze(true).
 */
state.probeMode = (box, { force = false } = {}) => {
  if (!measure || !figureSlots) return null;
  if (box) {
    figureBox = { x: Number(box.x), y: Number(box.y), w: Number(box.w), h: Number(box.h) };
    state.maskBBox = {
      x: round(figureBox.x, 1),
      y: round(figureBox.y, 1),
      w: round(figureBox.w, 1),
      h: round(figureBox.h, 1),
    };
  } else {
    figureBox = null;
    state.maskBBox = null;
  }
  figureRawBox = null;
  state.maskBBoxRaw = null;
  if (force) {
    modeInitialized = false;
    modeCandidate = mode;
    modeCandidateFrames = 0;
  }
  const switched = updateAutoMode(performance.now());
  if (box) state.modeCounts[mode] = (state.modeCounts[mode] || 0) + 1;
  const layout = solveTextPreset();
  applyTextTargets(layout, true);
  renderSnap();
  state.solves++;
  if (switched) fadeTextSwap();
  hudAt = 0;
  refreshHud(true);
  return state.textState();
};

state.settle = (steps = 40) => {
  for (let i = 0; i < steps; i++) {
    stepBars(0.5);
    stepGlyphs(0.5);
    stepTexts(0.5);
  }
  countVisible();
  return steps;
};

state.freeze = (v = true) => {
  paused = !!v;
  state.paused = paused;
  if (!paused) lastRenderAt = 0;
  return paused;
};

state.snapshot = () => {
  const bars = [];
  for (const rec of barRecs) {
    if (rec.cur.opacity <= 0.05) continue;
    bars.push({
      id: rec.slot.id,
      x: round(rec.cur.cx, 1),
      y: round(rec.cur.cy, 1),
      w: round(W * rec.cur.sx, 1),
      rot: round(rec.cur.rot, 1),
      opacity: round(rec.cur.opacity, 2),
    });
  }
  const glyphs = [];
  for (const rec of glyphRecs) {
    if (rec.cur.opacity <= 0.05) continue;
    glyphs.push({
      id: rec.slot.id,
      kind: rec.slot.kind,
      x: round(rec.cur.x, 1),
      y: round(rec.cur.y, 1),
      scale: round(rec.cur.scale, 2),
      rot: round(rec.cur.rot, 1),
      opacity: round(rec.cur.opacity, 2),
    });
  }
  const texts = [];
  for (const [role, rec] of textRecs) {
    if (rec.el.style.display === 'none') continue; // L2 hidden group
    texts.push({ role, x: round(rec.cur.x, 1), y: round(rec.cur.y, 1) });
  }
  const pts = [...bars, ...glyphs];
  const mean = pts.length
    ? {
        x: round(pts.reduce((s, p) => s + p.x, 0) / pts.length, 1),
        y: round(pts.reduce((s, p) => s + p.y, 0) / pts.length, 1),
      }
    : null;
  return {
    t: round(performance.now(), 1),
    maskCentroid: state.maskCentroid,
    maskBBox: state.maskBBox,
    maskCoverage: state.maskCoverage,
    counts: { bars: bars.length, glyphs: glyphs.length, texts: texts.length, total: pts.length },
    mean,
    bars,
    glyphs,
    texts,
  };
};

/**
 * Fraction of occupied mask cells covered by at least one visible component,
 * plus the intersection-over-union of "mask occupied" and "component covered".
 * This is the quantitative version of "the components form the person":
 * 0.9+ means the collage really is on the silhouette, not near it.
 *
 * It reads getBoundingClientRect(), which forces one layout — that is why the
 * render loop never calls it and the acceptance harness calls it only after the
 * 10 s layout window has been measured.
 */
state.coverage = () => {
  const sRect = stage.getBoundingClientRect();
  const s = sRect.width / W || 1;
  const rects = [];
  const collect = (el, opacity) => {
    if (opacity <= 0.05) return;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return;
    rects.push({
      x: (r.left - sRect.left) / s,
      y: (r.top - sRect.top) / s,
      w: r.width / s,
      h: r.height / s,
    });
  };
  for (const rec of barRecs) collect(rec.el, rec.cur.opacity);
  for (const rec of glyphRecs) collect(rec.el, rec.cur.opacity);
  for (const rec of textRecs.values()) rects.push({ x: rec.cur.x, y: rec.cur.y, w: rec.comp.w, h: rec.comp.h, text: true });

  const gw = boundary.w;
  const gh = boundary.h;
  const covered = new Uint8Array(gw * gh);
  const view = boundary.view;
  for (const r of rects) {
    if (r.text) continue; // text is allowed outside the silhouette; only collage counts
    const x0 = clamp(Math.floor(((r.x - view.x) / view.w) * gw), 0, gw);
    const x1 = clamp(Math.ceil(((r.x + r.w - view.x) / view.w) * gw), 0, gw);
    const y0 = clamp(Math.floor(((r.y - view.y) / view.h) * gh), 0, gh);
    const y1 = clamp(Math.ceil(((r.y + r.h - view.y) / view.h) * gh), 0, gh);
    for (let y = y0; y < y1; y++) {
      const base = y * gw;
      for (let x = x0; x < x1; x++) covered[base + x] = 1;
    }
  }
  let occupied = 0;
  let both = 0;
  let coverCells = 0;
  for (let i = 0; i < gw * gh; i++) {
    const occ = boundary.alpha[i] >= 128;
    if (occ) occupied++;
    if (covered[i]) coverCells++;
    if (occ && covered[i]) both++;
  }
  const iou = occupied + coverCells - both > 0 ? both / (occupied + coverCells - both) : 0;
  return {
    occupiedCells: occupied,
    coveredCells: coverCells,
    coveredOccupied: both,
    ratio: occupied ? round(both / occupied, 3) : 0,
    iou: round(iou, 3),
    componentRects: rects.filter((r) => !r.text).length,
    textRects: rects.filter((r) => r.text).length,
  };
};

/**
 * Text rendering of the current mask, for logs and for humans who cannot open
 * the PNG. Not used by the page itself.
 */
state.maskAscii = (cols = 48) => {
  const rows = Math.max(1, Math.round((cols * H) / W / 2)); // 2:1 terminal cells
  const out = [];
  for (let ry = 0; ry < rows; ry++) {
    let line = '';
    for (let rx = 0; rx < cols; rx++) {
      const x = ((rx + 0.5) / cols) * W;
      const y = ((ry + 0.5) / rows) * H;
      const occ = boundary.occupancyAt(x, y);
      line += occ > 0.5 ? '#' : occ > 0.1 ? '+' : '.';
    }
    out.push(line);
  }
  return out.join('\n');
};

state.domCounts = () => ({
  ...state.dom,
  queryBars: document.querySelectorAll('.cf-bar').length,
  queryGlyphs: document.querySelectorAll('.cf-glyph').length,
  queryChips: document.querySelectorAll('.cf-chip').length,
  queryTexts: document.querySelectorAll('.rt-text').length,
  queryComponents: document.querySelectorAll('[data-component]').length,
  stageElements: stage.querySelectorAll('*').length,
});

/* ------------------------------------------------------------------ */
/* utils                                                               */
/* ------------------------------------------------------------------ */

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * AABB clearance: positive = separation distance, negative = overlap depth.
 * Mirrors the helper in textpresets.mjs (kept local so the render loop does not
 * import a new symbol every frame).
 */
function rectClearance(a, b) {
  if (!a || !b) return Infinity;
  const dx = Math.max(b.x - (a.x + a.w), a.x - (b.x + b.w));
  const dy = Math.max(b.y - (a.y + a.h), a.y - (b.y + b.h));
  return Math.max(dx, dy);
}

function clampInt(v, lo, hi, fallback) {
  if (!Number.isFinite(v)) return fallback ?? lo;
  return Math.min(hi, Math.max(lo, Math.round(v)));
}

function round(v, n = 2) {
  const p = 10 ** n;
  return Math.round(v * p) / p;
}
