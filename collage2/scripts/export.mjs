/**
 * export.mjs — render every poster page with Playwright and write PNG + score.
 *
 *   npm run export
 *
 * Runs Vite's dev server programmatically (the same source the browser demo
 * uses), waits for `window.__collage.ready`, screenshots at deviceScaleFactor 2
 * and records the layout/score/readings next to the PNG.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.env.PLAYWRIGHT_BROWSERS_PATH = process.env.PLAYWRIGHT_BROWSERS_PATH || path.resolve(ROOT, '..', '.pw-browsers');

const { buildPages } = await import('./pages.mjs');
const { chromium } = await import('playwright');
const { createServer } = await import('vite');
const sharp = (await import('sharp')).default;

const OUT = path.join(ROOT, 'out');

async function main() {
  await fs.mkdir(OUT, { recursive: true });
  await buildPages();
  const manifest = JSON.parse(await fs.readFile(path.join(ROOT, 'src', 'generated', 'pages.json'), 'utf8'));
  const failed = [];

  const server = await createServer({
    configFile: path.join(ROOT, 'vite.config.mjs'),
    server: { port: 5191, strictPort: true },
    logLevel: 'error',
  });
  await server.listen();
  const base = server.resolvedUrls?.local?.[0] || 'http://127.0.0.1:5191/';

  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  const results = [];
  try {
    for (const p of manifest) {
      const context = await browser.newContext({
        viewport: { width: p.canvas.w, height: p.canvas.h },
        deviceScaleFactor: 2,
      });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
      page.on('console', (m) => {
        if (m.type() === 'error') errors.push('console: ' + m.text());
      });

      const url = new URL(p.page + '?export=1', base).href;
      await page.goto(url, { waitUntil: 'load' });
      await page.waitForFunction(() => window.__collage && window.__collage.ready === true, null, { timeout: 45000 });
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(250);

      const png = path.join(OUT, `${p.id}.png`);
      await page.screenshot({
        path: png,
        clip: { x: 0, y: 0, width: p.canvas.w, height: p.canvas.h },
        animations: 'disabled',
      });

      const data = await page.evaluate(() => {
        const a = window.__collage;
        return {
          id: a.id,
          paradigm: a.paradigm,
          variant: a.variant,
          perf: a.perf,
          weights: a.weightPresets.default,
          result: a.result,
        };
      });
      const meta = await sharp(png).metadata();
      const wantW = p.canvas.w * 2;
      const wantH = p.canvas.h * 2;
      if (meta.width !== wantW || meta.height !== wantH) {
        errors.push(`size: ${meta.width}x${meta.height} != ${wantW}x${wantH}`);
      }
      if (errors.length) failed.push(p.id);
      const scoreFile = path.join(OUT, `${p.id}.score.json`);
      await fs.writeFile(
        scoreFile,
        JSON.stringify(
          {
            exportedAt: new Date().toISOString(),
            id: p.id,
            page: p.page,
            png: path.relative(ROOT, png),
            pngSize: { w: meta.width, h: meta.height },
            errors,
            ...data,
          },
          null,
          2
        )
      );
      const item = {
        id: p.id,
        png: path.relative(ROOT, png),
        score: path.relative(ROOT, scoreFile),
        size: `${meta.width}x${meta.height}`,
        solveMs: data.perf.solveMs,
        maskMs: data.perf.maskMs,
        readyMs: data.perf.readyMs,
        total: data.result.total,
        errors: errors.length,
      };
      results.push(item);
      console.log(`[export] ${p.id} ${item.size} total=${item.total} solve=${item.solveMs}ms ready=${item.readyMs}ms errors=${errors.length}`);
      await context.close();
    }
  } finally {
    await browser.close();
    await server.close();
  }

  await fs.writeFile(path.join(OUT, 'export-summary.json'), JSON.stringify(results, null, 2));
  console.log(`[export] wrote ${results.length} posters to out/`);
  if (failed.length) {
    console.error(`[export] failed: ${failed.join(', ')}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('[export] failed:', err);
  process.exit(1);
});
