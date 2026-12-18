/**
 * verify-realtime.mjs — evidence generator for the text-preset + fps work.
 *
 *   node scripts/verify-realtime.mjs --fps            # HUD fps, before/after
 *   node scripts/verify-realtime.mjs --presets         # 5 presets + static
 *   node scripts/verify-realtime.mjs --all
 *
 * It serves the *built* `dist/` (the same directory narrate_server.py serves on
 * 8127 — only the port differs) and drives bundled Chromium with a fake camera
 * fed by out/camera-demo.y4m, exactly like scripts/realtime-test.mjs.
 *
 * Every number is measured in this run. Nothing is copied from a previous run.
 * JSON goes to out/preset-fps.json and out/preset-check.json.
 *
 * ── fps measurement method ───────────────────────────────────────────────
 * The number reported is the one the HUD shows: `state.fps`, i.e. 1000/mean
 * of consecutive requestAnimationFrame timestamp deltas, after resetMetrics()
 * and after a warm-up. Windows are 10 s, three runs, same browser build, same
 * 1280x900 viewport, same fake-camera clip, `?narrate` off.
 *
 * rAF deltas are the frame period, not this page's JS cost; that is why the
 * run also records state.solveMs / state.segmentMs / state.renderMs and a
 * Long Animation Frame observer (styleAndLayoutStart - renderStart), plus
 * four attribution runs that hide one layer each (`--fps`).
 */

import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.env.PLAYWRIGHT_BROWSERS_PATH =
  process.env.PLAYWRIGHT_BROWSERS_PATH || path.resolve(ROOT, '..', '.pw-browsers');

const { chromium } = await import('playwright');
const sharp = (await import('sharp')).default;

// `--dist <path>` lets the same harness measure the pre-change build kept in
// ../.collage2-backup-*/dist, so "before" and "after" use identical method.
const distArg = process.argv.findIndex((a) => a === '--dist');
const DIST = distArg >= 0 ? path.resolve(process.argv[distArg + 1]) : path.join(ROOT, 'dist');
const OUT = path.join(ROOT, 'out');
const CLIP = path.join(OUT, 'camera-demo.y4m');
const PORT = Number(process.env.VERIFY_PORT || 8134);
const BASE = `http://127.0.0.1:${PORT}/`;

const ARGS = [
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--use-fake-device-for-media-stream',
  '--use-fake-ui-for-media-stream',
  '--autoplay-policy=no-user-gesture-required',
  // Measurement hygiene: without these, Chromium can background/occlude the
  // page and rAF stops for seconds, which shows up as a 4 s "frame delta" and
  // destroys the window. The demo itself is never backgrounded.
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-features=CalculateNativeWinOcclusion',
];

const argv = new Set(process.argv.slice(2));
const MODE = argv.has('--ab')
  ? 'ab'
  : argv.has('--fps')
    ? 'fps'
    : argv.has('--presets')
      ? 'presets'
      : argv.has('--all')
        ? 'all'
        : 'all';
const beforeArgIndex = process.argv.findIndex((a) => a === '--before');
const BEFORE_DIST = beforeArgIndex >= 0 ? path.resolve(process.argv[beforeArgIndex + 1]) : path.resolve(ROOT, '..', '.collage2-backup-20261103-193730', 'dist');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round = (v, n = 2) => {
  const p = 10 ** n;
  return Math.round(v * p) / p;
};
const mean = (arr) => (arr.length ? arr.reduce((s, v) => s + v, 0) / arr.length : 0);

/* ------------------------------------------------------------------ */
/* static server for dist/                                             */
/* ------------------------------------------------------------------ */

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
  '.y4m': 'video/x-yuv4mpeg',
};

function startServer(directory = DIST, port = PORT) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, `http://127.0.0.1:${port}/`);
      let file = path.join(directory, decodeURIComponent(url.pathname));
      if (url.pathname === '/' || !path.extname(file)) file = path.join(directory, 'index.html');
      if (!file.startsWith(directory)) {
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
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

/* ------------------------------------------------------------------ */
/* browser helpers                                                     */
/* ------------------------------------------------------------------ */

async function launch(clip) {
  return chromium.launch({ headless: true, args: [...ARGS, `--use-file-for-fake-video-capture=${clip}`] });
}

async function openPage(browser, query, viewport, base = BASE) {
  const context = await browser.newContext({ viewport, permissions: ['camera'] });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => {
    if (m.type() === 'error' && !/GPU stall|ReadPixels|WebGL/.test(m.text())) errors.push('console: ' + m.text());
  });
  await page.goto(new URL(`realtime.html${query}`, base).href, { waitUntil: 'load', timeout: 60000 });
  await page.waitForFunction(() => window.__realtime && window.__realtime.ready === true, null, { timeout: 90000 });
  return { context, page, errors };
}

