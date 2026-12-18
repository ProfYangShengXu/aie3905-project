/**
 * verify-edgeqa.mjs — acceptance evidence for the two-black-bars PROGRESSIVE Q&A.
 *
 *   # prerequisites (dist is what narrate_server.py serves on 8127):
 *   cmd.exe /c "npm run build"
 *   python3 scripts/make-fake-camera.py        # fixtures/camera-src -> out/camera-demo.y4m
 *   cmd.exe /c "node scripts/verify-edgeqa.mjs"
 *
 * What this run proves, measured on the real page through the real
 * camera -> segmentation -> DOM path:
 *
 *   1. BARS + asymmetric layout: at 1440x900 the question hugs the OUTER-LEFT
 *      edge at the top, the typed answer hugs the OUTER-RIGHT edge at the
 *      bottom; both are inside their gutter, their painted widths are <= the
 *      measured gutter, neither intersects the stage, and the question is at
 *      most two lines.  Screenshot: out/edge-qa-1.png.
 *   2. PROGRESSIVE: at least two rounds run end to end.  The second POST
 *      /api/ask carries `history=[{q,a}]` containing round 1, and every later
 *      request carries the session tail.  Screenshot: out/edge-qa-2.png.
 *   3. KEYBOARD: while answering, 1–5 are ordinary characters and the preset
 *      does NOT change; after Esc 1–5 switch presets again.  R (outside input
 *      mode) resets the session and the next request carries an empty history.
 *   4. DEGRADED: at 760x900 the side gutters are < 180 px, so the layer moves
 *      to one strip *below* the stage, the HUD says "degraded", and the strip
 *      does not intersect the stage.  Screenshot: out/edge-qa-strip.png.
 *   5. FALLBACK: when /api/ask returns non-JSON/null the page still asks a
 *      local fallback question (no empty left bar, no unhandled error).
 *
 * /api/ask is stubbed with page.route so the run is deterministic and does not
 * spend tokens; the payload the page actually sends is captured here and
 * printed.  The server side (history -> prompt, caps, sanitiser) is exercised
 * by `python3 scripts/ask-test.py`.
 *
 * Every number is measured in this run; JSON goes to out/edge-qa.json.
 */

import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.env.PLAYWRIGHT_BROWSERS_PATH =
  process.env.PLAYWRIGHT_BROWSERS_PATH || path.resolve(ROOT, '..', '.pw-browsers');
const { chromium } = await import('playwright');

const DIST = path.join(ROOT, 'dist');
const OUT = path.join(ROOT, 'out');
const PORT = Number(process.env.EDGEQA_PORT || 8137);
const BASE = `http://127.0.0.1:${PORT}/`;
const CLIP = path.join(OUT, 'camera-demo.y4m');
const NARROW_BAR = 180;
const CANVAS = { w: 1080, h: 1620 };
//: Must match src/lib/edgeqa.mjs: the dialogue keeps the fixed HUD/footer clear.
const HUD_CLEAR = 76;
const PANEL_BOTTOM_CLEAR = 44;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm',
  '.bin': 'application/octet-stream',
  '.tflite': 'application/octet-stream',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r1 = (v) => Math.round(v * 10) / 10;

const checks = [];
function check(name, cond, detail = '') {
  checks.push({ name, pass: !!cond, detail });
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  return !!cond;
}

/* ------------------------------------------------------------------ */
/* static server + dist freshness                                      */
/* ------------------------------------------------------------------ */

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, `http://127.0.0.1:${PORT}/`);
      let file = path.join(DIST, decodeURIComponent(url.pathname));
      if (url.pathname === '/' || !path.extname(file)) file = path.join(DIST, 'realtime.html');
      if (!file.startsWith(DIST)) {
        res.writeHead(403).end('forbidden');
        return;
      }
      fsSync.readFile(file, (err, buf) => {
        if (err) {
          res.writeHead(404).end('not found');
          return;
        }
        res.writeHead(200, {
          'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
          'Content-Length': buf.length,
          'Cache-Control': 'no-store',
        });
        res.end(buf);
      });
    });
    server.listen(PORT, '127.0.0.1', () => resolve(server));
  });
}

