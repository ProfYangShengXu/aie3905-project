/**
 * textmodes.mjs — figure-coverage modes for the realtime text layer.
 *
 * The five text presets (textpresets.mjs) answer "where can this group go".
 * This module answers "which of the five layouts should be active right now",
 * from the geometry of `figureBox` inside the 1080x1620 canvas.
 *
 * Five modes, one preset each:
 *
 *   centre    bbox horizontally centred, ordinary size       -> P5 four corners
 *   left      bbox centre clearly left of the canvas centre  -> P3 right rail
 *   right     bbox centre clearly right of the canvas centre -> P2 left rail
 *   close     bbox covers a large part of the frame          -> P4 bottom stack
 *   farLow    bbox small and its centre below the mid-line    -> P1 top stack
 *
 * Why those pairings: the layout should sit on the *opposite* side of the
 * subject. A person on the left leaves the right rail free (P3); a person on
 * the right leaves the left rail free (P2). A centred person leaves the four
 * corners free (P5). A person low in the frame leaves the top band free (P1).
 * A close-up has no truly free band; P4 (bottom stack, one fewer forced group
 * in the measured close-up boxes) is the least-bad of the five.
 *
 * Hysteresis: pure classification is a pair of thresholds; switching on it
 * every solve would flicker when the subject hovers on a boundary. Two
 * independent mechanisms stop that:
 *
 *   1. enter/exit bands (a Schmitt trigger) — e.g. a centre subject becomes
 *      "right" at cx > 0.55W, but a right subject only returns to centre at
 *      cx < 0.53W. Slow drift across a threshold therefore does nothing.
 *   2. a candidate must be observed for MODE_CONFIRM_FRAMES consecutive
 *      *solves* before it is accepted (the caller owns the counter).
 *
 * Both are deterministic and testable without a browser (see
 * scripts/mode-solver-test.mjs).
 *
 * Coordinates are canvas pixels, exactly like figureBox.
 */

export const MODE_IDS = Object.freeze(['center', 'left', 'right', 'close', 'farLow']);

/**
 * Consecutive solve frames a candidate must win before it replaces the current
 * mode. The page solves at 6 Hz, so six frames is about one second — long
 * enough that a segmentation wobble cannot move the text, short enough that a
 * deliberate walk to the side still feels responsive.
 */
export const MODE_CONFIRM_FRAMES = 6;

/**
 * Thresholds, in fractions of the canvas.
 *
 * The `*_ENTER` value is used when the mode is not active, `*_EXIT` when it
 * is. They are deliberately asymmetric (Schmitt trigger), not two copies of
 * the same number. Values were picked from the measured fixture bbox range
 * (area 0.18-0.27, hf 0.42-0.60, cx 0.58-0.59) plus the expected half-body /
 * far-away ranges; scripts/mode-solver-test.mjs sweeps them.
 */
export const MODE_THRESHOLDS = Object.freeze({
  /** A bbox this large is a half-body / close-up shot. */
  closeAreaEnter: 0.42,
  closeAreaExit: 0.38,
  /** A bbox this tall is a half-body / close-up shot even if narrow. */
  closeHeightEnter: 0.74,
  closeHeightExit: 0.70,
  /** A small bbox whose centre sits below the mid-line is "far / low". */
  farAreaEnter: 0.1,
  farAreaExit: 0.13,
  farCenterYEnter: 0.6,
  farCenterYExit: 0.56,
  /** Horizontal dead zone: ±5% of the canvas width, 2% of hysteresis. */
  leftCenterEnter: 0.45,
  leftCenterExit: 0.47,
  rightCenterEnter: 0.55,
  rightCenterExit: 0.53,
});

/**
 * One record per mode. `preset` is the textpresets.mjs layout it owns; the
 * preset ids and mode ids are in bijection, which is what lets keyboard 1-5
 * both select a layout and lock the matching mode.
 */
export const MODES = Object.freeze({
  center: {
    id: 'center',
    name: '中间站定',
    preset: 'P5',
    desc: '人像居中、占比中等：文字分占四角',
  },
  left: {
    id: 'left',
    name: '偏左',
    preset: 'P3',
    desc: '人像重心偏左：文字走右轨',
  },
  right: {
    id: 'right',
    name: '偏右',
    preset: 'P2',
    desc: '人像重心偏右：文字走左轨',
  },
  close: {
    id: 'close',
    name: '近景占满',
    preset: 'P4',
    desc: '半身 / 特写，画面大部分被占：文字贴下边向上堆叠',
  },
  farLow: {
    id: 'farLow',
    name: '远/偏下',
    preset: 'P1',
    desc: '人像小、重心偏下：文字贴上边',
  },
});