const perfMetrics = async (context, page) => {
  const cdp = await context.newCDPSession(page);
  await cdp.send('Performance.enable');
  const m = await cdp.send('Performance.getMetrics');
  return Object.fromEntries(m.metrics.map((x) => [x.name, x.value]));
};

function frameStats(deltas) {
  const sorted = deltas.slice().sort((a, b) => a - b);
  const n = sorted.length;
  const pct = (p) => sorted[Math.min(n - 1, Math.floor(n * p))];
  return {
    samples: n,
    fps: round(1000 / mean(deltas), 1),
    avgMs: round(mean(deltas), 2),
    p50Ms: round(pct(0.5), 2),
    p75Ms: round(pct(0.75), 2),
    p95Ms: round(pct(0.95), 2),
    p99Ms: round(pct(0.99), 2),
    maxMs: round(sorted[n - 1], 2),
    longFrames: deltas.filter((d) => d > 33.34).length,
    droppedFrames: deltas.filter((d) => d > pct(0.5) * 1.5).length,
  };
}

async function installLoaf(page) {
  await page.evaluate(() => {
    window.__loaf = [];
    try {
      window.__loafObs = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          window.__loaf.push({
            duration: e.duration,
            blockingDuration: e.blockingDuration,
            renderStart: e.renderStart,
            styleAndLayoutStart: e.styleAndLayoutStart,
            startTime: e.startTime,
          });
        }
      });
      window.__loafObs.observe({ type: 'long-animation-frame', buffered: false });
    } catch (e) {
      window.__loaf = null;
    }
  });
}

function loafStats(entries) {
  if (!Array.isArray(entries)) return { supported: false };
  const layout = entries
    .filter((e) => e.styleAndLayoutStart > 0 && e.renderStart > 0)
    .map((e) => e.styleAndLayoutStart - e.renderStart);
  return {
    supported: true,
    count: entries.length,
    durationMeanMs: round(mean(entries.map((e) => e.duration)), 1),
    durationMaxMs: entries.length ? round(Math.max(...entries.map((e) => e.duration)), 1) : 0,
    styleLayoutMeanMs: round(mean(layout), 1),
    styleLayoutMaxMs: layout.length ? round(Math.max(...layout), 1) : 0,
  };
}

/**
 * Count style writes per property over a short window. This is the low-noise
 * counterpart of the fps number: it is independent of how the OS schedules the
 * renderer. The observer itself costs, so it runs for 2 s *after* the frame
 * window, never inside it.
 */
async function styleWrites(page, ms = 2000) {
  await page.evaluate(() => {
    window.__props = {};
    const parse = (str) => {
      const o = {};
      (str || '').split(';').forEach((part) => {
        const i = part.indexOf(':');
        if (i > 0) o[part.slice(0, i).trim()] = part.slice(i + 1).trim();
      });
      return o;
    };
    const obs = new MutationObserver((muts) => {
      for (const m of muts) {
        if (m.type !== 'attributes' || m.attributeName !== 'style') continue;
        const a = parse(m.oldValue);
        const b = parse(m.target.getAttribute('style'));
        for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
          if (a[k] !== b[k]) window.__props[k] = (window.__props[k] || 0) + 1;
        }
      }
    });
    obs.observe(document.getElementById('rt-figure'), { subtree: true, attributes: true, attributeOldValue: true, attributeFilter: ['style'] });
    obs.observe(document.getElementById('rt-type'), { subtree: true, attributes: true, attributeOldValue: true, attributeFilter: ['style'] });
    window.__obs = obs;
  });
  await sleep(ms);
  const props = await page.evaluate(() => {
    window.__obs.disconnect();
    return window.__props;
  });
  return { windowMs: ms, props, total: Object.values(props).reduce((a, b) => a + b, 0) };
}

/** One steady-state window: reset counters, wait, read the HUD's own numbers. */
async function measureWindow(page, ms) {
  await page.evaluate(() => window.__realtime.resetMetrics());
  await installLoaf(page);
  const t0 = Date.now();
  await sleep(ms);
  const wallMs = Date.now() - t0;
  const deltas = await page.evaluate(() => window.__realtime.frameDeltas());
  const loaf = await page.evaluate(() => window.__loaf);
  const state = await page.evaluate(() => JSON.parse(JSON.stringify(window.__realtime)));
  const stats = frameStats(deltas);
  return {
    ...stats,
    wallMs,
    frames: deltas.length,
    // The HUD's value, kept separately so a delta between the two is visible.
    hudFps: state.fps,
    solveMs: state.solveMs,
    solveMsMax: state.solveMsMax,
    figureMs: state.figureMs,
    textMs: state.textMs,
    segmentMs: state.segmentMs,
    segmentMsMax: state.segmentMsMax,
    renderMs: state.renderMs,
    renderMsMax: state.renderMsMax,
    solves: state.solves,
    segments: state.segments,
    visibleBars: state.visibleBars,
    visibleGlyphs: state.visibleGlyphs,
    visibleTexts: state.visibleTexts,
    loaf: loafStats(loaf),
  };
}