function checkDistFresh() {
  const html = fsSync.readFileSync(path.join(DIST, 'realtime.html'), 'utf8');
  if (!html.includes('id="rt-qa"') || !html.includes('id="rt-edge"') || !html.includes('R 重置')) {
    throw new Error('dist/ is stale: no #rt-qa / #rt-edge / R hint in dist/realtime.html. Run `npm run build` first.');
  }
  const assets = fsSync.readdirSync(path.join(DIST, 'assets')).filter((f) => /^realtime-.*\.js$/.test(f));
  const found = assets.map((f) => fsSync.readFileSync(path.join(DIST, 'assets', f), 'utf8'));
  const hit = found.find(
    (s) => s.includes('degraded·下条') && s.includes('historyRounds') && s.includes('rt-qa-input')
  );
  if (!hit) {
    throw new Error('dist/ is stale: the realtime bundle lacks the progressive edge-QA strings. Run `npm run build` first.');
  }
  return assets;
}

/* ------------------------------------------------------------------ */
/* browser                                                             */
/* ------------------------------------------------------------------ */

async function launch() {
  return chromium.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      `--use-file-for-fake-video-capture=${CLIP}`,
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-features=CalculateNativeWinOcclusion',
    ],
  });
}

const IGNORE = /GPU stall|ReadPixels|WebGL|Created TensorFlow|Failed to load resource: the server responded with a status of 404/;

async function openPage(browser, { width, height, query, routeHandler }) {
  const context = await browser.newContext({ viewport: { width, height }, permissions: ['camera'] });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => {
    if (m.type() === 'error' && !IGNORE.test(m.text())) errors.push('console: ' + m.text());
  });
  if (routeHandler) await page.route('**/api/ask', routeHandler);
  await page.goto(new URL(`realtime.html${query}`, BASE).href, { waitUntil: 'load', timeout: 90000 });
  await page.waitForFunction(
    () => window.__realtime && window.__realtime.ready === true && window.__realtime.edgeqa,
    null,
    { timeout: 90000 }
  );
  return { context, page, errors };
}

const readState = () =>
  (function readState() {
    const e = window.__realtime.edgeqa;
    const m = e.measure();
    const lineOf = (id) => {
      const el = document.getElementById(id);
      if (!el) return 0;
      const lh = parseFloat(getComputedStyle(el).lineHeight) || 0;
      return lh > 0 ? Math.round((el.getBoundingClientRect().height / lh) * 10) / 10 : 0;
    };
    m.qLines = lineOf('rt-qa-q');
    m.aLines = lineOf('rt-qa-a');
    return {
      state: { ...e.state },
      rounds: e.rounds(),
      measure: m,
      questionLines: m.qLines,
      answerLines: m.aLines,
      stageVisibility: getComputedStyle(document.getElementById('rt-stage')).visibility,
      stage: window.__realtime.textState().figureBox,
      preset: window.__realtime.preset.id,
      mode: window.__realtime.mode.id,
      auto: window.__realtime.modeAuto,
      edgeHud: (document.getElementById('rt-edge') || {}).textContent || '',
      edgeHudState: (document.getElementById('rt-edge') || {}).dataset.state || '',
      edgeHudVisible: (() => {
        const el = document.getElementById('rt-edge');
        return el && el.parentElement ? getComputedStyle(el.parentElement).display !== 'none' : false;
      })(),
      leftOverflow: (() => {
        const el = document.getElementById('rt-qa-q');
        return el ? el.scrollWidth - el.clientWidth : 0;
      })(),
      rightOverflow: (() => {
        const el = document.getElementById('rt-qa-a');
        return el ? el.scrollWidth - el.clientWidth : 0;
      })(),
    };
  })();

const clearance = (a, b) => {
  const dx = Math.max(b.x - (a.x + a.w), a.x - (b.x + b.w));
  const dy = Math.max(b.y - (a.y + a.h), a.y - (b.y + b.h));
  return Math.max(dx, dy);
};

