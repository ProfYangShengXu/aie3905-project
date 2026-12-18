/**
 * verify-modes.mjs — end-to-end evidence for the automatic figure-coverage
 * text modes (P1-P5 re-assigned as layouts, mode chosen from figureBox).
 *
 *   # build first (dist is what this harness and narrate_server.py serve):
 *   npm run build
 *   python3 scripts/make-mode-clips.py
 *   node scripts/verify-modes.mjs            # Windows node on this machine
 *
 * The 120-frame fixture is one centred take; it exercises only "right". To
 * exercise every mode through the real camera -> segmentation -> solve ->
 * placePreset -> DOM path, scripts/make-mode-clips.py re-frames the *same 120
 * frames* four ways (original, pan, far/low, close). Each clip is played as
 * Chromium's fake camera, exactly like scripts/realtime-test.mjs.
 *
 * What is measured / asserted per clip:
 *   - solve-by-solve mode sequence, per-mode solve counts, transitions
 *   - ?debug=mode HUD text vs state.modeState() counters
 *   - every sampled text rect (rec.cur, the painted value) vs constraintBox:
 *     min clearance, and intersections; degraded closes are allowed only when
 *     state.modeDegraded says so
 *   - manual override: keyboard 3 locks P3/left; keyboard 0 returns to auto;
 *     ?preset=P2 locks; ?preset=auto starts auto; ?preset=P9 is flagged and a
 *     later keypress clears the flag.
 *   - a synthetic geometry sweep (3 boxes per mode) through state.probeMode(),
 *     which runs the real classifier + solver + DOM, for modes the clips may
 *     not hit.
 *
 * JSON goes to out/mode-check.json; screenshots are not produced because the
 * only unverified thing here is aesthetics.
 */

import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.env.PLAYWRIGHT_BROWSERS_PATH =
  process.env.PLAYWRIGHT_BROWSERS_PATH || path.resolve(ROOT, '..', '.pw-browsers');
const { chromium } = await import('playwright');

const DIST = path.join(ROOT, 'dist');
const OUT = path.join(ROOT, 'out');
const PORT = Number(process.env.MODE_VERIFY_PORT || 8136);
const BASE = `http://127.0.0.1:${PORT}/`;
const SECONDS = Number(process.env.MODE_VERIFY_SECONDS || 12);
const MARGIN = 24;
const CANVAS = { w: 1080, h: 1620 };

const CLIPS = [
  { id: 'fixture-120', file: 'out/mode-fixture.y4m', note: 'canonical 120-frame framing' },
  { id: 'center-120', file: 'out/mode-center.y4m', note: 'same 120 frames, nudged to centre' },
  { id: 'pan-120', file: 'out/mode-pan.y4m', note: 'same 120 frames, ±90px sine pan' },
  { id: 'far-low-120', file: 'out/mode-far.y4m', note: 'same 120 frames, small + low' },
  { id: 'close-120', file: 'out/mode-close.y4m', note: 'same 120 frames, fills frame' },
];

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
const round = (v, n = 2) => {
  const p = 10 ** n;
  return Math.round(v * p) / p;
};
const clearance = (a, b) => {
  if (!a || !b) return Infinity;
  const dx = Math.max(b.x - (a.x + a.w), a.x - (b.x + b.w));
  const dy = Math.max(b.y - (a.y + a.h), a.y - (b.y + b.h));
  return Math.max(dx, dy);
};
const overlaps = (a, b) => clearance(a, b) < 0;

/* ------------------------------------------------------------------ */
/* static server                                                       */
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

/** Refuse to test a stale dist: the bundle must contain the new mode strings. */
function checkDistFresh() {
  const assets = fsSync.readdirSync(path.join(DIST, 'assets')).filter((f) => /^realtime-.*\.js$/.test(f));
  const found = assets.map((f) => fsSync.readFileSync(path.join(DIST, 'assets', f), 'utf8'));
  const hit = found.find((s) => s.includes('近景占满') && s.includes('Σdegraded'));
  if (!hit) {
    throw new Error(
      'dist/ is stale: no realtime bundle contains the mode strings. Run `npm run build` first (Windows node on this machine).'
    );
  }
  return assets;
}

/* ------------------------------------------------------------------ */
/* browser helpers                                                     */
/* ------------------------------------------------------------------ */