/* ------------------------------------------------------------------ */
/* fps pass                                                            */
/* ------------------------------------------------------------------ */

async function fpsPass(clip, runs = 5, windowMs = 8000) {
  // One browser per run: reusing a browser across contexts accumulated stalls
  // in testing (one run ended with a 4.5 s rAF gap).
  const report = { viewport: '1280x900', clip: path.basename(CLIP), runs: [], windowMs, requestedRuns: runs };
  for (let i = 0; i < runs; i++) {
    const browser = await launch(clip);
    try {
      const { context, page, errors } = await openPage(browser, '', { width: 1280, height: 900 });
      try {
        await page.waitForTimeout(3000); // warm-up: model + fonts + first layers
        const m0 = await perfMetrics(context, page);
        const win = await measureWindow(page, windowMs);
        const m1 = await perfMetrics(context, page);
        // A rAF gap > 250 ms is the renderer being throttled/frozen, not the
        // page's own cost. Keep the sample but flag it; the median uses clean
        // windows and the report says how many were discarded.
        const stalled = win.maxMs > 250;
        report.runs.push({
          run: i + 1,
          stalled,
          errors,
          ...win,
          layoutCount: m1.LayoutCount - m0.LayoutCount,
          recalcStyleCount: m1.RecalcStyleCount - m0.RecalcStyleCount,
          scriptMs: round((m1.ScriptDuration - m0.ScriptDuration) * 1000, 1),
          taskMs: round((m1.TaskDuration - m0.TaskDuration) * 1000, 1),
        });
        console.log(
          `[fps run ${i + 1}] ${win.fps} fps  p50 ${win.p50Ms}  p95 ${win.p95Ms}  max ${win.maxMs}  ` +
            `long ${win.longFrames}  solve ${win.solveMs}ms(${win.solveMsMax})  seg ${win.segmentMs}ms(${win.segmentMsMax})  ` +
            `style ${report.runs[i].recalcStyleCount}  loaf ${win.loaf.count || 0}${stalled ? '  STALLED' : ''}`
        );
      } finally {
        await context.close();
      }
    } finally {
      await browser.close();
    }
  }
  const cleanAll = report.runs.filter((r) => !r.stalled && r.samples > 100);
  const clean = cleanAll.length ? cleanAll : report.runs.filter((r) => r.samples > 100);
  report.cleanRuns = cleanAll.length;
  report.median = {
    fps: round(median(clean.map((r) => r.fps)), 1),
    p50Ms: round(median(clean.map((r) => r.p50Ms)), 2),
    p95Ms: round(median(clean.map((r) => r.p95Ms)), 2),
    p99Ms: round(median(clean.map((r) => r.p99Ms)), 2),
    longFrames: Math.round(median(clean.map((r) => r.longFrames))),
    recalcStyleCount: Math.round(median(clean.map((r) => r.recalcStyleCount))),
    solveMs: round(median(clean.map((r) => r.solveMs)), 2),
    segmentMs: round(median(clean.map((r) => r.segmentMs)), 2),
    hudFps: round(median(clean.map((r) => r.hudFps)), 1),
  };
  return report;
}

/**
 * Interleaved A/B fps pass. The VM this runs on steals CPU unpredictably, so a
 * single before/after pair is not trustworthy; alternating the two builds in
 * the same wall-clock window makes drift hit both equally. Reported value is
 * the median of clean windows (no rAF gap > 250 ms), plus the deterministic
 * counters (style writes, solve ms, recalc-style count) that do not depend on
 * scheduling.
 */