function printRound(label, st) {
  const m = st.measure;
  console.log(
    `\n[${label}] Q="${m.question}" A="${m.answer}" phase=${m.phase} source=${m.source} rounds=${st.rounds.length}`
  );
  console.log(
    `  stage      x=${r1(m.stage.x)} y=${r1(m.stage.y)} w=${r1(m.stage.w)} h=${r1(m.stage.h)} ` +
      `right=${r1(m.stage.right)} bottom=${r1(m.stage.bottom)}`
  );
  console.log(
    `  left text  x=${r1(m.leftText.x)} y=${r1(m.leftText.y)} w=${r1(m.leftText.w)} h=${r1(m.leftText.h)} ` +
      `right=${r1(m.leftText.right)} bottom=${r1(m.leftText.bottom)} (${st.questionLines} lines)`
  );
  console.log(
    `  right text x=${r1(m.rightText.x)} y=${r1(m.rightText.y)} w=${r1(m.rightText.w)} h=${r1(m.rightText.h)} ` +
      `right=${r1(m.rightText.right)} bottom=${r1(m.rightText.bottom)} (${st.answerLines} lines)`
  );
  console.log(
    `  bars       left=${m.bars.left} right=${m.bars.right} pad=${m.pad} fonts=${JSON.stringify(m.font)} mode=${m.mode}`
  );
}

/* ------------------------------------------------------------------ */
/* assertions                                                          */
/* ------------------------------------------------------------------ */

function assertBars(measure, label) {
  const stage = measure.stage;
  const left = measure.leftText;
  const right = measure.rightText;
  const lp = measure.leftPanel;
  const rp = measure.rightPanel;
  const pad = measure.pad;
  check(`${label} mode is bars`, measure.mode === 'bars' && measure.degraded === false, `mode=${measure.mode}`);
  check(
    `${label} left bar width >= ${NARROW_BAR}`,
    measure.bars.left >= NARROW_BAR && measure.bars.right >= NARROW_BAR,
    `left=${measure.bars.left} right=${measure.bars.right}`
  );
  check(
    `${label} left text inside left bar`,
    left.x >= -0.5 && left.right <= stage.x + 0.5,
    `text.right=${r1(left.right)} stage.x=${r1(stage.x)}`
  );
  check(
    `${label} right text inside right bar`,
    right.x >= stage.right - 0.5 && right.right <= stage.right + measure.bars.right + 0.5,
    `text.x=${r1(right.x)} stage.right=${r1(stage.right)}`
  );
  check(`${label} left text width <= left bar`, left.w <= measure.bars.left + 0.5, `${r1(left.w)} <= ${measure.bars.left}`);
  check(`${label} right text width <= right bar`, right.w <= measure.bars.right + 0.5, `${r1(right.w)} <= ${measure.bars.right}`);
  check(`${label} left text does not intersect stage`, clearance(left, stage) >= 0, `clearance=${r1(clearance(left, stage))}`);
  check(`${label} right text does not intersect stage`, clearance(right, stage) >= 0, `clearance=${r1(clearance(right, stage))}`);

  // Asymmetric layout: outer-left + top vs outer-right + bottom.
  check(
    `${label} question hugs OUTER left edge`,
    left.x - lp.x <= pad + 2 && left.x - lp.x >= 0,
    `text.x-panel.x=${r1(left.x - lp.x)} pad=${pad}`
  );
  check(
    `${label} question is TOP aligned`,
    left.y - lp.y <= 44,
    `text.y-panel.y=${r1(left.y - lp.y)} (label 13 + gap 8 allowed)`
  );
  check(
    `${label} answer hugs OUTER right edge`,
    rp.right - right.right <= pad + 2 && rp.right - right.right >= 0,
    `panel.right-text.right=${r1(rp.right - right.right)} pad=${pad}`
  );
  check(
    `${label} answer is BOTTOM aligned`,
    rp.bottom - right.bottom <= 2.5,
    `panel.bottom-text.bottom=${r1(rp.bottom - right.bottom)}`
  );
  check(`${label} question is at most two lines`, (measure.qLines || 0) <= 2.05, `lines=${measure.qLines}`);
  check(`${label} question is not empty`, (measure.question || '').length > 0, JSON.stringify(measure.question));
  check(`${label} answer is not empty`, (measure.answer || '').length > 0, JSON.stringify(measure.answer));
  // "State advanced but nothing is actually painted" is a real regression class:
  // every character span must have settled at opacity > 0.5 by now.
  check(
    `${label} every question glyph is painted`,
    measure.painted.q === [...(measure.question || '')].length,
    `painted=${measure.painted.q}/${[...(measure.question || '')].length}`
  );
  check(
    `${label} every answer glyph is painted`,
    measure.painted.a === [...(measure.answer || '')].length,
    `painted=${measure.painted.a}/${[...(measure.answer || '')].length}`
  );
}