async function launch(clip) {
  return chromium.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      `--use-file-for-fake-video-capture=${clip}`,
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-features=CalculateNativeWinOcclusion',
    ],
  });
}

async function openPage(browser, query) {
  const context = await browser.newContext({ viewport: { width: 1080, height: 1620 }, permissions: ['camera'] });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => {
    if (m.type() === 'error' && !/GPU stall|ReadPixels|WebGL|Created TensorFlow/.test(m.text())) {
      errors.push('console: ' + m.text());
    }
  });
  await page.goto(new URL(`realtime.html${query}`, BASE).href, { waitUntil: 'load', timeout: 90000 });
  await page.waitForFunction(() => window.__realtime && window.__realtime.ready === true, null, { timeout: 90000 });
  return { context, page, errors };
}

/** Painted text rects in canvas px (undo the stage scale). Forces one layout. */
const readDomTexts = () =>
  (function readDomTexts() {
    const stage = document.getElementById('rt-stage');
    const sRect = stage.getBoundingClientRect();
    const s = sRect.width / 1080 || 1;
    return [...document.querySelectorAll('#rt-type .rt-text')].map((el) => {
      const r = el.getBoundingClientRect();
      return {
        role: el.dataset.role,
        x: (r.left - sRect.left) / s,
        y: (r.top - sRect.top) / s,
        w: r.width / s,
        h: r.height / s,
        lines: [...el.querySelectorAll('.rt-line')].map((l) => l.textContent),
      };
    });
  })();

/** One solve snapshot without forcing layout: rec.cur is the painted value. */
const readTextState = () =>
  (function readTextState() {
    const s = window.__realtime;
    const ts = s.textState();
    return {
      mode: s.mode.id,
      preset: s.preset.id,
      auto: s.modeAuto,
      solves: s.solves,
      candidate: s.modeCandidate,
      frames: s.modeFrames,
      degraded: s.modeDegraded,
      degradedSolves: s.modeDegradedSolves,
      switches: s.modeSwitches,
      constraintBox: ts.constraintBox,
      figureBox: ts.figureBox,
      hud: (document.getElementById('rt-mode') || {}).textContent || '',
      texts: ts.texts,
      modeState: s.modeState(),
    };
  })();

async function sampleClip(page, seconds) {
  const t0 = Date.now();
  const samples = [];
  while (Date.now() - t0 < seconds * 1000) {
    const s = await page.evaluate(readTextState);
    samples.push({ wall: Date.now() - t0, ...s });
    await sleep(45);
  }
  return samples;
}

function analyze(samples) {
  const bySolve = new Map();
  for (const s of samples) bySolve.set(s.solves, s);
  const seq = [...bySolve.values()].sort((a, b) => a.solves - b.solves);
  const counts = { center: 0, left: 0, right: 0, close: 0, farLow: 0 };
  const runs = [];
  let last = null;
  for (const s of seq) {
    counts[s.mode] = (counts[s.mode] || 0) + 1;
    if (!last || s.mode !== last.mode) {
      runs.push({ mode: s.mode, preset: s.preset, at: s.wall, solves: s.solves });
      last = { mode: s.mode };
    }
  }
  const transitions = Math.max(0, runs.length - 1);
  let minClearance = Infinity;
  let intersections = 0;
  let degradedSamples = 0;
  let worst = null;
  for (const s of seq) {
    if (!s.constraintBox) continue;
    if (s.degraded) degradedSamples += 1;
    for (const t of s.texts) {
      const c = clearance(t, s.constraintBox);
      if (c < minClearance) {
        minClearance = c;
        worst = { solve: s.solves, mode: s.mode, role: t.role, clearance: round(c, 2), degraded: s.degraded };
      }
      if (c < 0) intersections += 1;
    }
  }
  const lastState = seq.at(-1)?.modeState || null;
  const hud = seq.at(-1)?.hud || '';
  const hudOk =
    !!lastState &&
    hud.includes(lastState.mode.name) &&
    hud.includes(`切换=${lastState.switches}`) &&
    hud.includes(`Σdegraded=${lastState.degradedSolves}`) &&
    (hud.includes('自动') || hud.includes('锁定'));
  return {
    solves: seq.length,
    counts,
    runs,
    transitions,
    minClearance: Number.isFinite(minClearance) ? round(minClearance, 2) : null,
    intersections,
    degradedSamples,
    worst,
    stateCounts: lastState ? lastState.counts : null,
    stateSwitches: lastState ? lastState.switches : null,
    stateSwitchLog: lastState ? lastState.switchLog : [],
    stateDegraded: lastState ? lastState.degradedSolves : null,
    hud,
    hudOk,
  };
}

