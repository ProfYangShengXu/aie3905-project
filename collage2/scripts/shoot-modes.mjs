/**
 * shoot-modes.mjs — one screenshot per automatic text mode, from the same
 * fixtures/camera-src 120-frame take that scripts/make-mode-clips.py re-frames.
 *
 * Not part of the product build. It serves the *built* dist/ (the directory the
 * 8127 server uses) and drives Chromium with each mode clip as a fake camera,
 * waits until the classifier has settled on the wanted mode, then screenshots
 * #rt-stage with the HUD hidden. Geometry is read from the painted DOM and
 * asserted against the figure box, exactly like scripts/verify-realtime.mjs.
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

const DIST = path.join(ROOT, 'dist');
const OUT = path.join(ROOT, 'out');
const PORT = Number(process.env.MODE_SHOT_PORT || 8138);
const BASE = `http://127.0.0.1:${PORT}/`;
const FIG_MARGIN = 24;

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

// One clip per mode. `mode-pan` sweeps centre -> right -> left -> right -> left,
// so we wait for the left window instead of assuming a fixed frame.
const CLIPS = [
  { clip: 'mode-center.y4m', want: 'center' },
  { clip: 'mode-pan.y4m', want: 'left' },
  { clip: 'mode-fixture.y4m', want: 'right' },
  { clip: 'mode-far.y4m', want: 'farLow' },
  { clip: 'mode-close.y4m', want: 'close' },
];

const ARGS = [
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--use-fake-device-for-media-stream',
  '--use-fake-ui-for-media-stream',
  '--autoplay-policy=no-user-gesture-required',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-features=CalculateNativeWinOcclusion',
];

const COPY_EXPECT = {
  kicker: 'AI 与视觉交互艺术 · S05',
  title: '倒影',
  lead: '人在字里，字绕开人。',
  leadEn: 'REFLECTION / LIVE',
  body: '你站到镜头前。屏幕上的你没有脸，只有字。那些字不是我写的——是模型看着我，一个词一个词说出来的。',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round = (v, n = 2) => {
  const p = 10 ** n;
  return Math.round(v * p) / p;
};
const clearance = (a, b) => {
  const dx = Math.max(b.x - (a.x + a.w), a.x - (b.x + b.w));
  const dy = Math.max(b.y - (a.y + a.h), a.y - (b.y + b.h));
  return Math.max(dx, dy);
};
const intersects = (a, b) => a.x + a.w > b.x && b.x + b.w > a.x && a.y + a.h > b.y && b.y + b.h > a.y;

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

const readGeometry = () =>
  (function readGeometry() {
    const stage = document.getElementById('rt-stage');
    const sRect = stage.getBoundingClientRect();
    const s = sRect.width / 1080 || 1;
    const state = window.__realtime;
    const texts = [...document.querySelectorAll('#rt-type .rt-text')].map((el) => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return {
        role: el.dataset.role,
        x: (r.left - sRect.left) / s,
        y: (r.top - sRect.top) / s,
        w: r.width / s,
        h: r.height / s,
        fontSize: parseFloat(cs.fontSize),
        lineHeight: cs.lineHeight,
        lines: [...el.querySelectorAll('.rt-line')].map((l) => l.textContent),
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      };
    });
    return {
      mode: state.mode.id,
      modeName: state.mode.name,
      modeAuto: state.modeAuto,
      modeFrames: state.modeFrames,
      preset: state.preset.id,
      level: state.textState().level,
      figureBox: state.maskBBox,
      constraintBox: state.textState().constraintBox,
      forced: state.textForced,
      degraded: state.modeDegraded,
      staticFrozen: state.staticFrozen === true,
      texts,
      copy: state.textCopy,
    };
  })();

async function shoot(entry, report) {
  const src = path.join(OUT, entry.clip);
  const tmp = path.join(os.tmpdir(), `collage2-shot-${process.pid}-${entry.clip}`);
  await fs.copyFile(src, tmp);
  const browser = await chromium.launch({
    headless: true,
    args: [...ARGS, `--use-file-for-fake-video-capture=${tmp}`],
  });
  try {
    const context = await browser.newContext({
      viewport: { width: 1080, height: 1620 },
      deviceScaleFactor: 1,
      permissions: ['camera'],
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
    page.on('console', (m) => {
      if (m.type() === 'error' && !/GPU stall|ReadPixels|WebGL|Created TensorFlow/.test(m.text())) {
        errors.push('console: ' + m.text());
      }
    });
    await page.goto(new URL('realtime.html?debug=mode', BASE).href, { waitUntil: 'load', timeout: 90000 });
    await page.waitForFunction(() => window.__realtime && window.__realtime.ready === true, null, { timeout: 90000 });
    await page.addStyleTag({ content: '.rt-hud,.rt-foot{display:none !important;}' });

    let geo = null;
    let got = false;
    for (let attempt = 0; attempt < 8 && !got; attempt++) {
      await page.waitForFunction(
        (want) => window.__realtime.mode.id === want && window.__realtime.modeFrames >= 1,
        entry.want,
        { timeout: 30000, polling: 100 },
      );
      const shot = path.join(OUT, `mode-shot-${entry.want}.png`);
      await page.locator('#rt-stage').screenshot({ path: shot });
      geo = await page.evaluate(readGeometry);
      got = geo.mode === entry.want;
      if (!got) await sleep(300);
    }
    if (!got || !geo) throw new Error(`${entry.clip}: never held mode ${entry.want}`);

    // Clearance is checked against the box the solver actually used
    // (constraintBox = smoothed bbox union raw bbox), not the smoothed bbox
    // alone: a live presenter can lead the EMA, and only the union sees it.
    const fig = geo.constraintBox || geo.figureBox;
    const violations = [];
    const clearances = [];
    for (const t of geo.texts) {
      let c = Infinity;
      if (fig) {
        c = clearance(t, fig);
        if (intersects(t, fig)) violations.push({ role: t.role, kind: 'figure-intersect' });
        else if (c < FIG_MARGIN - 0.5) violations.push({ role: t.role, kind: 'margin', clearance: round(c, 2) });
      }
      clearances.push({ role: t.role, clearance: Number.isFinite(c) ? round(c, 2) : null });
    }
    for (let i = 0; i < geo.texts.length; i++) {
      for (let j = i + 1; j < geo.texts.length; j++) {
        if (intersects(geo.texts[i], geo.texts[j])) {
          violations.push({ role: geo.texts[i].role, kind: 'text-overlap', other: geo.texts[j].role });
        }
      }
    }
    const canvasBad = geo.texts.filter((t) => t.x < -0.5 || t.y < -0.5 || t.x + t.w > 1080.5 || t.y + t.h > 1620.5);
    const paintedOverflow = geo.texts.filter((t) => t.scrollWidth > t.clientWidth + 1 || t.scrollHeight > t.clientHeight + 1);
    const painted = Object.fromEntries(geo.texts.map((t) => [t.role, t.lines.join('')]));
    const copyPainted = Object.entries(COPY_EXPECT).every(([role, text]) => painted[role] === text);
    const rolesOk =
      Object.keys(COPY_EXPECT).sort().join(',') === [...new Set(geo.texts.map((t) => t.role))].sort().join(',') &&
      !('meta' in (geo.copy || {}));

    const row = {
      mode: geo.mode,
      modeName: geo.modeName,
      clip: entry.clip,
      preset: geo.preset,
      level: geo.level,
      figureBox: geo.figureBox,
      constraintBox: geo.constraintBox,
      forced: geo.forced,
      degraded: geo.degraded,
      texts: geo.texts.map((t) => ({
        role: t.role,
        x: round(t.x, 2),
        y: round(t.y, 2),
        w: round(t.w, 2),
        h: round(t.h, 2),
        fontSize: t.fontSize,
        lineHeight: t.lineHeight,
        lines: t.lines,
      })),
      clearances,
      minClearance: Math.min(...clearances.filter((c) => c.clearance != null).map((c) => c.clearance)),
      violations,
      canvasOverflow: canvasBad.length,
      paintedOverflow: paintedOverflow.map((t) => t.role),
      copyPainted,
      rolesOk,
      screenshot: `mode-shot-${entry.want}.png`,
      pass:
        violations.length === 0 &&
        canvasBad.length === 0 &&
        paintedOverflow.length === 0 &&
        copyPainted &&
        rolesOk &&
        geo.forced === 0 &&
        geo.degraded === false &&
        errors.length === 0,
      errors,
    };
    report.modes.push(row);
    console.log(
      `[${row.mode}] ${row.pass ? 'PASS' : 'FAIL'} ${row.preset} L${row.level} ` +
        `minClear=${row.minClearance} violations=${row.violations.length} ` +
        `overflow=${row.paintedOverflow.length} copyPainted=${row.copyPainted} rolesOk=${row.rolesOk} ` +
        `forced=${row.forced} degraded=${row.degraded} errors=${row.errors.length}`,
    );
  } finally {
    await browser.close();
    await fs.rm(tmp, { force: true });
  }
}

/** Refuse to shoot a stale dist: the bundle must carry the new copy. */
function checkDistFresh() {
  const dir = path.join(DIST, 'assets');
  const files = fsSync.readdirSync(dir).filter((f) => /^realtime-.*\.js$/.test(f));
  const bundle = files.map((f) => ({
    file: f,
    mtime: fsSync.statSync(path.join(dir, f)).mtime.toISOString(),
  }));
  const text = files.map((f) => fsSync.readFileSync(path.join(dir, f), 'utf8')).join('\n');
  const need = ['你站到镜头前', 'REFLECTION / LIVE', '倒影'];
  const missing = need.filter((s) => !text.includes(s));
  if (missing.length) {
    throw new Error(`dist/ is stale: realtime bundle is missing ${JSON.stringify(missing)}; run npm run build`);
  }
  return bundle;
}

const bundle = checkDistFresh();
const server = await startServer();
const report = {
  viewport: '1080x1620',
  deviceScaleFactor: 1,
  clipSource: 'fixtures/camera-src -> scripts/make-mode-clips.py',
  marginPx: FIG_MARGIN,
  ranAt: new Date().toISOString(),
  bundle,
  modes: [],
  pass: false,
};
try {
  for (const entry of CLIPS) await shoot(entry, report);
  report.pass = report.modes.length === CLIPS.length && report.modes.every((m) => m.pass);
} finally {
  await new Promise((r) => server.close(r));
}
await fs.writeFile(path.join(OUT, 'mode-shots.json'), JSON.stringify(report, null, 2));
console.log(`\nmode screenshots: ${report.modes.map((m) => m.mode).join(', ')}`);
console.log(`pass=${report.pass} -> out/mode-shot-*.png, out/mode-shots.json`);
process.exitCode = report.pass ? 0 : 1;