async function abPass(clip, sides, rounds = 6, windowMs = 6000) {
  const report = { viewport: '1280x900', windowMs, rounds, sides: {}, loadAtStart: os.loadavg().map((v) => round(v, 2)) };
  const samples = new Map(sides.map((x) => [x.label, []]));
  for (let r = 0; r < rounds; r++) {
    const seq = r % 2 === 0 ? sides : sides.slice().reverse();
    for (const side of seq) {
      const browser = await launch(clip);
      try {
        const { context, page, errors } = await openPage(browser, side.query || '', { width: 1280, height: 900 }, side.base);
        try {
          await page.waitForTimeout(3000);
          const m0 = await perfMetrics(context, page);
          const win = await measureWindow(page, windowMs);
          const m1 = await perfMetrics(context, page);
          const writes = await styleWrites(page, 2000);
          const writesPerFrame = win.frames ? round(writes.total / win.frames, 2) : null;
          const row = {
            round: r + 1,
            stalled: win.maxMs > 250,
            errors,
            ...win,
            writesTotal: writes.total,
            writesProps: writes.props,
            writesPerFrame,
            layoutCount: m1.LayoutCount - m0.LayoutCount,
            recalcStyleCount: m1.RecalcStyleCount - m0.RecalcStyleCount,
          };
          samples.get(side.label).push(row);
          console.log(
            `[ab r${r + 1} ${side.label}] ${win.fps} fps p50 ${win.p50Ms} p95 ${win.p95Ms} max ${win.maxMs} ` +
              `solve ${win.solveMs}ms seg ${win.segmentMs}ms writes ${writes.total} (${writesPerFrame}/frame) recalc ${row.recalcStyleCount}` +
              `${row.stalled ? ' STALLED' : ''}`
          );
        } finally {
          await context.close();
        }
      } finally {
        await browser.close();
      }
    }
  }
  for (const side of sides) {
    const rows = samples.get(side.label);
    const clean = rows.filter((x) => !x.stalled && x.samples > 50);
    const pick = clean.length ? clean : rows;
    report.sides[side.label] = {
      dist: side.dist,
      runs: rows.length,
      cleanRuns: clean.length,
      perRunFps: rows.map((x) => x.fps),
      stalls: rows.filter((x) => x.stalled).length,
      median: {
        fps: round(median(pick.map((x) => x.fps)), 1),
        hudFps: round(median(pick.map((x) => x.hudFps)), 1),
        p50Ms: round(median(pick.map((x) => x.p50Ms)), 2),
        p75Ms: round(median(pick.map((x) => x.p75Ms)), 2),
        p95Ms: round(median(pick.map((x) => x.p95Ms)), 2),
        p99Ms: round(median(pick.map((x) => x.p99Ms)), 2),
        maxMs: round(median(pick.map((x) => x.maxMs)), 1),
        longFrames: Math.round(median(pick.map((x) => x.longFrames))),
        solveMs: round(median(pick.map((x) => x.solveMs)), 2),
        solveMsMax: round(median(pick.map((x) => x.solveMsMax)), 1),
        textMs: round(median(pick.map((x) => x.textMs)), 2),
        segmentMs: round(median(pick.map((x) => x.segmentMs)), 2),
        writesTotal: Math.round(median(pick.map((x) => x.writesTotal))),
        writesPerFrame: round(median(pick.map((x) => x.writesPerFrame)), 2),
        recalcStyleCount: Math.round(median(pick.map((x) => x.recalcStyleCount))),
      },
    };
  }
  report.loadAtEnd = os.loadavg().map((v) => round(v, 2));
  const diff = (from, to) => {
    const b = report.sides[from].median;
    const a = report.sides[to].median;
    return {
      from,
      to,
      fps: round(a.fps - b.fps, 1),
      fpsFrom: b.fps,
      fpsTo: a.fps,
      fpsPct: b.fps ? round(((a.fps - b.fps) / b.fps) * 100, 1) : null,
      p95Ms: round(a.p95Ms - b.p95Ms, 2),
      longFrames: a.longFrames - b.longFrames,
      solveMs: round(a.solveMs - b.solveMs, 2),
      writesPerFrame: round(a.writesPerFrame - b.writesPerFrame, 2),
    };
  };
  report.delta = [];
  if (report.sides.before && report.sides.after) report.delta.push(diff('before', 'after'));
  if (report.sides.after20 && report.sides.after) report.delta.push(diff('after20', 'after'));
  if (report.sides.before && report.sides.after20) report.delta.push(diff('before', 'after20'));
  return report;
}

const median = (arr) => {
  const s = arr.slice().sort((a, b) => a - b);
  const n = s.length;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
};

/**
 * Attribution: hide one layer at a time and re-measure. Hiding a layer removes
 * its paint/composite cost but leaves the JS (solve / segment / style writes)
 * untouched, so the drop in frame time is that layer's share of the frame.
 * `will-change:auto` keeps layout and JS identical but drops the per-component
 * compositor layers — it isolates the 433-layer cost.
 */