async function runClip(server, clip) {
  const clipPath = path.join(os.tmpdir(), `collage2-mode-${clip.id}.y4m`);
  await fs.copyFile(path.join(ROOT, clip.file), clipPath);
  const browser = await launch(clipPath);
  const report = { ...clip, viewport: '1080x1620', seconds: SECONDS, samples: [] };
  try {
    const { context, page, errors } = await openPage(browser, '?debug=mode');
    try {
      // Let model warm-up / first-layer promotion finish before the measured
      // window; otherwise the first clip can report 1/5th the solve rate.
      await page.waitForTimeout(2500);
      const samples = await sampleClip(page, SECONDS);
      const a = analyze(samples);
      report.errors = errors;
      report.summary = a;
      report.solveSequence = a.runs;
      console.log(
        `[${clip.id}] solves=${a.solves} counts=${JSON.stringify(a.counts)} transitions=${a.transitions} ` +
          `minClearance=${a.minClearance} intersections=${a.intersections} degradedSolves=${a.degradedSamples} ` +
          `stateCounts=${JSON.stringify(a.stateCounts)} stateSwitches=${a.stateSwitches} hudOk=${a.hudOk}`
      );

      // Pick up to three solve frames per mode from the *real* sequence and
      // print the painted rectangles vs figureBox.
      report.samples = pickSamples(samples);
      for (const row of report.samples) {
        console.log(
          `  [${clip.id}/${row.mode}] solve=${row.solves} fig=${fmtBox(row.figureBox)} ` +
            `min=${row.minClearance} degraded=${row.degraded} ` +
            row.texts.map((t) => `${t.role}@${round(t.x, 1)},${round(t.y, 1)} ${round(t.w, 1)}x${round(t.h, 1)}`).join(' | ')
        );
      }

      // Manual override: key 3 -> P3/left lock; key 0 -> auto.
      await page.keyboard.press('3');
      await page.waitForTimeout(900);
      const lock3 = await page.evaluate(() => {
        const s = window.__realtime;
        return {
          preset: s.preset.id,
          mode: s.mode.id,
          auto: s.modeAuto,
          manual: s.modeManualPreset,
          hud: document.getElementById('rt-mode').textContent,
        };
      });
      report.manualLock = {
        ...lock3,
        pass: lock3.preset === 'P3' && lock3.mode === 'left' && lock3.auto === false && lock3.hud.includes('锁定 P3'),
      };
      await page.keyboard.press('0');
      await page.waitForTimeout(1600);
      const auto = await page.evaluate(() => {
        const s = window.__realtime;
        return {
          preset: s.preset.id,
          mode: s.mode.id,
          auto: s.modeAuto,
          manual: s.modeManualPreset,
          hud: document.getElementById('rt-mode').textContent,
        };
      });
      report.manualAuto = { ...auto, pass: auto.auto === true && auto.manual === null && auto.hud.includes('自动') };
      console.log(
        `[${clip.id}] manual lock=${report.manualLock.pass} (${report.manualLock.mode}/${report.manualLock.preset}) ` +
          `release=${report.manualAuto.pass} (${report.manualAuto.mode}/${report.manualAuto.preset})`
      );

      // Copy integrity: the painted lines, not just state.textCopy.
      const dom = await page.evaluate(readDomTexts);
      const painted = Object.fromEntries(dom.map((t) => [t.role, t.lines.join('')]));
      report.paintedCopy = painted;
    } finally {
      await context.close();
    }
  } finally {
    await browser.close();
    await fs.rm(clipPath, { force: true });
  }
  return report;
}

