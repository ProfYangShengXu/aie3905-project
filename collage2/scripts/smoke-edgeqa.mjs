/**
 * smoke-edgeqa.mjs — the seven-item pre-commit smoke test, run on ?static=1.
 *
 *   1 npm run build (run separately)                          -> see REPORT
 *   2 ?static=1 opens with 0 pageerror
 *   3 HUD visible stats rows <= 2 (one-line HUD: fps + mode)
 *   4 copy still starts "你站到镜头前。屏幕上的你没有脸，只有字。"
 *   5 MODE is an auto-mode Chinese name
 *   6 two rounds run; prints q/a + left/right rects + stage rect; asserts the
 *     bars do not intersect the stage and text width <= its bar
 *   7 the 2nd POST /api/ask body contains round 1 history
 *
 * Run with the Windows node (the repo's node_modules are win32):
 *   cmd.exe /c "cd /d <collage2> && node scripts/smoke-edgeqa.mjs"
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
const PORT = 8155;
const BASE = `http://127.0.0.1:${PORT}/`;
const CLIP = path.join(OUT, 'camera-demo.y4m');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.wasm': 'application/wasm', '.tflite': 'application/octet-stream', '.bin': 'application/octet-stream' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r1 = (v) => Math.round(v * 10) / 10;
const checks = [];
const check = (name, cond, detail = '') => {
  checks.push({ name, pass: !!cond, detail });
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  return !!cond;
};
const clearance = (a, b) => Math.max(b.x - (a.x + a.w), a.x - (b.x + b.w), b.y - (a.y + a.h), a.y - (b.y + b.h));

function startServer() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const url = new URL(req.url, `http://127.0.0.1:${PORT}/`);
      let file = path.join(DIST, decodeURIComponent(url.pathname));
      if (url.pathname === '/' || !path.extname(file)) file = path.join(DIST, 'realtime.html');
      fsSync.readFile(file, (err, buf) => {
        if (err) return res.writeHead(404).end('not found');
        res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
        res.end(buf);
      });
    });
    srv.listen(PORT, '127.0.0.1', () => resolve(srv));
  });
}

const requests = [];
const Q1 = '你身后那扇窗，通向哪里？';
const Q2 = '那傍晚的天是什么颜色？';
const A1 = '从这儿看出去是傍晚';
async function stub(route) {
  let body = null;
  try { body = route.request().postDataJSON(); } catch {}
  const rec = { avoid: body && body.avoid, history: (body && body.history) || [], imageLen: body && body.image ? body.image.length : 0 };
  requests.push(rec);
  const q = requests.length === 1 ? Q1 : Q2;
  await route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify({ ok: true, question: q, ms: 1 }) });
}

const read = () => (function () {
  const e = window.__realtime.edgeqa;
  const m = e.measure();
  const hudRows = [...document.querySelectorAll('.rt-hud dl > div')].filter((d) => getComputedStyle(d).display !== 'none');
  return {
    m,
    rounds: e.rounds(),
    hudVisible: hudRows.length,
    hudTexts: hudRows.map((d) => d.textContent.trim()),
    renderedText: [...document.querySelectorAll('.rt-text')].map((x) => x.textContent).join(''),
    modeHud: (document.getElementById('rt-mode') || {}).textContent || '',
    edgeHud: (document.getElementById('rt-edge') || {}).textContent || '',
  };
})();

let browser;
let server;
try {
  if (!fsSync.existsSync(CLIP)) throw new Error(`missing ${CLIP}`);
  const distHtml = fsSync.readFileSync(path.join(DIST, 'realtime.html'), 'utf8');
  if (!distHtml.includes('id="rt-qa"')) throw new Error('dist stale: no #rt-qa; run npm run build');
  server = await startServer();
  browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required', `--use-file-for-fake-video-capture=${CLIP}`, '--disable-background-timer-throttling'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: ['camera'] });
  const page = await context.newPage();
  const errors = [];
  const IGNORE = /TensorFlow|XNNPACK|GPU stall|ReadPixels|WebGL/;
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !IGNORE.test(m.text())) errors.push('console: ' + m.text()); });
  await page.route('**/api/ask', stub);
  await page.goto(new URL('realtime.html?static=1&qa=1', BASE).href, { waitUntil: 'load', timeout: 90000 });
  await page.waitForFunction(() => window.__realtime && window.__realtime.ready === true && window.__realtime.edgeqa, null, { timeout: 90000 });
  await page.waitForFunction((q) => { const s = window.__realtime.edgeqa.state; return s.phase === 'answering' && s.capturing && s.question === q && s.qRevealed === [...s.question].length; }, Q1, { timeout: 90000 });

  const r1s = await page.evaluate(read);
  console.log(`\n[round 1] Q="${r1s.m.question}" A="${r1s.m.answer}" source=${r1s.m.source}`);
  console.log(`  stage x=${r1(r1s.m.stage.x)} y=${r1(r1s.m.stage.y)} w=${r1(r1s.m.stage.w)} h=${r1(r1s.m.stage.h)} right=${r1(r1s.m.stage.right)}`);
  console.log(`  left  x=${r1(r1s.m.leftText.x)} y=${r1(r1s.m.leftText.y)} w=${r1(r1s.m.leftText.w)} h=${r1(r1s.m.leftText.h)} (bar=${r1s.m.bars.left})`);
  console.log(`  right x=${r1(r1s.m.rightText.x)} y=${r1(r1s.m.rightText.y)} w=${r1(r1s.m.rightText.w)} h=${r1(r1s.m.rightText.h)} (bar=${r1s.m.bars.right})`);
  console.log(`  HUD visible rows=${r1s.hudVisible} ${JSON.stringify(r1s.hudTexts)}`);

  check('?static=1 opens with 0 pageerror', errors.length === 0, errors.join(' | '));
  check('HUD visible stats rows <= 2', r1s.hudVisible <= 2, `visible=${r1s.hudVisible} ${JSON.stringify(r1s.hudTexts)}`);
  check('copy unchanged', r1s.renderedText.includes('你站到镜头前。屏幕上的你没有脸，只有字。'), JSON.stringify(r1s.renderedText.slice(0, 40)));
  check('MODE is an auto Chinese mode name', /中间站定|偏左|偏右|近景占满|远\/偏下/.test(r1s.modeHud), JSON.stringify(r1s.modeHud));
  check('round 1 left/right do not intersect stage', clearance(r1s.m.leftText, r1s.m.stage) >= 0 && clearance(r1s.m.rightText, r1s.m.stage) >= 0, `L=${r1(clearance(r1s.m.leftText, r1s.m.stage))} R=${r1(clearance(r1s.m.rightText, r1s.m.stage))}`);
  check('round 1 text width <= its bar', r1s.m.leftText.w <= r1s.m.bars.left + 0.5 && r1s.m.rightText.w <= r1s.m.bars.right + 0.5, `${r1(r1s.m.leftText.w)}<=${r1s.m.bars.left} ${r1(r1s.m.rightText.w)}<=${r1s.m.bars.right}`);
  check('round 1 left is TOP aligned', r1s.m.leftText.y - r1s.m.leftPanel.y <= 44, `top=${r1(r1s.m.leftText.y - r1s.m.leftPanel.y)}`);

  await page.evaluate((t) => window.__realtime.edgeqa.type(t), A1);
  await page.waitForFunction((n) => { const s = window.__realtime.edgeqa.state; return s.answer === n && s.revealed === [...n].length; }, A1, { timeout: 20000 });
  await sleep(250);
  const r1t = await page.evaluate(read);
  check('round 1 right is BOTTOM aligned with text', r1t.m.rightPanel.bottom - r1t.m.rightText.bottom <= 2.5, `bottom=${r1(r1t.m.rightPanel.bottom - r1t.m.rightText.bottom)}`);
  await page.keyboard.press('Enter'); // submit
  await page.waitForFunction((q) => { const s = window.__realtime.edgeqa.state; return s.phase === 'answering' && s.capturing && s.question === q && s.qRevealed === [...s.question].length; }, Q2, { timeout: 30000 });

  const r2s = await page.evaluate(read);
  const req2 = requests[1];
  console.log(`\n[round 2] Q="${r2s.m.question}" A="" source=${r2s.m.source} rounds=${r2s.rounds.length}`);
  console.log(`  round 2 request #2 body.history = ${JSON.stringify(req2.history)}`);
  console.log(`  round 2 request imageLen=${req2.imageLen}`);

  check('two rounds completed', r2s.rounds.length === 1, JSON.stringify(r2s.rounds));
  check('round 1 recorded q/a', r2s.rounds[0] && r2s.rounds[0].q === Q1 && r2s.rounds[0].a === A1, JSON.stringify(r2s.rounds[0]));
  check('round 2 POST carries round 1 history', Array.isArray(req2.history) && req2.history.length === 1 && req2.history[0].q === Q1 && req2.history[0].a === A1, JSON.stringify(req2.history));
  check('round 2 request still carries a frame', req2.imageLen > 1000, `imageLen=${req2.imageLen}`);
  check('no pageerror across two rounds', errors.length === 0, errors.join(' | '));

  // Informational (not part of the seven): simulate an IME composition to prove
  // the compositionupdate data is painted and compositionend commits it.
  let ime = { preview: '', composing: '', committed: '' };
  try {
    ime = await page.evaluate(async () => {
      const inp = document.querySelector('.rt-qa-input');
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      inp.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      inp.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: 'nihao' }));
      await wait(30);
      const preview = (document.querySelector('.rt-qa-comp') || {}).textContent || '';
      const composing = window.__realtime.edgeqa.state.composingText;
      inp.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }));
      await wait(60);
      return { preview, composing, committed: window.__realtime.edgeqa.state.answer };
    });
  } catch (e) {
    ime = { error: String(e) };
  }
  console.log(`  IME simulation: ${JSON.stringify(ime)}`);
  check('IME pre-edit is painted (compositionupdate)', ime.preview === 'nihao' && ime.composing === 'nihao', JSON.stringify(ime));
  check('IME commit appends on compositionend', String(ime.committed || '').endsWith('你好'), JSON.stringify(ime.committed));

  await new Promise((r) => server.close(r));
  await context.close();
  await browser.close();
} catch (err) {
  checks.push({ name: 'harness', pass: false, detail: String((err && err.stack) || err) });
  console.error('HARNESS ERROR', err);
  if (browser) await browser.close().catch(() => {});
}

const result = { ranAt: new Date().toISOString(), checks, requests, pass: checks.length > 0 && checks.every((c) => c.pass), failed: checks.filter((c) => !c.pass).map((c) => c.name) };
await fs.mkdir(OUT, { recursive: true });
await fs.writeFile(path.join(OUT, 'smoke-edgeqa.json'), JSON.stringify(result, null, 2));
console.log(`\n${result.pass ? 'PASS' : 'FAIL'} smoke — ${checks.filter((c) => c.pass).length}/${checks.length}`);
if (!result.pass) { console.log('failed:', result.failed.join(', ')); process.exit(1); }