async function attributionPass(clip, ms = 4000, rounds = 3) {
  // Interleaved conditions on ONE page: hiding a layer removes its paint or
  // composite cost but leaves the JS (solve / segment / style writes) intact,
  // so the frame-time difference is that layer's share of the frame. Running
  // the conditions in forward then reverse order makes machine-load drift hit
  // every condition roughly equally; the reported value is the per-condition
  // median over all rounds.
  const experiments = [
    { id: 'control', css: null },
    { id: 'no-video', css: '#rt-video{display:none!important}' },
    { id: 'no-figure-layer', css: '#rt-figure{display:none!important}' },
    { id: 'no-text-layer', css: '#rt-type{display:none!important}' },
    { id: 'no-will-change', css: '#rt-figure *,#rt-type *{will-change:auto!important}' },
    { id: 'no-grain-vignette', css: '.rt-grain,.rt-vignette{display:none!important}' },
  ];
  const browser = await launch(clip);
  const samples = new Map(experiments.map((e) => [e.id, []]));
  try {
    const { context, page } = await openPage(browser, '', { width: 1280, height: 900 });
    try {
      await page.waitForTimeout(3000);
      const order = [...experiments];
      for (let r = 0; r < rounds; r++) {
        const seq = r % 2 === 0 ? order : order.slice().reverse();
        for (const exp of seq) {
          let handle = null;
          if (exp.css) handle = await page.addStyleTag({ content: exp.css });
          await page.waitForTimeout(400);
          const win = await measureWindow(page, ms);
          if (win.maxMs <= 250) samples.get(exp.id).push(win);
          else console.log(`[attribution r${r + 1} ${exp.id}] discarded (stall ${win.maxMs}ms)`);
          if (handle) await handle.evaluate((el) => el.remove());
          await page.waitForTimeout(250);
          console.log(
            `[attribution r${r + 1} ${exp.id}] ${win.fps} fps p50 ${win.p50Ms} p95 ${win.p95Ms} long ${win.longFrames}`
          );
        }
      }
    } finally {
      await context.close();
    }
  } finally {
    await browser.close();
  }
  const out = [];
  for (const exp of experiments) {
    const wins = samples.get(exp.id);
        const usable = wins.length ? wins : samples.get(exp.id).length ? [] : [];
        const picked = wins;
        out.push({
      id: exp.id,
      rounds: picked.length,
      fps: picked.length ? round(median(picked.map((w) => w.fps)), 1) : null,
      p50Ms: picked.length ? round(median(picked.map((w) => w.p50Ms)), 2) : null,
      p95Ms: picked.length ? round(median(picked.map((w) => w.p95Ms)), 2) : null,
      longFrames: picked.length ? Math.round(median(picked.map((w) => w.longFrames))) : null,
      solveMs: picked.length ? round(median(picked.map((w) => w.solveMs)), 2) : null,
      segmentMs: picked.length ? round(median(picked.map((w) => w.segmentMs)), 2) : null,
      perRoundFps: wins.map((w) => w.fps),
    });
  }
  const base = out.find((x) => x.id === 'control');
  for (const o of out) o.fpsDelta = base && base.fps ? round(o.fps - base.fps, 1) : null;
  return { windowMs: ms, rounds, viewport: '1280x900', experiments: out };
}

/* ------------------------------------------------------------------ */
/* preset pass (needs ?preset / ?static support in src/realtime.js)     */
/* ------------------------------------------------------------------ */

const PRESET_IDS = ['P1', 'P2', 'P3', 'P4', 'P5'];

/**
 * POSTER.copy, copied here verbatim from src/realtime.js. The preset feature
 * must not change a single character of the copy; this literal is the
 * independent copy of record the browser output is checked against.
 */
const COPY_EXPECT = {
  kicker: 'AI 与视觉交互艺术 · S05',
  title: '倒影',
  lead: '人在字里，字绕开人。',
  leadEn: 'REFLECTION / LIVE',
  body: '你站到镜头前。屏幕上的你没有脸，只有字。那些字不是我写的——是模型看着我，一个词一个词说出来的。',
};
const onlyArg = process.argv.find((a) => a.startsWith('--only='));
const PRESETS = onlyArg
  ? onlyArg.slice('--only='.length).split(',').map((x) => x.trim()).filter(Boolean)
  : ['P1', 'P2', 'P3', 'P4', 'P5'];
const FIG_MARGIN = 24;

function rectsOverlap(a, b, eps = 0.5) {
  return a.x + a.w > b.x + eps && b.x + b.w > a.x + eps && a.y + a.h > b.y + eps && b.y + b.h > a.y + eps;
}

function inflate(r, m) {
  return { x: r.x - m, y: r.y - m, w: r.w + 2 * m, h: r.h + 2 * m };
}

/** Read figureBox + every .rt-text rect in canvas px (undo the stage scale). */
const readGeometry = () =>
  (function readGeometry() {
    const stage = document.getElementById('rt-stage');
    const sRect = stage.getBoundingClientRect();
    const s = sRect.width / 1080 || 1;
    const state = window.__realtime;
    const texts = [...document.querySelectorAll('#rt-type .rt-text')].map((el) => {
      const r = el.getBoundingClientRect();
      return {
        role: el.dataset.role,
        x: (r.left - sRect.left) / s,
        y: (r.top - sRect.top) / s,
        w: r.width / s,
        h: r.height / s,
        fontSize: parseFloat(getComputedStyle(el).fontSize),
        letterSpacing: getComputedStyle(el).letterSpacing,
        lines: [...el.querySelectorAll('.rt-line')].map((l) => l.textContent),
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      };
    });
    const ts = typeof state.textState === 'function' ? state.textState() : null;
    return {
      stageScale: s,
      figureBox: state.maskBBox,
      figureBoxRaw: state.maskBBoxRaw || null,
      preset: ts ? { id: ts.preset.id, name: ts.preset.name, level: ts.level, forced: ts.forced } : state.preset,
      static: state.staticFrozen === true,
      frozen: state.paused === true,
      texts,
      copy: state.textCopy || null,
    };
  })();