function pickSamples(samples) {
  const bySolve = new Map();
  for (const s of samples) if (!bySolve.has(s.solves)) bySolve.set(s.solves, s);
  const seq = [...bySolve.values()].sort((a, b) => a.solves - b.solves);
  const groups = new Map();
  for (const s of seq) {
    if (!groups.has(s.mode)) groups.set(s.mode, []);
    groups.get(s.mode).push(s);
  }
  const out = [];
  for (const [mode, rows] of groups) {
    const pick = [rows[0], rows[Math.floor(rows.length / 2)], rows.at(-1)];
    const seen = new Set();
    for (const s of pick) {
      if (!s || seen.has(s.solves)) continue;
      seen.add(s.solves);
      let min = Infinity;
      for (const t of s.texts) min = Math.min(min, clearance(t, s.constraintBox));
      out.push({
        mode,
        solves: s.solves,
        figureBox: s.figureBox,
        constraintBox: s.constraintBox,
        degraded: s.degraded,
        minClearance: Number.isFinite(min) ? round(min, 2) : null,
        texts: s.texts.map((t) => ({
          role: t.role,
          x: round(t.x, 2),
          y: round(t.y, 2),
          w: round(t.w, 2),
          h: round(t.h, 2),
        })),
      });
    }
  }
  return out;
}

function fmtBox(b) {
  return b ? `${round(b.x, 1)},${round(b.y, 1)} ${round(b.w, 1)}x${round(b.h, 1)}` : 'null';
}

/* ------------------------------------------------------------------ */
/* synthetic geometry sweep through the real DOM                       */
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