function assertStrip(measure, label) {
  const stage = measure.stage;
  const strip = measure.strip;
  check(`${label} mode is strip`, measure.mode === 'strip' && measure.degraded === true, `mode=${measure.mode}`);
  check(`${label} strip exists`, !!strip);
  if (!strip) return;
  check(
    `${label} strip is below the stage`,
    strip.y >= stage.bottom - 0.5,
    `strip.y=${r1(strip.y)} stage.bottom=${r1(stage.bottom)}`
  );
  check(
    `${label} strip inside viewport`,
    strip.y + strip.h <= measure.viewport.h + 0.5,
    `strip.bottom=${r1(strip.y + strip.h)} viewport.h=${measure.viewport.h}`
  );
  check(
    `${label} left text width <= strip`,
    measure.leftText.w <= strip.w + 0.5,
    `${r1(measure.leftText.w)} <= ${strip.w}`
  );
  check(
    `${label} right text width <= strip`,
    measure.rightText.w <= strip.w + 0.5,
    `${r1(measure.rightText.w)} <= ${strip.w}`
  );
  check(
    `${label} text does not intersect stage`,
    clearance(measure.leftText, stage) >= 0 && clearance(measure.rightText, stage) >= 0
  );
}

/* ------------------------------------------------------------------ */
/* main                                                                */
/* ------------------------------------------------------------------ */

const result = {
  ranAt: new Date().toISOString(),
  base: BASE,
  clip: CLIP,
  layout: { hudClear: HUD_CLEAR, panelBottomClear: PANEL_BOTTOM_CLEAR },
  checks,
  requests: [],
  evidence: {},
};
let browser;

//: Stub records the real browser payload (image stripped from the JSON so the
//: evidence file does not embed a JPEG) and returns a fixed question per round.
function makeStub(questions) {
  return async (route) => {
    let body = null;
    try {
      body = route.request().postDataJSON();
    } catch {
      /* not JSON */
    }
    const image = body && typeof body.image === 'string' ? body.image : '';
    const record = {
      at: new Date().toISOString(),
      imageLen: image.length,
      imagePrefix: image.slice(0, 32),
      avoid: body && body.avoid,
      history: body && body.history,
    };
    result.requests.push(record);
    const q = questions[Math.min(result.requests.length - 1, questions.length - 1)];
    await route.fulfill({
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify({ ok: true, question: q, ms: 1, model: 'deepseek-flash', prompt_tokens: 1, history_rounds: record.history ? record.history.length : 0 }),
    });
  };
}

const say = (m) => console.log(`[edgeqa] ${m}`);