async function presetPass(clip) {
  const browser = await launch(clip);
  const assetDir = path.join(DIST, 'assets');
  const bundle = fsSync
    .readdirSync(assetDir)
    .filter((f) => /^realtime-.*\.js$/.test(f))
    .map((f) => ({ file: f, mtime: fsSync.statSync(path.join(assetDir, f)).mtime.toISOString() }));
  const report = {
    viewport: '1080x1620',
    clip: path.basename(CLIP),
    marginPx: FIG_MARGIN,
    ranAt: new Date().toISOString(),
    dist: DIST,
    bundle,
    presets: [],
    errors: [],
  };
  try {
    // One page, one frozen mask: all five presets are compared on the SAME
    // figureBox. (Five separate ?static=1 loads freeze on slightly different
    // camera frames, which makes the five screenshots harder to compare.)
    const { context, page, errors } = await openPage(browser, '?static=1&preset=P1', { width: 1080, height: 1620 });
    report.errors.push(...errors);
    try {
      await page.waitForFunction(() => window.__realtime.staticFrozen === true, null, { timeout: 30000 });
      // URL preset must have been honoured.
      const urlPreset = await page.evaluate(() => window.__realtime.preset.id);
      if (urlPreset !== 'P1') report.errors.push(`?preset=P1 loaded as ${urlPreset}`);

      // The HUD lives outside #rt-stage but Playwright's element screenshot
      // clips the page region, and `.rt-live` pulses forever — hide it so the
      // "still" assertion measures the composition, not the UI affordance.
      const hideHud = await page.addStyleTag({ content: '.rt-hud,.rt-foot{display:none !important;}' });
      await page.waitForTimeout(1500);

      let copyRef = null;
      const first = await page.evaluate(readGeometry);
      copyRef = first.copy;

      for (const p of PRESETS) {
        if (p !== 'P1') {
          // Exercise the keyboard path (1..5) exactly as an operator would.
          await page.keyboard.press(String(PRESET_IDS.indexOf(p) + 1));
          await page.waitForFunction((id) => window.__realtime.preset.id === id, p, { timeout: 10000 });
        }
        await page.waitForTimeout(1200);
        const geo = await page.evaluate(readGeometry);
        const geo2 = await page.evaluate(readGeometry);
        const fig = geo.figureBox;
        const violations = [];
        const clearances = [];
        for (const t of geo.texts) {
          let minClear = Infinity;
          if (fig) {
            const dx = Math.max(fig.x - (t.x + t.w), t.x - (fig.x + fig.w));
            const dy = Math.max(fig.y - (t.y + t.h), t.y - (fig.y + fig.h));
            minClear = Math.max(dx, dy);
            if (rectsOverlap(t, fig, -1)) violations.push({ role: t.role, kind: 'figure-intersect' });
            else if (minClear < FIG_MARGIN - 0.5) violations.push({ role: t.role, kind: 'margin', clearance: round(minClear, 2) });
          }
          clearances.push({ role: t.role, clearance: Number.isFinite(minClear) ? round(minClear, 2) : null });
        }
        for (let i = 0; i < geo.texts.length; i++) {
          for (let j = i + 1; j < geo.texts.length; j++) {
            if (rectsOverlap(geo.texts[i], geo.texts[j], 0.5)) {
              violations.push({ role: geo.texts[i].role, kind: 'text-overlap', other: geo.texts[j].role });
            }
          }
        }
        const canvasBad = geo.texts.filter((t) => t.x < -0.5 || t.y < -0.5 || t.x + t.w > 1080.5 || t.y + t.h > 1620.5);
        const overflow = geo.texts.filter((t) => t.scrollWidth > t.clientWidth + 1 || t.scrollHeight > t.clientHeight + 1);
        const copySame = JSON.stringify(geo.copy) === JSON.stringify(copyRef);
        const copyExact = Object.entries(COPY_EXPECT).every(([role, text]) => geo.copy && geo.copy[role] === text);
        // Compare the *painted* .rt-line text too, not only state.textCopy: a
        // wrap bug that dropped or duplicated a character would still leave
        // state.textCopy untouched and copyExact true.
        const painted = Object.fromEntries(geo.texts.map((t) => [t.role, t.lines.join('')]));
        const copyPainted = Object.entries(COPY_EXPECT).every(([role, text]) => painted[role] === text);
        // Removing meta is part of the brief, and an "every listed role
        // matches" check would stay green if a sixth block survived. Assert the
        // painted role set is exactly the expected one.
        const roles = Object.keys(COPY_EXPECT).sort();
        const metaAbsent =
          roles.join(',') === [...new Set(geo.texts.map((t) => t.role))].sort().join(',') &&
          !('meta' in (geo.copy || {}));
        // The targets must not move while static: same rects 1.2 s apart.
        const frozenSame =
          JSON.stringify(geo.texts.map((t) => [t.role, t.x, t.y, t.w, t.h])) ===
          JSON.stringify(geo2.texts.map((t) => [t.role, t.x, t.y, t.w, t.h]));

        const shot = path.join(OUT, `preset-${p}.png`);
        await page.locator('#rt-stage').screenshot({ path: shot });
        const shot2 = path.join(OUT, `preset-${p}-t1.png`);
        await page.waitForTimeout(1000);
        await page.locator('#rt-stage').screenshot({ path: shot2 });
        const still = await pixelDiff(shot, shot2, 6);
        await fs.rm(shot2, { force: true });

        const entry = {
          preset: p,
          title: geo.preset && geo.preset.id ? geo.preset.name : null,
          urlPreset,
          figureBox: fig,
          texts: geo.texts.map((t) => ({
            role: t.role,
            x: round(t.x, 2),
            y: round(t.y, 2),
            w: round(t.w, 2),
            h: round(t.h, 2),
            fontSize: t.fontSize,
            letterSpacing: t.letterSpacing,
            scrollWidth: t.scrollWidth,
            clientWidth: t.clientWidth,
            scrollHeight: t.scrollHeight,
            clientHeight: t.clientHeight,
            lines: t.lines,
          })),
          levels: geo.preset ? geo.preset.level : null,
          clearances,
          minClearance: Math.min(...clearances.filter((c) => c.clearance != null).map((c) => c.clearance)),
          violations,
          canvasOverflow: canvasBad.length,
          paintedOverflow: overflow.map((t) => t.role),
          copySame,
          copyExact,
          copyPainted,
          metaAbsent,
          stillFrac: still.frac,
          stillDiff: still,
          targetsFrozen: frozenSame,
          forced: geo.preset ? geo.preset.forced : null,
          screenshot: path.basename(shot),
        };
        entry.pass =
          violations.length === 0 &&
          canvasBad.length === 0 &&
          overflow.length === 0 &&
          copySame &&
          copyExact &&
          copyPainted &&
          metaAbsent &&
          still.frac === 0 &&
          frozenSame &&
          entry.forced === 0;
        report.presets.push(entry);
        console.log(
          `[preset ${p}] ${entry.pass ? 'PASS' : 'FAIL'}  fig=${
            fig ? `${round(fig.x, 1)},${round(fig.y, 1)} ${round(fig.w, 1)}x${round(fig.h, 1)}` : 'null'
          }  minClear=${entry.minClearance}  still=${still.frac}  frozen=${frozenSame}  ` +
            `violations=${violations.length}  overflow=${overflow.map((t) => `${t.role}:${t.scrollWidth}/${t.clientWidth}`).join(',') || 0}  forced=${entry.forced}  copyExact=${copyExact}  copyPainted=${copyPainted}  metaAbsent=${metaAbsent}`
        );
      }
      await hideHud.evaluate((el) => el.remove());
      report.copy = copyRef;
      // ?preset=Pn on its own (no static) must also be honoured.
      await page.goto(new URL('realtime.html?preset=P4', BASE).href, { waitUntil: 'load' });
      await page.reload();
      await page.waitForFunction(() => window.__realtime && window.__realtime.ready === true, null, { timeout: 60000 });
      report.urlPresetNoStatic = await page.evaluate(() => window.__realtime.preset.id);
      // An invalid preset must fall back to P1 *and* say so, not be a silent no-op.
      await page.goto(new URL('realtime.html?preset=P9', BASE).href, { waitUntil: 'load' });
      await page.waitForFunction(() => window.__realtime && window.__realtime.ready === true, null, { timeout: 60000 });
      const invalid = await page.evaluate(() => ({
        id: window.__realtime.preset.id,
        flagged: window.__realtime.presetInvalid === true,
      }));
      report.invalidPreset = invalid;
    } finally {
      await context.close();
    }
    report.pass =
      report.presets.length === PRESETS.length &&
      report.presets.every((p) => p.pass) &&
      report.urlPresetNoStatic === 'P4' &&
      report.invalidPreset &&
      report.invalidPreset.id === 'P1' &&
      report.invalidPreset.flagged === true;
  } finally {
    await browser.close();
  }
  return report;
}