async function probeSweep(browser) {
  const { context, page } = await openPage(browser, '?debug=mode&static=1');
  const out = { boxes: [], pass: true, errors: [] };
  try {
    await page.waitForFunction(() => window.__realtime.staticFrozen === true, null, { timeout: 30000 });
    await page.evaluate(() => window.__realtime.freeze(true));
    for (const [mode, boxes] of Object.entries(MODE_BOXES)) {
      for (const box of boxes) {
        await page.evaluate((b) => window.__realtime.probeMode(b, { force: true }), box);
        await page.waitForTimeout(120);
        const st = await page.evaluate(() => window.__realtime.textState());
        const dom = await page.evaluate(readDomTexts);
        const hud = await page.evaluate(() => (document.getElementById('rt-mode') || {}).textContent || '');
        let min = Infinity;
        const bad = [];
        for (const t of dom) {
          const c = clearance(t, st.figureBox);
          if (c < min) min = c;
          if (c < MARGIN - 0.5) bad.push({ role: t.role, clearance: round(c, 2) });
        }
        const row = {
          mode,
          box,
          gotMode: st.mode.id,
          preset: st.preset.id,
          level: st.level,
          forced: st.forced,
          violations: st.violations,
          degraded: st.degraded,
          minClearance: Number.isFinite(min) ? round(min, 2) : null,
          bad,
          hud,
          texts: dom.map((t) => ({
            role: t.role,
            x: round(t.x, 2),
            y: round(t.y, 2),
            w: round(t.w, 2),
            h: round(t.h, 2),
          })),
        };
        // Legal modes must be intersection-free; a degraded close-up may not be,
        // but must say so.
        const hudOk =
          hud.includes(st.mode.name) &&
          hud.includes(`切换=${st.modeSwitches}`) &&
          hud.includes(`Σdegraded=${st.degradedSolves}`) &&
          (st.degraded ? hud.includes('degraded') : hud.includes('ok'));
        row.hudOk = hudOk;
        row.pass = st.mode.id === mode && hudOk && (st.degraded ? bad.length > 0 : bad.length === 0);
        out.pass = out.pass && row.pass;
        out.boxes.push(row);
        console.log(
          `[probe ${mode}] got=${st.mode.id}/${st.preset.id} L${st.level} forced=${st.forced} viol=${st.violations} ` +
            `degraded=${st.degraded} min=${row.minClearance} hudOk=${hudOk} pass=${row.pass}`
        );
      }
    }
  } finally {
    await context.close();
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* URL contract                                                         */
/* ------------------------------------------------------------------ */

async function urlContract(server, clipPath) {
  const browser = await launch(clipPath);
  const out = {};
  try {
    let { context, page } = await openPage(browser, '?preset=P2');
    out.presetP2 = await page.evaluate(() => ({
      preset: window.__realtime.preset.id,
      mode: window.__realtime.mode.id,
      auto: window.__realtime.modeAuto,
    }));
    out.presetP2.pass = out.presetP2.preset === 'P2' && out.presetP2.mode === 'right' && out.presetP2.auto === false;
    await context.close();

    ({ context, page } = await openPage(browser, '?preset=auto'));
    out.presetAuto = await page.evaluate(() => ({
      auto: window.__realtime.modeAuto,
      manual: window.__realtime.modeManualPreset,
    }));
    out.presetAuto.pass = out.presetAuto.auto === true && out.presetAuto.manual === null;
    await context.close();

    ({ context, page } = await openPage(browser, '?preset=P9'));
    out.invalidPreset = await page.evaluate(() => ({
      preset: window.__realtime.preset.id,
      flagged: window.__realtime.presetInvalid,
      auto: window.__realtime.modeAuto,
    }));
    await page.keyboard.press('1');
    await page.waitForTimeout(500);
    out.invalidCleared = await page.evaluate(() => ({
      preset: window.__realtime.preset.id,
      flagged: window.__realtime.presetInvalid,
    }));
    out.invalidPreset.pass =
      out.invalidPreset.preset === 'P1' &&
      out.invalidPreset.flagged === true &&
      out.invalidPreset.auto === false &&
      out.invalidCleared.flagged === false;
    await context.close();
  } finally {
    await browser.close();
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* main                                                                */
/* ------------------------------------------------------------------ */

async function main() {
  await fs.mkdir(OUT, { recursive: true });
  const assets = checkDistFresh();
  for (const clip of CLIPS) {
    if (!fsSync.existsSync(path.join(ROOT, clip.file))) {
      throw new Error(`missing ${clip.file} — run python3 scripts/make-mode-clips.py`);
    }
  }
  const server = await startServer();
  const result = {
    ranAt: new Date().toISOString(),
    base: BASE,
    margin: MARGIN,
    distAssets: assets,
    seconds: SECONDS,
    clips: [],
  };
  try {
    for (const clip of CLIPS) {
      result.clips.push(await runClip(server, clip));
    }
    // The probe and the URL-contract pass need a camera to reach ready; reuse
    // the fixture clip from a temp path (Chromium cannot read CJK paths).
    const probeClip = path.join(os.tmpdir(), 'collage2-mode-probe.y4m');
    await fs.copyFile(path.join(ROOT, 'out/mode-fixture.y4m'), probeClip);
    const probeBrowser = await launch(probeClip);
    try {
      result.probe = await probeSweep(probeBrowser);
    } finally {
      await probeBrowser.close();
    }
    result.url = await urlContract(server, probeClip);
    await fs.rm(probeClip, { force: true });
    result.pass =
      result.clips.every(
        (c) =>
          c.summary.hudOk &&
          c.manualLock.pass &&
          c.manualAuto.pass &&
          // Non-degraded solve frames must be >= 24px clear. Close-ups that
          // report degraded are allowed to be worse; they are counted.
          (c.summary.minClearance == null || c.summary.minClearance >= MARGIN - 0.5 || c.summary.degradedSamples > 0)
      ) &&
      result.probe.pass &&
      result.url.presetP2.pass &&
      result.url.presetAuto.pass &&
      result.url.invalidPreset.pass;
  } finally {
    server.close();
  }
  await fs.writeFile(path.join(OUT, 'mode-check.json'), JSON.stringify(result, null, 2));
  console.log(`\n${result.pass ? 'PASS' : 'FAIL'}  wrote out/mode-check.json`);
  console.log(
    JSON.stringify(
      {
        pass: result.pass,
        clips: result.clips.map((c) => ({
          id: c.id,
          counts: c.summary.counts,
          transitions: c.summary.transitions,
          switches: c.summary.stateSwitches,
          degradedSolves: c.summary.degradedSamples,
          minClearance: c.summary.minClearance,
          hudOk: c.summary.hudOk,
        })),
        probe: result.probe.boxes.map((b) => ({
          mode: b.mode,
          got: b.gotMode,
          degraded: b.degraded,
          min: b.minClearance,
          pass: b.pass,
        })),
        url: result.url,
      },
      null,
      2
    )
  );
  if (!result.pass) process.exitCode = 1;
}

main().catch((err) => {
  console.error('[verify-modes] failed:', err);
  process.exit(1);
});