export const PRESET_TO_MODE = Object.freeze(
  Object.fromEntries(Object.values(MODES).map((m) => [m.preset, m.id])),
);

export function modeForPreset(preset) {
  return PRESET_TO_MODE[String(preset || '').toUpperCase()] || 'center';
}

export function presetForMode(modeId) {
  return (MODES[modeId] || MODES.center).preset;
}

/**
 * Geometric metrics of a bbox, all normalised to the canvas.
 *
 * The bbox itself can leave the canvas (the segmentation crop is wider than
 * the 2:3 poster, so a subject at the edge produces x < 0 or x + w > W). Using
 * the raw box would count off-canvas pixels as subject area and call a
 * half-out-of-frame person a close-up, so everything is measured on the
 * *visible intersection* and cx/cy are clamped to [0, 1].
 *
 * Returns null for a missing/degenerate/fully off-canvas box so the caller can
 * keep the current mode instead of classifying the boot-time zero boundary.
 */
export function boxMetrics(box, canvas) {
  if (!box || !(box.w > 0) || !(box.h > 0)) return null;
  if (!(canvas && canvas.w > 0 && canvas.h > 0)) return null;
  const x0 = Math.max(0, Math.min(canvas.w, box.x));
  const y0 = Math.max(0, Math.min(canvas.h, box.y));
  const x1 = Math.max(0, Math.min(canvas.w, box.x + box.w));
  const y1 = Math.max(0, Math.min(canvas.h, box.y + box.h));
  const vw = x1 - x0;
  const vh = y1 - y0;
  if (!(vw > 0) || !(vh > 0)) return null;
  return {
    cx: Math.max(0, Math.min(1, (x0 + x1) / 2 / canvas.w)),
    cy: Math.max(0, Math.min(1, (y0 + y1) / 2 / canvas.h)),
    wf: vw / canvas.w,
    hf: vh / canvas.h,
    area: (vw * vh) / (canvas.w * canvas.h),
  };
}

/**
 * Classify one bbox. `current` only affects the enter/exit bands; pass null
 * (or omit it) for a stateless classification that uses the enter thresholds.
 *
 * Priority is close > farLow > left/right > center. A close-up that is also
 * off-centre must be treated as a close-up: the side rails are covered by the
 * body too, so a side layout would not help.
 */
export function classifyMode(box, { canvas, current = null, thresholds = MODE_THRESHOLDS } = {}) {
  const m = boxMetrics(box, canvas);
  if (!m) return current || 'center';

  // 1. Close-up. While already close, require the box to fall a little below
  //    the entry threshold before we even consider changing our mind.
  const close =
    current === 'close'
      ? m.area >= thresholds.closeAreaExit || m.hf >= thresholds.closeHeightExit
      : m.area >= thresholds.closeAreaEnter || m.hf >= thresholds.closeHeightEnter;
  if (close) return 'close';

  // 2. Small + low. Same enter/exit asymmetry.
  const far =
    current === 'farLow'
      ? m.area <= thresholds.farAreaExit && m.cy >= thresholds.farCenterYExit
      : m.area <= thresholds.farAreaEnter && m.cy >= thresholds.farCenterYEnter;
  if (far) return 'farLow';

  // 3. Horizontal side. A subject already on one side has to travel past the
  //    *exit* line to become centre; a subject that jumps straight to the
  //    other side is reclassified immediately.
  if (current === 'left') {
    if (m.cx > thresholds.rightCenterEnter) return 'right';
    if (m.cx > thresholds.leftCenterExit) return 'center';
    return 'left';
  }
  if (current === 'right') {
    if (m.cx < thresholds.leftCenterEnter) return 'left';
    if (m.cx < thresholds.rightCenterExit) return 'center';
    return 'right';
  }
  if (m.cx < thresholds.leftCenterEnter) return 'left';
  if (m.cx > thresholds.rightCenterEnter) return 'right';
  return 'center';
}

/**
 * Small helper for tests / callers that keep the candidate counter: returns the
 * next {candidate, frames} pair. The caller still decides *when* to commit
 * (after MODE_CONFIRM_FRAMES), because a mode switch also resets the text
 * layout and must be coordinated with the solver.
 */
export function advanceCandidate(prev, nextMode, confirmFrames = MODE_CONFIRM_FRAMES) {
  if (!prev || prev.mode !== nextMode) return { mode: nextMode, frames: 1, ready: 1 >= confirmFrames };
  const frames = prev.frames + 1;
  return { mode: nextMode, frames, ready: frames >= confirmFrames };
}