async function pixelDiff(aPath, bPath, thresh = 24) {
  const a = await sharp(aPath).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const b = await sharp(bPath).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const n = Math.min(a.data.length, b.data.length);
  const w = a.info.width;
  let changed = 0;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  let maxDelta = 0;
  for (let i = 0; i + 2 < n; i += 3) {
    const d = Math.max(
      Math.abs(a.data[i] - b.data[i]),
      Math.abs(a.data[i + 1] - b.data[i + 1]),
      Math.abs(a.data[i + 2] - b.data[i + 2])
    );
    if (d <= thresh) continue;
    changed++;
    if (d > maxDelta) maxDelta = d;
    const px = (i / 3) % w;
    const py = Math.floor(i / 3 / w);
    if (px < x0) x0 = px;
    if (py < y0) y0 = py;
    if (px > x1) x1 = px;
    if (py > y1) y1 = py;
  }
  return {
    changedPixels: changed,
    total: Math.floor(n / 3),
    frac: round(changed / Math.floor(n / 3), 4),
    maxDelta,
    bbox: Number.isFinite(x0) ? { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 } : null,
  };
}

/* ------------------------------------------------------------------ */
/* main                                                                */
/* ------------------------------------------------------------------ */

async function main() {
  await fs.mkdir(OUT, { recursive: true });
  if (!fsSync.existsSync(CLIP)) throw new Error(`missing ${path.relative(ROOT, CLIP)} — run npx make-fake-camera`);
  const server = MODE === 'ab' ? null : await startServer();
  let servers = [];
  if (MODE === 'ab') {
    servers = [
      await startServer(BEFORE_DIST, PORT),
      await startServer(DIST, PORT + 1),
    ];
  }
  // Chromium cannot read a --use-file-for-fake-video-capture path containing
  // CJK characters reliably; the existing harness copies it to the OS temp dir.
  const tmpClip = path.join(os.tmpdir(), 'collage2-verify-camera.y4m');
  await fs.copyFile(CLIP, tmpClip);
  const result = { ranAt: new Date().toISOString(), base: BASE, dist: DIST, loadAtStart: os.loadavg().map((v) => round(v, 2)) };
  try {
    if (MODE === 'ab') {
      console.log(`[ab] interleaved before=${BEFORE_DIST} after=${DIST}`);
      // Three arms, interleaved: the old build, the new build pinned to the old
      // 20 Hz segmentation (so the solve/write changes can be read separately),
      // and the new build with its 12 Hz default.
      result.ab = await abPass(
        tmpClip,
        [
          { label: 'before', dist: BEFORE_DIST, base: `http://127.0.0.1:${PORT}/`, query: '' },
          { label: 'after20', dist: DIST, base: `http://127.0.0.1:${PORT + 1}/`, query: '?seghz=20' },
          { label: 'after', dist: DIST, base: `http://127.0.0.1:${PORT + 1}/`, query: '' },
        ],
        6,
        6000
      );
      await fs.writeFile(path.join(OUT, 'fps-ab.json'), JSON.stringify(result.ab, null, 2));
      console.log(JSON.stringify(result.ab, null, 2));
    }
    if (MODE === 'fps' || MODE === 'all') {
      console.log('[1/2] fps pass (3 x 10 s, 1280x900)');
      result.fps = await fpsPass(tmpClip, 3);
      console.log('[2/2] attribution (6 s per layer)');
      result.attribution = await attributionPass(tmpClip, 6000);
      await fs.writeFile(path.join(OUT, 'preset-fps.json'), JSON.stringify(result, null, 2));
      console.log(JSON.stringify({ fpsMedian: result.fps.median, attribution: result.attribution.experiments }, null, 2));
    }
    if (MODE === 'presets' || MODE === 'all') {
      console.log('[presets] 5 static screenshots + geometry assertions');
      result.presets = await presetPass(tmpClip);
      await fs.writeFile(path.join(OUT, 'preset-check.json'), JSON.stringify(result.presets, null, 2));
      console.log(JSON.stringify({ pass: result.presets.pass, presets: result.presets.presets.map((p) => ({ p: p.preset, pass: p.pass, v: p.violations })) }, null, 2));
      // The top-level catch is not enough: a FAIL inside presetPass used to
      // still exit 0, so a wrapper could not gate on the exit code.
      if (!result.presets.pass) process.exitCode = 1;
    }
  } finally {
    if (server) server.close();
    for (const srv of servers) srv.close();
    await fs.rm(tmpClip, { force: true });
  }
  result.loadAtEnd = os.loadavg().map((v) => round(v, 2));
  if (result.fps) await fs.writeFile(path.join(OUT, 'preset-fps.json'), JSON.stringify(result, null, 2));
  if (result.presets) await fs.writeFile(path.join(OUT, 'preset-check.json'), JSON.stringify(result.presets, null, 2));
}

main().catch((err) => {
  console.error('[verify-realtime] failed:', err);
  process.exit(1);
});