try {
  if (!fsSync.existsSync(CLIP) || fsSync.statSync(CLIP).size < 1024) {
    throw new Error(`missing ${CLIP}; run: python3 scripts/make-fake-camera.py`);
  }
  result.distAssets = checkDistFresh();
  const server = await startServer();
  browser = await launch();

  const Q1 = '你身后那扇窗，通向哪里？';
  const A1 = '从这儿看出去是傍晚';
  const Q2 = '那傍晚的天是什么颜色？';
  const A2 = '橙红色还有一点灰';
  const Q3 = '你更喜欢白天还是傍晚？';

  /* ---- 1. bars + round 1 ------------------------------------------ */
  let { context, page, errors } = await openPage(browser, {
    width: 1440,
    height: 900,
    query: '?qa=1',
    routeHandler: makeStub([Q1, Q2, Q3]),
  });
  result.evidence.barsViewport = { width: 1440, height: 900 };

  await page.waitForFunction(
    (q) => {
      const s = window.__realtime.edgeqa.state;
      return s.phase === 'answering' && s.capturing === true && s.question === q && s.qRevealed === [...s.question].length;
    },
    Q1,
    { timeout: 90000 }
  );
  check('round 1 question came from /api/ask', result.requests.length === 1, `requests=${result.requests.length}`);
  check('round 1 request has no history yet', Array.isArray(result.requests[0].history) && result.requests[0].history.length === 0,
    JSON.stringify(result.requests[0].history));

  await page.evaluate((text) => window.__realtime.edgeqa.type(text), A1);
  await page.waitForFunction(
    (n) => {
      const s = window.__realtime.edgeqa.state;
      return s.answer === n && s.revealed === [...n].length;
    },
    A1,
    { timeout: 20000 }
  );
  await sleep(260); // last 180 ms per-char fade
  await page.screenshot({ path: path.join(OUT, 'edge-qa-1.png') });
  const round1 = await page.evaluate(readState);
  result.evidence.round1 = round1;
  printRound('round 1', round1);
  assertBars(round1.measure, 'bars round1');
  check(
    'bars round1 no text overflow (scrollWidth)',
    round1.leftOverflow <= 1 && round1.rightOverflow <= 1,
    `left>${round1.leftOverflow} right>${round1.rightOverflow}`
  );
  check('bars round1 HUD shows edge state', /双侧/.test(round1.edgeHud), round1.edgeHud);
  check('round 1 recorded no completed round yet', round1.rounds.length === 0, JSON.stringify(round1.rounds));

  /* ---- 2. keyboard clash (1–5 in input mode, then presets) -------- */
  const presetBefore = round1.preset;
  for (const k of ['1', '2', '3', '4', '5']) await page.keyboard.press(k);
  const A1K = A1 + '12345';
  await page.waitForFunction(
    (n) => {
      const s = window.__realtime.edgeqa.state;
      return s.answer === n && s.revealed === [...n].length;
    },
    A1K,
    { timeout: 20000 }
  ).catch(async (e) => {
    const snap = await page.evaluate(() => ({
      state: { ...window.__realtime.edgeqa.state },
      focused: document.hasFocus(),
      hidden: document.hidden,
    }));
    throw new Error(`1-5 wait failed: ${e.message} state=${JSON.stringify(snap)}`);
  });
  const afterDigits = await page.evaluate(readState);
  result.evidence.afterDigits = afterDigits;
  check('1–5 while typing are ordinary characters', afterDigits.state.answer === A1K, JSON.stringify(afterDigits.state.answer));
  check('1–5 while typing do NOT switch preset', afterDigits.preset === presetBefore, `preset=${afterDigits.preset} before=${presetBefore}`);

  await page.keyboard.press('Escape');
  await sleep(300);
  let st = await page.evaluate(readState);
  check('Esc leaves input mode', st.state.capturing === false, `capturing=${st.state.capturing}`);

  await page.keyboard.press('3');
  await sleep(500);
  st = await page.evaluate(readState);
  result.evidence.afterEsc3 = st;
  check('3 outside input mode switches preset', st.preset === 'P3', `preset=${st.preset}`);
  check('3 outside input mode did not append to answer', st.state.answer === A1K, JSON.stringify(st.state.answer));

  await page.keyboard.press('0');
  await sleep(400);
  st = await page.evaluate(readState);
  check('0 outside input mode returns to auto', st.auto === true, `auto=${st.auto}`);

  /* ---- 3. round 2: submit, history must carry round 1 ------------- */
  await page.keyboard.press('Enter'); // re-enter input mode
  await sleep(150);
  await page.keyboard.press('Enter'); // submit
  await sleep(1200);
  const midHold = await page.evaluate(() => window.__realtime.edgeqa.state.phase);
  check('hold: answer is still on screen after 1.2s', midHold === 'submitted', `phase=${midHold}`);
  await page.waitForFunction(
    (q) => {
      const s = window.__realtime.edgeqa.state;
      return s.phase === 'answering' && s.capturing === true && s.question === q && s.qRevealed === [...s.question].length;
    },
    Q2,
    { timeout: 30000 }
  ).catch(async (e) => {
    const snap = await page.evaluate(() => ({
      state: { ...window.__realtime.edgeqa.state },
      rounds: window.__realtime.edgeqa.rounds(),
      qtext: (document.getElementById('rt-qa-q') || {}).textContent,
      atext: (document.getElementById('rt-qa-a') || {}).textContent,
      focused: document.activeElement && document.activeElement.className,
    }));
    throw new Error(`Q2 wait failed: ${e.message} ${JSON.stringify(snap)} errors=${errors.join(' | ')}`);
  });
  const marks = await page.evaluate(() => ({ ...window.__realtime.edgeqa.state.marks }));
  result.evidence.marks = marks;
  const holdMs = marks.fadeAt - marks.submitAt;
  check('fade starts ~2000ms after submit', holdMs >= 1850 && holdMs <= 2800, `hold=${holdMs}ms`);
  check('right fade starts after left', marks.rightFadeAt - marks.fadeAt >= 450, `left->right=${marks.rightFadeAt - marks.fadeAt}ms`);
  check('next question waits for fade + gap', marks.askAt - marks.fadeAt >= 1500, `fade->ask=${marks.askAt - marks.fadeAt}ms`);
  check('round 1 was recorded on submit', result.requests.length === 2, `requests=${result.requests.length}`);
  const req2 = result.requests[1];
  result.evidence.request2 = req2;
  check(
    'round 2 POST carries round 1 history',
    Array.isArray(req2.history) && req2.history.length === 1 && req2.history[0].q === Q1 && req2.history[0].a === A1K,
    JSON.stringify(req2.history)
  );
  check('round 2 question differs from round 1', Q2 !== Q1, Q2);
  check('round 2 request still carries the current frame', req2.imageLen > 1000 && req2.imagePrefix.startsWith('data:image/jpeg'), `imageLen=${req2.imageLen}`);

  await page.evaluate((text) => window.__realtime.edgeqa.type(text), A2);
  await page.waitForFunction(
    (n) => {
      const s = window.__realtime.edgeqa.state;
      return s.answer === n && s.revealed === [...n].length;
    },
    A2,
    { timeout: 20000 }
  );
  await sleep(260);
  await page.screenshot({ path: path.join(OUT, 'edge-qa-2.png') });
  const round2 = await page.evaluate(readState);
  result.evidence.round2 = round2;
  printRound('round 2', round2);
  assertBars(round2.measure, 'bars round2');
  check('round 2 session has one completed round', round2.rounds.length === 1, JSON.stringify(round2.rounds));
  check(
    'round 2 session round equals round 1',
    round2.rounds.length === 1 && round2.rounds[0].q === Q1 && round2.rounds[0].a === A1K,
    JSON.stringify(round2.rounds)
  );
  check('round 2 HUD still says 双侧', /双侧/.test(round2.edgeHud), round2.edgeHud);
  check('two-round page had no console/page errors', errors.length === 0, errors.join(' | '));

  /* ---- 4. R resets the session (outside input mode) --------------- */
  await page.keyboard.press('Escape');
  await sleep(200);
  await page.keyboard.press('r');
  await page.waitForFunction(
    (q) => {
      const e = window.__realtime.edgeqa;
      const s = e.state;
      return s.phase === 'answering' && s.question === q && s.qRevealed === [...s.question].length && e.rounds().length === 0;
    },
    Q3,
    { timeout: 30000 }
  );
  const afterReset = await page.evaluate(readState);
  result.evidence.afterReset = afterReset;
  check('R clears the session', afterReset.rounds.length === 0, JSON.stringify(afterReset.rounds));
  check('R triggers a fresh request', result.requests.length === 3, `requests=${result.requests.length}`);
  check(
    'request after R has empty history',
    Array.isArray(result.requests[2].history) && result.requests[2].history.length === 0,
    JSON.stringify(result.requests[2].history)
  );

  /* ---- 5. narrow window -> degraded strip -------------------------- */
  await page.setViewportSize({ width: 760, height: 900 });
  await sleep(700);
  const FULL_ANSWER = '一二三四五六七八九十一二三四五六七八九十一二三四';
  const typed = await page.evaluate((text) => window.__realtime.edgeqa.type(text), FULL_ANSWER);
  if (typed !== FULL_ANSWER.length) {
    const snap = await page.evaluate(() => ({
      state: { ...window.__realtime.edgeqa.state },
      hidden: document.hidden,
      active: document.activeElement && document.activeElement.id,
    }));
    throw new Error(`strip fill accepted ${typed}/${FULL_ANSWER.length}, state=${JSON.stringify(snap)}`);
  }
  await page.waitForFunction(
    (n) => {
      const s = window.__realtime.edgeqa.state;
      return s.answer === n && s.revealed === [...n].length;
    },
    FULL_ANSWER,
    { timeout: 20000 }
  ).catch(async (e) => {
    const snap = await page.evaluate(() => ({ state: { ...window.__realtime.edgeqa.state }, hidden: document.hidden }));
    throw new Error(`strip fill timeout: ${e.message} state=${JSON.stringify(snap)}`);
  });
  await sleep(260);
  const stripState = await page.evaluate(readState);
  result.evidence.strip = stripState;
  printRound('strip', stripState);
  assertStrip(stripState.measure, 'strip');
  check(
    'strip 24-char answer still fits one line',
    stripState.measure.rightText.w <= stripState.measure.strip.w + 0.5,
    `${r1(stripState.measure.rightText.w)} <= ${r1(stripState.measure.strip.w)}`
  );
  check('strip HUD says degraded', /degraded/.test(stripState.edgeHud), stripState.edgeHud);
  check('strip HUD dataset=degraded', stripState.edgeHudState === 'degraded', stripState.edgeHudState);
  check('strip HUD EDGE row is visible', stripState.edgeHudVisible === true, `visible=${stripState.edgeHudVisible}`);
  // overflow:hidden/max-width make "width <= strip" self-fulfilling; check the
  // uncropped content size too.
  check(
    'strip no text overflow (scrollWidth)',
    stripState.leftOverflow <= 1 && stripState.rightOverflow <= 1,
    `left>${stripState.leftOverflow} right>${stripState.rightOverflow}`
  );
  await page.screenshot({ path: path.join(OUT, 'edge-qa-strip.png') });

  // Very short + narrow: the strip must still sit below the stage, not on it.
  await page.setViewportSize({ width: 375, height: 300 });
  await sleep(700);
  const small = await page.evaluate(readState);
  result.evidence.stripSmall = small;
  printRound('strip 375x300', small);
  assertStrip(small.measure, 'strip 375x300');
  check(
    '375x300 strip does not overlap the stage',
    small.measure.strip && small.measure.strip.y >= small.measure.stage.bottom - 0.5,
    small.measure.strip ? `strip.y=${r1(small.measure.strip.y)} stage.bottom=${r1(small.measure.stage.bottom)}` : 'no strip'
  );
  check('375x300 keeps the picture visible', small.stageVisibility !== 'hidden', `visibility=${small.stageVisibility}`);
  await context.close();

  /* ---- 6. /api/ask returns null -> local fallback question --------- */
  let errors2;
  ({ context, page, errors: errors2 } = await openPage(browser, {
    width: 1440,
    height: 900,
    query: '?qa=1',
    routeHandler: (route) =>
      route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: 'null' }),
  }));
  await page.waitForFunction(
    () => {
      const s = window.__realtime.edgeqa.state;
      return s.phase === 'answering' && s.source === 'fallback' && s.question.length > 0;
    },
    null,
    { timeout: 30000 }
  );
  const fb = await page.evaluate(readState);
  result.evidence.fallback = fb;
  check('null /api/ask falls back to a local question', fb.state.source === 'fallback' && fb.state.question.length > 0,
    `${fb.state.source}: ${fb.state.question}`);
  check('fallback is marked in the HUD', /兜底/.test(fb.edgeHud), fb.edgeHud);
  check('fallback EDGE row is visible', fb.edgeHudVisible === true, `visible=${fb.edgeHudVisible}`);
  check('fallback dataset state', fb.edgeHudState === 'fallback', fb.edgeHudState);
  check('fallback page had no console/page errors', errors2.length === 0, errors2.join(' | '));
  await context.close();

  await server.close();
} catch (err) {
  checks.push({ name: 'harness', pass: false, detail: String((err && err.stack) || err) });
  console.error('HARNESS ERROR', err);
} finally {
  if (browser) await browser.close().catch(() => {});
}

result.pass = checks.length > 0 && checks.every((c) => c.pass);
result.failed = checks.filter((c) => !c.pass).map((c) => c.name);
await fs.mkdir(OUT, { recursive: true });
await fs.writeFile(path.join(OUT, 'edge-qa.json'), JSON.stringify(result, null, 2));
console.log(`\n${result.pass ? 'PASS' : 'FAIL'} edgeqa — ${checks.filter((c) => c.pass).length}/${checks.length} checks`);
if (!result.pass) {
  console.log('failed:', result.failed.join(', '));
  process.exit(1);
}
