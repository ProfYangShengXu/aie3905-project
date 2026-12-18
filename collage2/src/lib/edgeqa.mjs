/**
 * edgeqa.mjs — the "two black bars" dialogue layer.
 *
 * The poster is a fixed 1080x1620 DOM stage, centred and scaled with a CSS
 * transform (`fitStage`, realtime.js).  On a 1440x~900 window that leaves two
 * pure-black side bars (~420 px each) outside the stage.  This module turns
 * them into a conversation:
 *
 *   left bar  : one short question, typed in character by character
 *   right bar : the audience's answer, typed in at the same rhythm
 *
 * The layout is derived from the *rendered* stage rect, so it follows window
 * resize without touching the collage.  It is intentionally a separate layer
 * in the viewport (not a child of `.rt-stage`): the stage is transform-scaled
 * and `overflow: hidden`, so anything drawn inside it would be clipped and
 * scaled.  Drawing in viewport coordinates keeps the dialogue crisp and makes
 * "never paint over the picture" a one-line rectangle test.
 *
 * Width rule (the hard requirement):
 *   - the question/answer boxes live inside the measured bar with padding, so
 *     their painted width can never exceed the bar;
 *   - font size is derived from the bar's *inner* width (≈9.2 CJK chars per
 *     line), which keeps an 18-character question to two lines at every width;
 *   - below NARROW_BAR the side bars are unusable, so the layer moves to one
 *     strip under the picture and reports `degraded` in the HUD.  `fit()`
 *     reserves that strip's height *before* scaling, so the strip is below the
 *     stage and can never cover the person.
 *
 * Keyboard contract with the rest of the page (realtime.js):
 *   - while `capturing()` is true, the global 1–5 / 0 / d hotkeys are skipped
 *     and the characters go into the answer (realtime.js asks us first);
 *   - Esc leaves input mode; Enter re-enters it while a question is waiting;
 *   - IME (Chinese input) is respected: `isComposing`, keyCode 229 and our own
 *     composition flag all suppress the hotkey path, and `compositionend`
 *     feeds the committed string in.
 *
 * Everything the test harness needs is under `window.__realtime.edgeqa`.
 */

const FADE_MS = 180;
const TYPE_MIN_MS = 40;
const TYPE_MAX_MS = 60;
const OUT_STEP_MS = 30;
const HOLD_MS = 2000; // "停 2 秒" after submit, before fading out
const NEXT_MS = 900; // gap after the fade-out, before the next question
const NARROW_BAR = 180;
const STRIP_H = 92;
const STRIP_GAP = 10;
const FOOT_CLEAR = 40;
const ANSWER_MAX = 24;
const QUESTION_MAX = 18;
//: How many completed rounds are sent with the next question.  The demo is a
//: short conversation, not a chat log: four rounds is enough for the model to
//: "continue" while keeping the prompt (and the prompt token bill) bounded.
//: The server applies the same cap, so a hand-written request cannot grow it.
const HISTORY_ROUNDS = 4;
//: Fixed overlays that share the black bars, kept clear of the dialogue so the
//: HUD brand/stats and the footer stay readable.  Measured from CSS: the HUD is
//: top 22 + two ~18 px rows, the footer sits in the last ~30 px.
const HUD_CLEAR = 76;
const PANEL_BOTTOM_CLEAR = 44;

//: Used when the proxy is absent / off the network / answered with garbage.
//: The layer must never show an empty left bar: a fallback question keeps the
//: demo interactive, and `state.source === 'fallback'` says it was not the model.
const FALLBACK_QUESTIONS = [
  '你身后那扇窗，通向哪里？',
  '你今天为什么站在这里？',
  '你手里拿的是什么？',
  '你刚才在想什么？',
  '你最想把这幅画挂在哪？',
  '如果现在能去一个地方，你去哪？',
];

const REDUCE =
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function randBetween(min, max) {
  return min + Math.round(Math.random() * (max - min));
}

function rectOf(el) {
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, w: r.width, h: r.height, right: r.right, bottom: r.bottom };
}

/**
 * @param {object} opts
 * @param {HTMLElement} opts.stage   the 1080x1620 stage (transform-scaled)
 * @param {HTMLVideoElement} opts.video
 * @param {{w:number,h:number}} opts.canvas  authored stage size (1080x1620)
 */
