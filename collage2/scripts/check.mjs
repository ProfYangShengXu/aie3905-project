/**
 * check.mjs — acceptance checks for the static posters and the realtime path.
 *
 *   npm run check
 *
 * This is deliberately explicit about what it can and cannot prove. The
 * thirteen criteria in ARCHITECTURE.md are listed with the same ids so a gap is
 * visible instead of being averaged away. Results go to out/check-report.json.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.env.PLAYWRIGHT_BROWSERS_PATH = process.env.PLAYWRIGHT_BROWSERS_PATH || path.resolve(ROOT, '..', '.pw-browsers');

const { chromium } = await import('playwright');
const { createServer } = await import('vite');
const sharp = (await import('sharp')).default;

const OUT = path.join(ROOT, 'out');
const criteria = [];
const add = (id, name, pass, detail, evidence = null) => {
  criteria.push({ id, name, pass, detail, evidence });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${String(id).padStart(2)} ${name} — ${detail}`);
};

async function artSignal(png, box, paper, scale = 2) {
  const left = Math.max(0, Math.round(box.x * scale));
  const top = Math.max(0, Math.round(box.y * scale));
  const width = Math.max(1, Math.round(box.w * scale));
  const height = Math.max(1, Math.round(box.h * scale));
  const { data, info } = await sharp(png)
    .extract({ left, top, width, height })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const pc = hexRgb(paper);
  let diff = 0;
  let total = 0;
  const step = info.channels;
  for (let i = 0; i < data.length; i += step) {
    total++;
    const d = Math.hypot(data[i] - pc[0], data[i + 1] - pc[1], data[i + 2] - pc[2]);
    if (d > 40) diff++;
  }
  return total ? diff / total : 0;
}

function hexRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex));
  if (!m) return [255, 255, 255];
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

async function main() {
  await fs.mkdir(OUT, { recursive: true });
  const manifest = JSON.parse(await fs.readFile(path.join(ROOT, 'src', 'generated', 'pages.json'), 'utf8'));
  const server = await createServer({
    configFile: path.join(ROOT, 'vite.config.mjs'),
    server: { port: 5194, strictPort: true },
    logLevel: 'error',
  });
  await server.listen();
  const base = server.resolvedUrls?.local?.[0] || 'http://127.0.0.1:5194/';
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });

  const perPoster = [];
  try {
    for (const p of manifest) {
      const context = await browser.newContext({ viewport: { width: p.canvas.w, height: p.canvas.h } });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
      await page.goto(new URL(p.page, base).href, { waitUntil: 'load' });
      await page.waitForFunction(() => window.__collage && window.__collage.ready, null, { timeout: 45000 });
      await page.waitForTimeout(100);

      const info = await page.evaluate(() => {
        const a = window.__collage;
        const roles = [...document.querySelectorAll('[data-role]')];
        return {
          perf: a.perf,
          result: a.result,
          weights: a.weightPresets.default,
          recheck: typeof a.recheck === 'function' ? a.recheck() : null,
          warmSolve: typeof a.resolve === 'function' ? a.resolve() : null,
          fontsOk: roles.every((el) => /Noto|Source Han|Songti|PingFang|serif|sans/i.test(getComputedStyle(el).fontFamily)),
          fontFamilies: [...new Set(roles.map((el) => getComputedStyle(el).fontFamily))],
          texts: roles.map((el) => ({ role: el.dataset.role, text: el.textContent.trim() })),
        };
      });

      let construction = null;
      if (p.paradigm === 'negative') {
        // Negative construction: keep everything else, remove shape-outside and
        // force the copy into the artwork box. A plain `shape-outside:none` is
        // not enough: with a float rectangle the text simply avoids the whole
        // box (and on comp-wide the copy never reaches the bottom box at all).
        await page.addStyleTag({
          content: `.art-frame{float:none!important;position:absolute!important;inset:0!important;opacity:0.001!important}
            .flow{position:absolute!important;left:${p.box.x}px!important;top:${p.box.y}px!important;width:${p.box.w}px!important;padding:0!important}`,
        });
        await page.waitForTimeout(120);
        construction = await page.evaluate(() => window.__collage.recheck());
      }
      perPoster.push({ p, info, construction, errors });

      // C1: negative text must not sit on the silhouette.
      if (p.paradigm === 'negative') {
        const comps = info.recheck?.components || [];
        const maxOcc = comps.reduce((m, c) => Math.max(m, c.occupancy), 0);
        const negOcc = (construction?.components || []).reduce((m, c) => Math.max(m, c.occupancy), 0);
        add(
          '1',
          `负形绕行 · ${p.id}`,
          maxOcc <= 0.03 && negOcc > 0.2,
          `text max occupancy ${(maxOcc * 100).toFixed(1)}% (need <=3%); negative construction ${(negOcc * 100).toFixed(1)}% (need >20%)`,
          comps
        );
      }

      // C3: CJK text must resolve to a CJK-capable family.
      add('3', `CJK 字体 · ${p.id}`, info.fontsOk, info.fontFamilies.join(' | '));

      // C4: readable with JavaScript disabled.
      const nojs = await browser.newContext({ viewport: { width: p.canvas.w, height: p.canvas.h }, javaScriptEnabled: false });
      const nojsPage = await nojs.newPage();
      await nojsPage.goto(new URL(p.page, base).href, { waitUntil: 'load' });
      const nojsText = await nojsPage.locator('[data-role]').allInnerTexts().catch(() => []);
      const nojsChars = nojsText.join('').replace(/\s/g, '').length;
      add('4', `禁 JS 可读 · ${p.id}`, nojsChars >= 20, `${nojsChars} glyphs visible without JS`);
      await nojs.close();

      // C5: export size = canvas x2.
      const png = path.join(OUT, `${p.id}.png`);
      let meta = null;
      try { meta = await sharp(png).metadata(); } catch { /* reported below */ }
      const sizeOk = meta && meta.width === p.canvas.w * 2 && meta.height === p.canvas.h * 2;
      add('5', `导出尺寸 · ${p.id}`, !!sizeOk, meta ? `${meta.width}x${meta.height} (want ${p.canvas.w * 2}x${p.canvas.h * 2})` : 'missing PNG');

      // C2: the artwork is visible in decor posters.
      if (p.paradigm === 'decor' && meta) {
        const paper = info.result.palette?.paper || '#f4efe6';
        const frac = await artSignal(png, p.box, paper);
        add('2', `画没被背景吃掉 · ${p.id}`, frac >= 0.4, `${(frac * 100).toFixed(1)}% of art box differs from paper by >40/255`);
      }

      // C7: timing budget (architecture §三).
      const perf = info.perf || {};
      const solveUsed = info.warmSolve ?? perf.solveMs;
      const perfOk = solveUsed <= 120 && (perf.maskMs ?? 1e9) <= 30 && (perf.readyMs ?? 1e9) <= 200;
      add('7', `性能预算 · ${p.id}`, perfOk, `mask ${perf.maskMs}ms / solve cold ${perf.solveMs}ms, warm ${info.warmSolve ?? 'n/a'}ms / ready ${perf.readyMs}ms (budget 30 / 120 / 200)`);

      // C8: all thirteen items measured and recorded.
      const items = info.result?.items || [];
      const ids = new Set(items.map((i) => i.id));
      const thirteen = ['optical-center', 'thirds', 'balance', 'tension', 'group-spacing', 'alignment', 'proximity', 'type-scale', 'measure', 'leading', 'size-contrast', 'contrast', 'whitespace'];
      const missing = thirteen.filter((id) => !ids.has(id));
      add('8', `美学十三条 · ${p.id}`, missing.length === 0 && items.length >= 13, missing.length ? `missing ${missing.join(',')}` : `${items.length} items; ${items.filter((i) => !i.pass).length} outside target (warnings)`);

      // C11: score traceability.
      const scoreFile = path.join(OUT, `${p.id}.score.json`);
      const scoreDoc = JSON.parse(await fs.readFile(scoreFile, 'utf8'));
      const traceOk = Array.isArray(scoreDoc.result?.items) && !!scoreDoc.weights && !!scoreDoc.result?.components;
      add('11', `分数可追溯 · ${p.id}`, traceOk, traceOk ? 'items + weights + components recorded; CV layer not run' : 'missing items/weights/components');

      await context.close();
    }

    // C6: several different artworks, same CSS/weights.
    const negatives = perPoster.filter((x) => x.p.paradigm === 'negative');
    const decor = perPoster.filter((x) => x.p.paradigm === 'decor');
    const c6 = negatives.length >= 2 && decor.length >= 1;
    add('6', '换一张画不改 CSS', c6, `${decor.length} decor + ${negatives.length} negative posters rendered from the same templates`);

    // C9: one weight set across every poster.
    const weightKeys = new Set(perPoster.map((x) => JSON.stringify(x.info.weights)));
    const totals = perPoster.map((x) => x.info.result.total);
    const c9 = weightKeys.size === 1 && totals.every((t) => t >= 0.45);
    add('9', '同一组权重覆盖全部画', c9, `weight sets=${weightKeys.size}, totals=${totals.map((t) => t.toFixed(3)).join(', ')} (threshold 0.45)`);

    // C10: geometric score vs CV score. Not implemented: analesthetics is not a
    // dependency of this repo, so claiming a Spearman number would be invented.
    add('10', '几何分与 CV 分排名一致', false, 'not covered: no CV scorer wired in; requires analesthetics on exported PNGs');
  } finally {
    await browser.close();
    await server.close();
  }

  // C12/C13 from the realtime run (if it has been generated).
  let rt = null;
  let pan = null;
  try { rt = JSON.parse(await fs.readFile(path.join(OUT, 'realtime-check.json'), 'utf8')); } catch { /* missing */ }
  try { pan = JSON.parse(await fs.readFile(path.join(OUT, 'realtime-check-pan.json'), 'utf8')); } catch { /* optional */ }
  add('12', '实时链路 30fps', !!rt?.checks?.criterion12_fps, rt ? `avg ${rt.checks.avgFrameMs}ms, p50 ${rt.checks.p50FrameMs}ms, p95 ${rt.checks.p95FrameMs}ms, max ${rt.checks.maxFrameMs}ms, ${rt.checks.fps} fps` : 'out/realtime-check.json missing — run npm run realtime:check');
  // C13 reads the *pan* run only. Falling back to the static clip made "the
  // components move with the person" pass while nobody moved (audit finding).
  add(
    '13',
    '人动版面跟着动但不抖',
    !!pan?.checks?.criterion13_jitter && !!pan?.checks?.maskMoved && !!pan?.checks?.componentsMoved,
    pan
      ? `pan: mask moved ${pan.follow?.maskDeltaMag}px, component mean moved ${pan.follow?.componentMeanMag}px ` +
        `(${Math.round((pan.follow?.movingFrac || 0) * 100)}% of shared components moved, direction cos ${pan.follow?.meanDirectionCosine}), ` +
        `per-frame max ${pan.checks.maxStepFrac}W, target jump ${pan.checks.maxTargetStepFrac}W`
      : 'out/realtime-check-pan.json missing — the pan clip is required for this criterion'
  );
  add(
    '14',
    '人物外形由真 DOM 组件拼成且 0 layout',
    !!rt && rt.checks.layoutCount <= 1 && rt.checks.domComponents >= 100 && rt.checks.coversSilhouette,
    rt
      ? `${rt.checks.domComponents} component nodes (${rt.checks.visibleComponents} visible), LayoutCount ${rt.checks.layoutCount} over 10 s, ` +
        `silhouette coverage ${rt.checks.coverageRatio}, style props written: ${rt.checks.styleProps.join('/')}`
      : 'out/realtime-check.json missing'
  );
  add(
    '15',
    '组件随人物移动（覆盖 + 像素位移）',
    !!pan?.checks?.coverageB && pan.checks.pixelsChanged,
    pan
      ? `silhouette coverage A/B ${pan.coverageA?.ratio}/${pan.coverageB?.ratio}, changed pixels ${pan.pixelDiff?.frac}, ` +
        `magnitude ratio ${pan.follow?.magnitudeRatio}`
      : 'out/realtime-check-pan.json missing'
  );

  const report = {
    ranAt: new Date().toISOString(),
    criteria,
    pass: criteria.filter((c) => c.pass).length,
    fail: criteria.filter((c) => !c.pass).length,
    blockingFails: criteria
      .filter((c) => !c.pass && ['1', '4', '5', '12', '13', '14', '15'].includes(c.id))
      .map((c) => `${c.id} ${c.name}`),
  };
  await fs.writeFile(path.join(OUT, 'check-report.json'), JSON.stringify(report, null, 2));
  console.log(`\n${report.pass} pass / ${report.fail} fail`);
  if (report.blockingFails.length) {
    console.error('blocking: ' + report.blockingFails.join(' | '));
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error('[check] failed:', e);
  process.exit(1);
});