export function createEdgeQA({ stage, video, canvas }) {
  const root = document.getElementById('rt-qa');
  const leftPanel = document.getElementById('rt-qa-left');
  const rightPanel = document.getElementById('rt-qa-right');
  const qText = document.getElementById('rt-qa-q');
  const aText = document.getElementById('rt-qa-a');
  const placeholder = document.getElementById('rt-qa-ph');
  const sr = document.getElementById('rt-qa-sr');
  const capNo = document.querySelector('.rt-caption--no');
  const label = rightPanel && rightPanel.querySelector('.rt-qa-label');
  if (!root || !leftPanel || !rightPanel || !qText || !aText) {
    console.warn('[edgeqa] markup missing; layer disabled');
    return null;
  }

  // A real (offscreen) editable element is the only reliable way to engage a
  // CJK IME: Windows will not start composition on a bare window keydown.
  const input = document.createElement('textarea');
  input.className = 'rt-qa-input';
  input.setAttribute('aria-label', '输入你的回答');
  input.setAttribute('autocomplete', 'off');
  input.setAttribute('autocapitalize', 'off');
  input.spellcheck = false;
  rightPanel.appendChild(input);
  let committed = '';

  const W = canvas.w;
  const H = canvas.h;

  const state = {
    enabled: true,
    phase: 'boot', // boot|thinking|typing_q|answering|submitted|fading|gap
    mode: null, // 'bars' | 'strip'
    degraded: false,
    capturing: false,
    question: '',
    answer: '',
    //: Live IME pre-edit text (compositionupdate data).  Rendered as a dimmed
    //: preview tail in the right panel; it is NOT part of the answer until
    //: compositionend commits it, so Backspace/Enter/hotkeys never see it.
    composingText: '',
    qRevealed: 0,
    revealed: 0,
    source: '', // deepseek | fallback
    reason: '',
    ms: 0,
    font: { q: 0, a: 0 },
    bars: { left: 0, right: 0 },
    rects: null, // filled by layout()
    reduce: REDUCE,
    at: 0,
    rounds: [], // [{q, a}] completed this session; never persisted
    historyRounds: 0, // how many rounds the last request actually carried
    pad: 0, // inner padding of each side bar, exposed for the harness
    marks: { submitAt: 0, fadeAt: 0, rightFadeAt: 0, askAt: 0 },
  };

  let fitted = false;
  let qSpans = [];
  let aSpans = [];
  let pending = [];
  let pumpTimer = 0;
  let typeTimer = 0;
  let inFlight = false;
  let fallbackAt = 0;
  let lastQuestion = '';
  let composing = false;
  let questionGen = 0;
  //: Strip geometry is derived from the viewport height: on a very short window
  //: a 92 px strip does not fit below the stage, so both it and the footer
  //: clearance shrink instead of painting the strip on top of the person.
  let stripH = STRIP_H;
  let footerClear = FOOT_CLEAR;
  let lastWarnReason = '';
  //: Phase timers are tracked as a set so reset() can cancel every scheduled
  //: step (hold, left fade, right fade, next question) without leaving a stale
  //: callback that fires into a fresh session.
  const phaseTimers = new Set();
  let abortCtrl = null;
  let abortTimer = 0;
  let runGen = 0; // bumped by reset(); async responses from an older run are dropped

  function after(ms, fn) {
    const id = setTimeout(() => {
      phaseTimers.delete(id);
      fn();
    }, ms);
    phaseTimers.add(id);
    return id;
  }

  function clearPhases() {
    for (const id of phaseTimers) clearTimeout(id);
    phaseTimers.clear();
  }

  const caret = document.createElement('span');
  caret.className = 'rt-qa-caret';
  caret.hidden = true;
  caret.setAttribute('aria-hidden', 'true');

  //: IME pre-edit preview.  Kept after the caret so committed characters (which
  //: are inserted before the caret) always render to its left: "已经打出的字 +
  //: 正在拼的拼音".  Cleared on compositionend / Esc / blur / reset.
  const composingEl = document.createElement('span');
  composingEl.className = 'rt-qa-comp';
  composingEl.hidden = true;
  composingEl.setAttribute('aria-hidden', 'true');

  /* ---------------------------------------------------------------- */
  /* geometry                                                          */
  /* ---------------------------------------------------------------- */

  /**
   * Decide the mode and the scale BEFORE the stage is transformed.
   *
   * `bar0` is the side bar width the stage would have at the unremarkable fit.
   * If it is too narrow the side bars are given up entirely and the strip is
   * reserved symmetrically (the stage is centred, so reserving 2F leaves F at
   * the bottom).  Returns the scale realtime.js should write to the stage.
   */
  function fit(innerW, innerH) {
    const s0 = Math.min(1, innerW / W, innerH / H);
    const bar0 = Math.max(0, (innerW - W * s0) / 2);
    // S11: `(W*s0)/(H*s0)` is the authored 2:3 stage ratio and is always
    // 0.667 < 1.25, so it cannot be the discriminator the acceptance describes
    // (strip at 1070x900, bars at 1920x1080).  The viewport aspect is: a
    // near-square window pillarboxes the 2:3 stage and gives the strip.  Only
    // this trigger changes; the strip layout/font formulas below are untouched.
    const strip = bar0 < NARROW_BAR || innerW / innerH < 1.25;
    // Shrink the degraded strip on short viewports; otherwise the strip and
    // the footer together are taller than the space below the stage and the
    // strip would land on top of the picture.
    stripH = Math.max(28, Math.min(STRIP_H, Math.round(innerH * 0.2)));
    footerClear = Math.max(12, Math.min(FOOT_CLEAR, Math.round(innerH * 0.12)));
    const reserve = strip ? 2 * (stripH + 2 * STRIP_GAP + footerClear) : 0;
    // No hard 0.08 floor in strip mode: a short window must be allowed to
    // shrink the picture until the strip fits below it.
    const s = strip
      ? Math.min(1, innerW / W, Math.max(0.01, (innerH - reserve) / H))
      : s0;
    state.mode = strip ? 'strip' : 'bars';
    state.degraded = strip;
    fitted = true;
    return s;
  }

  /** Position both panels for the current stage rect and viewport. */
  function layout() {
    const innerW = window.innerWidth;
    const innerH = window.innerHeight;
    const sRect = stage.getBoundingClientRect();
    const leftW = Math.max(0, sRect.left);
    const rightW = Math.max(0, innerW - sRect.right);
    const barW = Math.min(leftW, rightW);
    if (!fitted) state.mode = barW >= NARROW_BAR ? 'bars' : 'strip';

    root.hidden = false;
    root.classList.toggle('rt-qa--strip', state.mode === 'strip');
    root.dataset.reduce = REDUCE ? '1' : '0';

    const pad = clamp(Math.round(barW * 0.1), 10, 36);
    const innerBar = Math.max(24, Math.min(leftW, rightW) - pad * 2);

    if (state.mode === 'bars') {
      const qFont = clamp(innerBar / 9.2, 14, 46);
      const aFont = clamp(innerBar / 9.2, 14, 44);
      state.font = { q: Math.round(qFont * 10) / 10, a: Math.round(aFont * 10) / 10 };
      state.bars = { left: Math.round(leftW), right: Math.round(rightW) };
      state.pad = pad;

      // Asymmetric on purpose: the question hangs off the OUTER left edge at
      // the top, the answer off the OUTER right edge at the bottom.  Keep the
      // measured HUD/footer bands clear too: `?debug=mode` expands the HUD to
      // seven rows, where a fixed 76 px offset would put the question on top
      // of it (the QA layer sits above the HUD in z-order).
      const hud = document.querySelector('.rt-hud');
      const foot = document.querySelector('.rt-foot');
      const hudBottom = hud ? hud.getBoundingClientRect().bottom : 0;
      const footTop = foot && foot.offsetParent ? foot.getBoundingClientRect().top : sRect.bottom;
      const topClear = Math.max(HUD_CLEAR, hudBottom + 12 - sRect.top);
      const bottomClear = Math.max(PANEL_BOTTOM_CLEAR, sRect.bottom - (footTop - 12));
      const topY = sRect.top + Math.min(topClear, sRect.height * 0.35);
      const bottomY = sRect.bottom - Math.min(bottomClear, sRect.height * 0.2);
      const panelH = Math.max(1, bottomY - topY);
      stage.style.visibility = '';

      placePanel(leftPanel, {
        x: 0,
        y: topY,
        w: leftW,
        h: panelH,
        pad,
        column: true,
        // S13：左栏在画面左侧，问句冲向画面（靠舞台边），不要贴到视口最左缘。
        align: 'flex-end',
        justify: 'flex-start',
        textAlign: 'right',
      });
      placePanel(rightPanel, {
        x: sRect.right,
        y: topY,
        w: rightW,
        h: panelH,
        pad,
        column: true,
        // S13：右栏在画面右侧，文字冲向画面（靠舞台边），不要贴到视口最右缘。
        align: 'flex-start',
        justify: 'flex-start',
        textAlign: 'left',
      });
      setFont(qText, state.font.q, 1.75);
      setFont(aText, state.font.a, 1.7);
      qText.style.width = `${innerBar}px`;
      aText.style.width = `${innerBar}px`;
      qText.style.whiteSpace = 'pre-wrap';
      aText.style.whiteSpace = 'pre-wrap';
      placeholder.hidden = false;
      state.rects = {
        stage: normRect(sRect),
        leftBar: { x: 0, y: sRect.top, w: leftW, h: sRect.height },
        rightBar: { x: sRect.right, y: sRect.top, w: rightW, h: sRect.height },
        strip: null,
      };
    } else {
      // One strip under the picture.  `fit()` reserved its height, but clamp
      // against the actual stage rect so rounding can never put it on top.
      const stripW = Math.max(120, Math.min(innerW - 24, Math.max(280, sRect.width)));
      const stripX = Math.round((innerW - stripW) / 2);
      let stripY = Math.round(innerH - footerClear - stripH);
      const below = Math.round(sRect.bottom + STRIP_GAP);
      if (stripY < below) stripY = below;
      if (stripY + stripH > innerH) {
        // Viewport too short for the reserved strip: keep it on-screen and, if
        // that still overlaps the stage, hide the picture rather than paint the
        // dialogue over the person.
        stripY = Math.max(0, innerH - stripH);
        stage.style.visibility = stripY < sRect.bottom + 2 ? 'hidden' : '';
      } else {
        stage.style.visibility = '';
      }
      const rowH = Math.round(stripH / 2);
      // Each row gets its own font: the 18-char question and the 24-char
      // answer must each fit one line inside the strip.  Using the answer's
      // (smaller) size for both would waste the question row; using one size
      // for both would let a full answer run past the strip.
      const rowInner = Math.max(120, stripW - 2 * 8 - 52);
      const qFont = clamp(rowInner / 18.6, 8, 20);
      const aFont = clamp(rowInner / 24.6, 8, 20);
      state.font = { q: Math.round(qFont * 10) / 10, a: Math.round(aFont * 10) / 10 };
      state.bars = { left: Math.round(leftW), right: Math.round(rightW) };
      state.pad = 8;

      placePanel(leftPanel, {
        x: stripX,
        y: stripY,
        w: stripW,
        h: rowH,
        pad: 8,
        column: false,
        align: 'flex-start',
        textAlign: 'left',
      });
      placePanel(rightPanel, {
        x: stripX,
        y: stripY + rowH,
        w: stripW,
        h: rowH,
        pad: 8,
        column: false,
        align: 'flex-end',
        textAlign: 'right',
      });
      setFont(qText, state.font.q, 1.4);
      setFont(aText, state.font.a, 1.4);
      qText.style.width = 'auto';
      aText.style.width = 'auto';
      qText.style.whiteSpace = 'nowrap';
      aText.style.whiteSpace = 'nowrap';
      placeholder.hidden = false;
      state.rects = {
        stage: normRect(sRect),
        leftBar: { x: 0, y: sRect.top, w: leftW, h: sRect.height },
        rightBar: { x: sRect.right, y: sRect.top, w: rightW, h: sRect.height },
        strip: { x: stripX, y: stripY, w: stripW, h: stripH },
      };
    }
    publish();
  }

  function normRect(r) {
    return {
      x: Math.round(r.left * 10) / 10,
      y: Math.round(r.top * 10) / 10,
      w: Math.round(r.width * 10) / 10,
      h: Math.round(r.height * 10) / 10,
      right: Math.round(r.right * 10) / 10,
      bottom: Math.round(r.bottom * 10) / 10,
    };
  }

  function placePanel(el, { x, y, w, h, pad, column, align, justify, textAlign }) {
    el.style.left = `${Math.round(x)}px`;
    el.style.top = `${Math.round(y)}px`;
    el.style.width = `${Math.round(w)}px`;
    el.style.height = `${Math.round(h)}px`;
    el.style.padding = `0 ${pad}px`;
    el.style.flexDirection = column ? 'column' : 'row';
    el.style.alignItems = column ? align : 'center';
    // S13：column 模式下 `align` 管横向、`justify` 管纵向，两者不能共用一个值
    //（共用的结果是文字被同时推到右下角）。纵向一律从顶部开始。
    el.style.justifyContent = justify || align;
    el.style.textAlign = textAlign;
  }

  function setFont(el, px, lineHeight) {
    el.style.fontSize = `${px}px`;
    el.style.lineHeight = `${lineHeight}`;
  }

  /** Live painted rects, for the acceptance harness (forces one layout). */
  function measure() {
    return {
      stage: rectOf(stage),
      viewport: { w: window.innerWidth, h: window.innerHeight },
      leftText: rectOf(qText),
      rightText: rectOf(aText),
      leftPanel: rectOf(leftPanel),
      rightPanel: rectOf(rightPanel),
      strip: state.rects && state.rects.strip ? { ...state.rects.strip } : null,
      bars: { ...state.bars },
      mode: state.mode,
      degraded: state.degraded,
      font: { ...state.font },
      question: state.question,
      answer: state.answer,
      composing: state.composingText || '',
      phase: state.phase,
      capturing: state.capturing,
      source: state.source,
      rounds: state.rounds.map((r) => ({ q: r.q, a: r.a })),
      historyRounds: state.historyRounds,
      pad: state.pad,
      marks: { ...state.marks },
      painted: {
        //: Actually-opaque spans: catches the "typewriter advanced the state
        //: but every span stayed at opacity 0" regression.
        q: qSpans.filter((s) => parseFloat(getComputedStyle(s).opacity) > 0.5).length,
        a: aSpans.filter((s) => parseFloat(getComputedStyle(s).opacity) > 0.5).length,
      },
    };
  }

  /* ---------------------------------------------------------------- */
  /* publishing / HUD                                                  */
  /* ---------------------------------------------------------------- */

  const PHASE_TEXT = {
    boot: '待机',
    thinking: 'AI 看画面',
    typing_q: '提问中',
    answering: '待作答',
    submitted: '已提交',
    fading: '淡出中',
    gap: '换下一问',
  };

  /**
   * L5: pin the answer label to the caret's line (8 px to its left). It is
   * called from publish() and from the typewriter pump; both are user-visible
   * steps, not the frame loop.
   */
  function placeLabel() {
    if (!label) return;
    if (!state.capturing) {
      label.style.left = '';
      label.style.top = '';
      return;
    }
    const cr = caret.getBoundingClientRect();
    const pr = rightPanel.getBoundingClientRect();
    const lw = label.getBoundingClientRect().width;
    label.style.left = `${Math.max(0, Math.round(cr.left - pr.left - lw - 8))}px`;
    label.style.top = `${Math.round(cr.top - pr.top)}px`;
  }

  function publish() {
    state.at = Math.round(performance.now());
    const el = document.getElementById('rt-edge');
    if (el) {
      const tag = state.mode === 'strip' ? 'degraded·下条' : '双侧';
      const io = state.capturing ? '输入中' : PHASE_TEXT[state.phase] || state.phase;
      const fb = state.source === 'fallback' ? ' · 兜底' : '';
      el.textContent = `QA ${tag} · ${io}${fb}`;
      el.dataset.state = state.degraded ? 'degraded' : state.source === 'fallback' ? 'fallback' : 'ok';
      // The one-line HUD hides EDGE by default (src/styles/realtime.css keeps
      // only fps + mode).  "degraded" must be visible, and a silently
      // model-less demo is worse, so reveal that row while either is true.
      if (el.parentElement) {
        el.parentElement.style.display = state.degraded || state.source === 'fallback' ? 'flex' : '';
      }
      if (state.source === 'fallback' && state.reason && state.reason !== lastWarnReason) {
        lastWarnReason = state.reason;
        console.warn('[edgeqa] question fell back to the local bank:', state.reason);
      }
    }
    // While typing, the hint sits under the caret; after Esc it explains how
    // to resume, so it is shown whenever the round is still waiting for an
    // answer (not only while capturing).
    placeholder.hidden = !(
      state.phase === 'answering' &&
      (!state.answer || !state.capturing) &&
      !state.composingText
    );
    placeholder.textContent = state.capturing
      ? '直接打字 · Enter 发送 · Esc 退出'
      : 'Enter 继续回答';
    // S3: the corner caption numbers the current Q&A round (S05–01 … S05–08).
    if (capNo) {
      const n = String(Math.min(8, state.rounds.length + 1)).padStart(2, '0');
      const text = `S05–${n}`;
      if (capNo.textContent !== text) capNo.textContent = text;
    }
    caret.hidden = !state.capturing;
    aText.appendChild(caret); // keep it after the newest character
    placeLabel();
    // Pre-edit pinyin lives to the right of the caret; committed characters are
    // inserted *before* the caret, so the visual order stays answer + caret +
    // pinyin.  When composition ends this element is removed.
    if (state.composingText) {
      composingEl.textContent = state.composingText;
      composingEl.hidden = false;
      aText.appendChild(composingEl);
    } else if (composingEl.parentNode) {
      composingEl.remove();
    }
  }

  /* ---------------------------------------------------------------- */
  /* typewriter                                                        */
  /* ---------------------------------------------------------------- */

  function makeSpan() {
    const sp = document.createElement('span');
    sp.className = 'rt-qa-ch';
    sp.setAttribute('aria-hidden', 'true');
    sp.style.transition = REDUCE ? 'none' : `opacity ${FADE_MS}ms ease`;
    sp.style.opacity = '0';
    return sp;
  }

  function clearSide(spans, el) {
    for (const sp of spans) sp.remove();
    spans.length = 0;
    for (const node of [...el.childNodes]) {
      if (node !== caret && node.nodeType === 1 && node.classList.contains('rt-qa-ch')) node.remove();
    }
    if (caret.parentNode === el) el.removeChild(caret);
  }

  function revealLater(sp) {
    if (REDUCE) {
      sp.style.opacity = '1';
      return;
    }
    // The span is inserted with opacity 0 in this task; reveal on the next
    // frame so the browser has a style to transition *from*.
    requestAnimationFrame(() => {
      sp.style.opacity = '1';
    });
  }

  /** Type one whole string into the left panel, one char every 40–60 ms. */
  function typeQuestion(text) {
    const gen = ++questionGen;
    clearTimeout(typeTimer);
    clearSide(qSpans, qText);
    const chars = [...text];
    for (const ch of chars) {
      const sp = makeSpan();
      sp.textContent = ch;
      qSpans.push(sp);
      qText.appendChild(sp);
    }
    state.phase = 'typing_q';
    publish();
    let i = 0;
    state.qRevealed = 0;
    const step = () => {
      // A newer question (or a submit/fade) supersedes this reveal loop.
      if (gen !== questionGen || state.phase !== 'typing_q') return;
      if (i >= qSpans.length) {
        state.phase = 'answering';
        enterInput();
        return;
      }
      revealLater(qSpans[i]);
      i += 1;
      state.qRevealed = i;
      typeTimer = setTimeout(step, REDUCE ? 0 : randBetween(TYPE_MIN_MS, TYPE_MAX_MS));
    };
    typeTimer = setTimeout(step, 30);
  }

  /* ---------------------------------------------------------------- */
  /* answer input                                                      */
  /* ---------------------------------------------------------------- */

  function flushPending() {
    while (pending.length) {
      const ch = pending.shift();
      const sp = makeSpan();
      sp.textContent = ch;
      sp.style.opacity = '1';
      aSpans.push(sp);
      aText.insertBefore(sp, caret);
    }
    state.revealed = aSpans.length;
    if (caret.parentNode !== aText) aText.appendChild(caret);
  }

  function pump() {
    pumpTimer = 0;
    if (!pending.length || !state.capturing) return;
    const ch = pending.shift();
    const sp = makeSpan();
    sp.textContent = ch;
    aSpans.push(sp);
    aText.insertBefore(sp, caret);
    state.revealed = aSpans.length;
    revealLater(sp);
    // The caret moved one character right; the L5 label follows it here too,
    // otherwise it lags a character behind during the typewriter pump.
    placeLabel();
    pumpTimer = setTimeout(pump, REDUCE ? 0 : randBetween(TYPE_MIN_MS, TYPE_MAX_MS));
  }

  /** Accept characters through the same path as a keydown. */
  function type(text) {
    if (!state.capturing) return 0;
    let accepted = 0;
    for (const ch of [...String(text || '')]) {
      if (state.answer.length >= ANSWER_MAX) break;
      if (ch === '\n' || ch === '\r') continue;
      // eslint-disable-next-line no-control-regex
      if (/[\u0000-\u001f\u007f]/.test(ch)) continue;
      state.answer += ch;
      pending.push(ch);
      accepted += 1;
    }
    if (accepted) {
      if (!pumpTimer) pump();
      publish();
    }
    return accepted;
  }

  function backspace() {
    if (!state.capturing || !state.answer) return false;
    state.answer = state.answer.slice(0, -1);
    if (pending.length) {
      pending.pop();
    } else if (aSpans.length) {
      aSpans.pop().remove();
      state.revealed = aSpans.length;
    }
    publish();
    return true;
  }

  function clearAnswer() {
    clearTimeout(pumpTimer);
    pumpTimer = 0;
    pending = [];
    clearSide(aSpans, aText);
    state.answer = '';
    state.revealed = 0;
    if (caret.parentNode !== aText) aText.appendChild(caret);
  }

  function enterInput() {
    if (state.phase !== 'answering') return false;
    state.capturing = true;
    state.composingText = '';
    committed = '';
    input.value = '';
    try { input.focus({ preventScroll: true }); } catch { input.focus(); }
    publish();
    return true;
  }

  function exitInput() {
    if (!state.capturing) return false;
    state.capturing = false;
    state.composingText = '';
    input.blur();
    if (pumpTimer) {
      clearTimeout(pumpTimer);
      pumpTimer = 0;
    }
    flushPending();
    publish();
    return true;
  }

  function submit() {
    if (!state.capturing) return false;
    flushPending();
    state.capturing = false;
    state.phase = 'submitted';
    state.marks.submitAt = Math.round(performance.now());
    // Snapshot the round here: the pair is complete exactly at submit time.
    // ask() sends the tail of this list together with the next camera frame.
    state.rounds.push({ q: state.question, a: state.answer });
    publish();
    clearPhases();
    after(HOLD_MS, () => {
      if (state.phase === 'submitted') fadeOut();
    });
    return true;
  }

  /* ---------------------------------------------------------------- */
  /* fade out + next question                                          */
  /* ---------------------------------------------------------------- */

  function fadeSide(spans) {
    let last = 0;
    spans.forEach((sp, i) => {
      const delay = REDUCE ? 0 : i * OUT_STEP_MS;
      last = Math.max(last, delay);
      after(delay, () => {
        sp.style.opacity = '0';
      });
    });
    return spans.length ? last + (REDUCE ? 0 : FADE_MS) : 0;
  }

  function fadeOut() {
    state.phase = 'fading';
    state.capturing = false;
    state.marks.fadeAt = Math.round(performance.now());
    clearTimeout(typeTimer);
    publish();
    const leftMs = fadeSide(qSpans);
    const rightStart = leftMs + 60;
    after(rightStart, () => {
      state.marks.rightFadeAt = Math.round(performance.now());
      fadeSide(aSpans);
    });
    const total = rightStart + (aSpans.length ? (aSpans.length - 1) * OUT_STEP_MS + FADE_MS : 0);
    after(total + 40, () => {
      clearSide(qSpans, qText);
      clearAnswer();
      state.question = '';
      if (sr) sr.textContent = '';
      state.phase = 'gap';
      publish();
      after(NEXT_MS, () => ask());
    });
  }

  /** "R": throw the whole conversation away and open a fresh first round. */
  function reset() {
    runGen += 1; // any in-flight response now belongs to a dead session
    if (abortCtrl) {
      try {
        abortCtrl.abort();
      } catch {
        /* already aborted */
      }
      abortCtrl = null;
    }
    clearPhases();
    clearTimeout(abortTimer);
    abortTimer = 0;
    clearTimeout(typeTimer);
    typeTimer = 0;
    clearTimeout(pumpTimer);
    pumpTimer = 0;
    questionGen += 1; // stop the running reveal loop
    inFlight = false;
    pending = [];
    state.rounds = [];
    state.historyRounds = 0;
    state.answer = '';
    state.question = '';
    state.composingText = '';
    state.qRevealed = 0;
    state.revealed = 0;
    state.phase = 'boot';
    state.source = '';
    state.reason = '';
    state.capturing = false;
    state.ms = 0;
    state.marks = { submitAt: 0, fadeAt: 0, rightFadeAt: 0, askAt: 0 };
    fallbackAt = 0;
    lastQuestion = '';
    clearSide(qSpans, qText);
    clearAnswer();
    if (sr) sr.textContent = '';
    publish();
    after(320, () => ask());
    return true;
  }

  /* ---------------------------------------------------------------- */
  /* question generation                                               */
  /* ---------------------------------------------------------------- */

  function captureFrame() {
    if (!video || !video.videoWidth || video.readyState < 2) return '';
    const side = 512;
    const scale = Math.min(1, side / Math.max(video.videoWidth, video.videoHeight));
    const w = Math.max(1, Math.round(video.videoWidth * scale));
    const h = Math.max(1, Math.round(video.videoHeight * scale));
    if (!captureFrame.canvas) {
      captureFrame.canvas = document.createElement('canvas');
    }
    const cv = captureFrame.canvas;
    if (cv.width !== w || cv.height !== h) {
      cv.width = w;
      cv.height = h;
    }
    const ctx = cv.getContext('2d', { alpha: false });
    ctx.drawImage(video, 0, 0, w, h);
    return cv.toDataURL('image/jpeg', 0.72);
  }

  function nextFallback() {
    // Never reuse a question the audience has already seen this session; with
    // the small local bank we simply skip the asked ones in ring order.
    const asked = new Set(state.rounds.map((r) => r.q));
    if (lastQuestion) asked.add(lastQuestion);
    for (let i = 0; i < FALLBACK_QUESTIONS.length; i++) {
      const q = FALLBACK_QUESTIONS[(fallbackAt + i) % FALLBACK_QUESTIONS.length];
      if (!asked.has(q)) {
        fallbackAt = (fallbackAt + i + 1) % FALLBACK_QUESTIONS.length;
        return q;
      }
    }
    const q = FALLBACK_QUESTIONS[fallbackAt % FALLBACK_QUESTIONS.length];
    fallbackAt = (fallbackAt + 1) % FALLBACK_QUESTIONS.length;
    return q;
  }

  function showQuestion(q, source, reason) {
    lastQuestion = q;
    state.question = q;
    state.source = source;
    state.reason = reason || '';
    if (sr) sr.textContent = q;
    typeQuestion(q);
  }

  async function ask() {
    if (inFlight) return false;
    const gen = runGen;
    inFlight = true;
    state.marks.askAt = Math.round(performance.now());
    state.phase = 'thinking';
    state.source = '';
    state.reason = '';
    clearSide(qSpans, qText);
    qText.textContent = '';
    const dots = document.createElement('span');
    dots.className = 'rt-qa-dots';
    dots.innerHTML = '<i></i><i></i><i></i>';
    qText.appendChild(dots);
    qSpans.push(dots);
    publish();

    let question = '';
    let source = 'deepseek';
    let reason = '';
    // The progressive part: every request carries the session so far (capped
    // at HISTORY_ROUNDS, oldest dropped first) plus the current frame.  The
    // server turns this into "continue, do not repeat" instructions.
    const history = state.rounds.slice(-HISTORY_ROUNDS).map((r) => ({ q: r.q, a: r.a }));
    state.historyRounds = history.length;
    try {
      const image = captureFrame();
      if (!image) throw new Error('no frame');
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      if (ctrl) abortCtrl = ctrl;
      //: The demo must survive a hung/offline backend: 8 s hard budget, then
      //: the local fallback question is shown.  The server budget is 6 s so it
      //: answers (or fails) before the client gives up.
      abortTimer = ctrl ? setTimeout(() => ctrl.abort(), 8000) : 0;
      const res = await fetch('/api/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image, avoid: lastQuestion, history }),
        signal: ctrl ? ctrl.signal : undefined,
      });
      const data = await res.json().catch(() => null);
      clearTimeout(abortTimer);
      abortTimer = 0;
      if (gen !== runGen) return false; // reset() landed while we waited
      if (data && data.ok && data.question) {
        // Code points, not UTF-16 units: a 18th-position astral emoji must not
        // be cut into a lone surrogate (which paints as a replacement box).
        question = [...String(data.question)].slice(0, QUESTION_MAX).join('');
        state.ms = Number(data.ms) || 0;
      } else {
        reason = String((data && data.reason) || `http ${res.status}`);
      }
    } catch (err) {
      reason = String((err && err.message) || err);
    } finally {
      clearTimeout(abortTimer);
      abortTimer = 0;
      if (gen === runGen) abortCtrl = null;
    }
    if (gen !== runGen) return false;
    inFlight = false;
    if (!question) {
      question = nextFallback();
      source = 'fallback';
    }
    showQuestion(question, source, reason);
    return true;
  }

  /* ---------------------------------------------------------------- */
  /* keyboard                                                          */
  /* ---------------------------------------------------------------- */

  function onKeyDown(e) {
    // The hidden textarea owns every keystroke while it has focus: the IME
    // composes there, and re-handling the same key here would double-type.
    if (e.target === input) return;
    // IME guard, first line, always: a composing keydown must never reach the
    // hotkey path or append pinyin letters.  MDN: compositionstart may come
    // after keydown and compositionend before the last keydown, so OR all.
    const ime = composing || e.isComposing === true || e.keyCode === 229;
    if (!state.capturing) {
      if (ime) return;
      // R resets the session only when we are NOT typing: in input mode "r"
      // is an ordinary character, same rule as 1–5.
      if ((e.key === 'r' || e.key === 'R') && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        reset();
        return;
      }
      if (e.key === 'Enter' && state.phase === 'answering') {
        e.preventDefault();
        enterInput();
      }
      return;
    }
    if (ime) return; // the IME owns this keystroke; compositionend will feed it
    if (e.key === 'Escape') {
      e.preventDefault();
      exitInput();
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      submit();
      return;
    }
    if (e.key === 'Backspace') {
      e.preventDefault();
      backspace();
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key && [...e.key].length === 1) {
      e.preventDefault();
      type(e.key);
    }
  }

  function onCompositionStart() {
    composing = true;
  }

  function onCompositionEnd(e) {
    composing = false;
    // The hidden textarea has its own compositionend handler; both listeners
    // see the same event, and handling it twice would duplicate the string.
    if (e.target === input) return;
    if (state.capturing) type(e.data || '');
  }

  function onVisibility() {
    // Do not leave the page permanently in "typing" state if it is hidden
    // (the audience is gone, the next person expects the hotkeys back).
    if (document.hidden) {
      composing = false;
      state.composingText = '';
      if (state.capturing) exitInput();
    }
  }

  function onBlur() {
    // A blurred window may never deliver compositionend.  If `composing` stuck
    // true, the IME guard would swallow Esc/Enter and the page could only be
    // recovered by a reload.
    composing = false;
    state.composingText = '';
    if (composingEl.parentNode) composingEl.remove();
  }

  function onPanelClick(e) {
    if (state.phase !== 'answering') return;
    if (e.target.closest && e.target.closest('.rt-qa-right, .rt-qa-left')) enterInput();
  }

  /* ---------------------------------------------------------------- */
  /* lifecycle                                                         */
  /* ---------------------------------------------------------------- */

  async function start() {
    try {
      await document.fonts.ready;
    } catch {
      /* not fatal */
    }
    layout();
    if (sr) {
      sr.textContent = '';
    }
    publish();
    after(700, () => ask());
  }

  input.addEventListener('compositionstart', () => {
    input.classList.add('composing');
    composing = true;
  });
  input.addEventListener('compositionupdate', (e) => {
    if (!state.capturing) return;
    // Live pinyin is not part of the answer; show it as a preview tail only.
    state.composingText = e.data || '';
    publish();
  });
  input.addEventListener('compositionend', (e) => {
    input.classList.remove('composing');
    composing = false;
    state.composingText = '';
    if (!state.capturing) return;
    const v = input.value;
    committed = v;
    if (e.data) type(e.data);
    publish();
  });
  input.addEventListener('input', (e) => {
    if (!state.capturing) return;
    if (composing || e.isComposing) return;
    const v = input.value;
    if (v.length > committed.length) type(v.slice(committed.length));
    committed = v;
    // Keep the field from growing without bound / from drifting out of sync.
    if (v !== state.answer) {
      input.value = state.answer;
      committed = state.answer;
    }
  });
  input.addEventListener('keydown', (e) => {
    if (e.isComposing || composing) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      submit();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      exitInput();
    } else if (e.key === 'Backspace') {
      // The textarea value is only a staging buffer; Backspace must edit the
      // rendered answer, then re-sync the buffer.
      e.preventDefault();
      backspace();
      input.value = state.answer;
      committed = state.answer;
    }
  });

  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('compositionstart', onCompositionStart);
  window.addEventListener('compositionend', onCompositionEnd);
  window.addEventListener('blur', onBlur);
  document.addEventListener('visibilitychange', onVisibility);
  root.addEventListener('click', onPanelClick);

  const api = {
    state,
    start,
    ask,
    fit,
    layout,
    measure,
    capturing: () => state.capturing,
    type: (text) => type(text),
    backspace,
    submit,
    enterInput,
    exitInput,
    clearAnswer,
    reset,
    rounds: () => state.rounds.map((r) => ({ q: r.q, a: r.a })),
    setQuestion: (q) => showQuestion([...String(q)].slice(0, QUESTION_MAX).join(''), 'test', ''),
  };

  return api;
}
