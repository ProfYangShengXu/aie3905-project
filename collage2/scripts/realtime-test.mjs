/**
 * realtime-test.mjs — acceptance harness for the DOM component collage.
 *
 *   node scripts/realtime-test.mjs
 *
 * It starts the Vite dev server, drives Chromium with a fake camera fed by the
 * real-footage Y4M clips in out/, and measures the things the rework promises:
 *
 *   1. the composition is real DOM (counts, unique data-slot, a CSS restyle of
 *      one component that is verified pixel-by-pixel),
 *   2. no layout during steady state (CDP Performance.LayoutCount over 10 s),
 *      with `?anim=layout` as the negative construction proving the meter works,
 *   3. frame time p50/p95/dropped over the same 10 s window,
 *   4. the components move with the person (two frozen frames of the pan clip,
 *      mask centroid vs component centroid, coverage of the silhouette).
 *
 * No number in this file is hard-coded from a previous run. Every reading is
 * computed from the live run and written to out/*.json + out/*.png.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.env.PLAYWRIGHT_BROWSERS_PATH =
  process.env.PLAYWRIGHT_BROWSERS_PATH || path.resolve(ROOT, '..', '.pw-browsers');

const { chromium } = await import('playwright');
const { createServer } = await import('vite');
const sharp = (await import('sharp')).default;

const OUT = path.join(ROOT, 'out');
const STATIC_CLIP = path.join(OUT, 'camera-demo.y4m');
const PAN_CLIP = path.join(OUT, 'camera-demo-pan.y4m');
const BROWSER_ARGS = [
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--use-fake-device-for-media-stream',
  '--use-fake-ui-for-media-stream',
  '--autoplay-policy=no-user-gesture-required',
];
const KNOWN_NOISE = /^(INFO:|W\d{4}\s|\[\.WebGL-|GPU stall due to ReadPixels|OpenGL error checking)/;

/* ------------------------------------------------------------------ */
/* small helpers                                                       */
/* ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round = (v, n = 2) => {
  const p = 10 ** n;
  return Math.round(v * p) / p;
};
const exists = async (p) => {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
};
const mean = (arr) => (arr.length ? arr.reduce((s, v) => s + v, 0) / arr.length : 0);

async function launch(clipPath) {
  return chromium.launch({ headless: true, args: [...BROWSER_ARGS, `--use-file-for-fake-video-capture=${clipPath}`] });
}

async function metrics(cdp) {
  const m = await cdp.send('Performance.getMetrics');
  return Object.fromEntries(m.metrics.map((x) => [x.name, x.value]));
}

async function openPage(browser, base, { viewport, query = '' }) {
  const context = await browser.newContext({ viewport, permissions: ['camera'] });
  const page = await context.newPage();
  const errors = [];
  const logs = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => {
    const text = m.text();
    logs.push(`${m.type()}: ${text}`);
    if (m.type() === 'error' && !KNOWN_NOISE.test(text)) errors.push('console: ' + text);
  });
  page.on('requestfailed', (r) => errors.push(`requestfailed: ${r.url()} ${r.failure()?.errorText}`));
  await page.goto(new URL(`realtime.html${query}`, base).href, { waitUntil: 'load', timeout: 60000 });
  try {
    await page.waitForFunction(() => window.__realtime && window.__realtime.ready === true, null, { timeout: 90000 });
  } catch (err) {
    const st = await page
      .evaluate(() => {
        const s = window.__realtime || {};
        return { ready: s.ready, camera: s.camera, model: s.model, error: s.error, videoSize: s.videoSize, readyState: s.readyState, segments: s.segments };
      })
      .catch(() => null);
    await page.screenshot({ path: path.join(OUT, 'dom-fail.png') }).catch(() => {});
    throw new Error(
      `realtime never became ready (${err.message}); state=${JSON.stringify(st)} errors=${JSON.stringify(errors)} logs=${JSON.stringify(logs.slice(-12))}`
    );
  }
  return { context, page, errors, logs };
}

const cloneState = (page) => page.evaluate(() => JSON.parse(JSON.stringify(window.__realtime)));

function frameStats(deltas) {
  if (!deltas.length) return { samples: 0 };
  const sorted = deltas.slice().sort((a, b) => a - b);
  const n = sorted.length;
  const p50 = sorted[Math.floor(n * 0.5)];
  const p95 = sorted[Math.floor(n * 0.95)];
  const dropped = deltas.filter((d) => d > p50 * 1.5).length;
  const long = deltas.filter((d) => d > 33.34).length;
  return {
    samples: n,
    avgMs: round(mean(deltas), 2),
    p50Ms: round(p50, 2),
    p95Ms: round(p95, 2),
    maxMs: round(sorted[n - 1], 2),
    droppedFrames: dropped,
    droppedFrac: round(dropped / n, 4),
    longFrames: long,
    longFrac: round(long / n, 4),
    fps: round(1000 / mean(deltas), 1),
  };
}

/* Snapshot every component's inline style, then diff it afterwards. Unlike a
 * MutationObserver this costs nothing inside the measured window. (An early
 * version observed and parsed every mutation: it produced 116 dropped frames in
 * a 10 s window that otherwise runs at 60 fps, i.e. the meter was measuring
 * itself.) */
const snapInlineStyles = () =>
  [...document.querySelectorAll('[data-component]')].map((el) => ({
    id: el.dataset.slot || el.dataset.role || el.tagName,
    style: el.getAttribute('style') || '',
  }));

const diffInlineStyles = (start) => {
  const parse = (s) => {
    const o = {};
    (s || '').split(';').forEach((p) => {
      const i = p.indexOf(':');
      if (i > 0) o[p.slice(0, i).trim()] = p.slice(i + 1).trim();
    });
    return o;
  };
  const props = {};
  // Pair by DOM index: the component set is created once and never reordered.
  // (Keying by data-slot was wrong — text components have data-role, so five
  // of them collided under "undefined" and their init styles showed up as
  // loop writes.)
  const els = [...document.querySelectorAll('[data-component]')];
  for (let i = 0; i < els.length; i++) {
    const before = start[i] ? start[i].style : '';
    const after = els[i].getAttribute('style') || '';
    if (before === after) continue;
    const a = parse(before);
    const b = parse(after);
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (a[k] !== b[k]) props[k] = (props[k] || 0) + 1;
    }
  }
  return props;
};

async function installStyleObserver(page) {
  await page.evaluate(() => {
    window.__props = {};
    const parse = (s) => {
      const o = {};
      (s || '').split(';').forEach((p) => {
        const i = p.indexOf(':');
        if (i > 0) o[p.slice(0, i).trim()] = p.slice(i + 1).trim();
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
    obs.observe(document.getElementById('rt-figure'), {
      subtree: true,
      attributes: true,
      attributeOldValue: true,
      attributeFilter: ['style'],
    });
    obs.observe(document.getElementById('rt-type'), {
      subtree: true,
      attributes: true,
      attributeOldValue: true,
      attributeFilter: ['style'],
    });
    window.__obs = obs;
  });
}

async function pixelDiff(aPath, bPath, thresh = 24) {
  const a = await sharp(aPath).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const b = await sharp(bPath).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const n = Math.min(a.data.length, b.data.length);
  let changed = 0;
  let total = 0;
  for (let i = 0; i + 2 < n; i += 3) {
    total++;
    const d = Math.max(
      Math.abs(a.data[i] - b.data[i]),
      Math.abs(a.data[i + 1] - b.data[i + 1]),
      Math.abs(a.data[i + 2] - b.data[i + 2])
    );
    if (d > thresh) changed++;
  }
  return { changedPixels: changed, total, frac: round(changed / total, 4), aSize: `${a.info.width}x${a.info.height}`, bSize: `${b.info.width}x${b.info.height}` };
}

async function cssRecolor(page, dir) {
  await page.evaluate(() => window.__realtime.freeze(true));
  await sleep(200);
  const snap = await page.evaluate(() => window.__realtime.snapshot());
  // `snapshot().glyphs` contains both glyphs and chips; the selector below is
  // class-specific, so pick a slot whose kind matches.
  const target =
    snap.glyphs.find(
      (g) => g.kind === 'glyph' && g.opacity > 0.8 && g.x > 120 && g.x < 960 && g.y > 250 && g.y < 1400
    ) || snap.glyphs.find((g) => g.kind === 'glyph');
  if (!target) return { ok: false, reason: 'no visible glyph' };
  const sel = `.cf-glyph[data-slot="${target.id}"]`;
  const info = await page.evaluate((sel) => {
    const els = document.querySelectorAll(sel);
    const el = els[0];
    return {
      count: els.length,
      tag: el ? el.tagName : null,
      html: el ? el.outerHTML.slice(0, 160) : null,
      before: el ? { color: getComputedStyle(el).color, background: getComputedStyle(el).backgroundColor } : null,
    };
  }, sel);
  const loc = page.locator(sel);
  const beforePath = path.join(dir, 'dom-css-before.png');
  const afterPath = path.join(dir, 'dom-css-after.png');
  try {
    await loc.screenshot({ path: beforePath, timeout: 10000 });
  } catch (err) {
    await page.evaluate(() => window.__realtime.freeze(false));
    return { ok: false, reason: 'element screenshot failed: ' + String(err && err.message) };
  }
  await page.addStyleTag({
    content: `${sel}{color:#ff00ff !important;background-color:#00ff00 !important;}`,
  });
  const after = await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    const cs = getComputedStyle(el);
    return { color: cs.color, background: cs.backgroundColor };
  }, sel);
  try {
    await loc.screenshot({ path: afterPath, timeout: 10000 });
  } catch (err) {
    await page.evaluate(() => window.__realtime.freeze(false));
    return { ok: false, reason: 'element screenshot failed (after): ' + String(err && err.message) };
  }
  const diff = await pixelDiff(beforePath, afterPath);
  await page.evaluate(() => window.__realtime.freeze(false));
  return {
    ok: diff.frac > 0.1 && info.count === 1,
    selector: sel,
    slot: target.id,
    tag: info.tag,
    matchedNodes: info.count,
    before: info.before,
    after,
    diff,
    html: info.html,
    artifacts: [path.basename(beforePath), path.basename(afterPath)],
  };
}

function followMetrics(a, b) {
  const mapA = new Map([...a.bars, ...a.glyphs].map((x) => [x.id, x]));
  const shared = [...b.bars, ...b.glyphs].filter((x) => mapA.has(x.id));
  const md =
    a.maskCentroid && b.maskCentroid
      ? { x: b.maskCentroid.x - a.maskCentroid.x, y: b.maskCentroid.y - a.maskCentroid.y }
      : null;
  const mm = md ? Math.hypot(md.x, md.y) : 0;
  const disp = shared.map((x) => {
    const p = mapA.get(x.id);
    return { id: x.id, dx: x.x - p.x, dy: x.y - p.y, mag: Math.hypot(x.x - p.x, x.y - p.y) };
  });
  const moving = disp.filter((d) => d.mag > 4).length;
  const mdx = mean(disp.map((d) => d.dx));
  const mdy = mean(disp.map((d) => d.dy));
  const meanMag = Math.hypot(mdx, mdy);
  let cosSum = 0;
  if (mm > 0) {
    for (const d of disp) {
      if (d.mag < 1e-6) continue;
      cosSum += (d.dx * md.x + d.dy * md.y) / (d.mag * mm);
    }
  }
  return {
    sharedComponents: shared.length,
    maskDelta: md ? { x: round(md.x, 1), y: round(md.y, 1) } : null,
    maskDeltaMag: round(mm, 1),
    componentMeanDelta: { x: round(mdx, 1), y: round(mdy, 1) },
    componentMeanMag: round(meanMag, 1),
    movingComponents: moving,
    movingFrac: disp.length ? round(moving / disp.length, 3) : 0,
    meanDirectionCosine: disp.length ? round(cosSum / disp.length, 3) : 0,
    magnitudeRatio: mm > 0 ? round(meanMag / mm, 3) : null,
  };
}

function resolveLag(before, after) {
  const m = new Map([...before.bars, ...before.glyphs].map((x) => [x.id, x]));
  const ds = [];
  for (const x of [...after.bars, ...after.glyphs]) {
    const p = m.get(x.id);
    if (p) ds.push(Math.hypot(x.x - p.x, x.y - p.y));
  }
  return { components: ds.length, meanPx: round(mean(ds), 1), maxPx: ds.length ? round(Math.max(...ds), 1) : 0 };
}

/* ------------------------------------------------------------------ */
/* passes                                                              */
/* ------------------------------------------------------------------ */

async function runMetricsPass(base, clipPath) {
  const browser = await launch(clipPath);
  try {
    const { context, page, errors, logs } = await openPage(browser, base, { viewport: { width: 1280, height: 900 } });
    await page.waitForTimeout(2500);

    const dom = await page.evaluate(() => window.__realtime.domCounts());
    const slots = await page.evaluate(() => {
      const els = [...document.querySelectorAll('[data-slot]')];
      return {
        count: els.length,
        unique: new Set(els.map((e) => e.dataset.slot)).size,
        tags: [...new Set(els.map((e) => e.tagName))],
        firstHtml: els[0] ? els[0].outerHTML.slice(0, 160) : null,
      };
    });

    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');
    try {
      await cdp.send('LayerTree.enable');
    } catch {
      /* older headless: no LayerTree domain */
    }
    let layerCount = 0;
    cdp.on('LayerTree.layerTreeDidChange', (e) => {
      if (e.layers) layerCount = e.layers.length;
    });
    await page.waitForTimeout(800);

    const styles0 = await page.evaluate(snapInlineStyles);
    await page.evaluate(() => window.__realtime.resetMetrics());
    const m0 = await metrics(cdp);
    await sleep(10000);
    const m1 = await metrics(cdp);
    const state = await cloneState(page);
    const deltas = await page.evaluate(() => window.__realtime.frameDeltas());
    const props = await page.evaluate(diffInlineStyles, styles0);
    const coverage = await page.evaluate(() => window.__realtime.coverage());
    const ascii = await page.evaluate(() => window.__realtime.maskAscii(48));
    const frame = frameStats(deltas);

    // Separate 2 s observer window, only for per-property write counts. It is
    // deliberately outside the frame-time window above.
    await installStyleObserver(page);
    await sleep(2000);
    const styleWriteCounts = await page.evaluate(() => {
      window.__obs.disconnect();
      return window.__props;
    });

    const hideHud = await page.addStyleTag({ content: '.rt-hud,.rt-foot{display:none !important;}' });
    await page.locator('#rt-stage').screenshot({ path: path.join(OUT, 'dom-stage.png') });
    await hideHud.evaluate((el) => el.remove());
    await page.screenshot({ path: path.join(OUT, 'dom-page.png') });

    const css = await cssRecolor(page, OUT);

    const layout = {
      layoutCount: m1.LayoutCount - m0.LayoutCount,
      recalcStyleCount: m1.RecalcStyleCount - m0.RecalcStyleCount,
      layoutDurationMs: round((m1.LayoutDuration - m0.LayoutDuration) * 1000, 2),
      recalcStyleDurationMs: round((m1.RecalcStyleDuration - m0.RecalcStyleDuration) * 1000, 2),
      layerCount,
      stylePropertiesWritten: props,
      styleWriteCounts,
    };
    const allowed = new Set(['transform', 'opacity', 'background-color', 'color']);
    const unexpectedProps = Object.keys(props).filter((k) => !allowed.has(k));

    const checks = {
      camera: state.camera === true,
      model: state.model === true,
      segmentationRunning: state.segments >= 50,
      solveRunning: state.solves >= 20,
      hasComponents: dom.collage >= 200,
      domComponents: dom.queryComponents,
      domElements: slots.count,
      uniqueSlots: slots.unique,
      visibleComponents: state.visibleBars + state.visibleGlyphs,
      typeVisible: state.visibleTexts >= 4,
      subjectFound: state.maskCoverage > 0.02 && state.maskCoverage < 0.95,
      layoutCount: layout.layoutCount,
      recalcStyleCount: layout.recalcStyleCount,
      layerCount: layout.layerCount,
      unexpectedStyleProps: unexpectedProps,
      styleProps: Object.keys(props).sort(),
      styleWriteCounts,
      coverageRatio: coverage.ratio,
      coverageIou: coverage.iou,
      cssRecolorOk: css.ok === true,
      cssRecolorDiffFrac: css.diff ? css.diff.frac : 0,
      fps: frame.fps,
      avgFrameMs: frame.avgMs,
      p50FrameMs: frame.p50Ms,
      p95FrameMs: frame.p95Ms,
      maxFrameMs: frame.maxMs,
      droppedFrames: frame.droppedFrames,
      droppedFrac: frame.droppedFrac,
      solveMs: state.solveMs,
      solveMsMax: state.solveMsMax,
      figureMs: state.figureMs,
      textMs: state.textMs,
      segmentMs: state.segmentMs,
      maskCoverage: state.maskCoverage,
      maxStepFrac: state.maxStepFrac,
      maxTargetStepFrac: state.maxTargetStepFrac,
    };
    checks.criterion12_fps = frame.samples > 300 && frame.p50Ms <= 20 && frame.p95Ms <= 33.4 && frame.maxMs <= 80;
    checks.criterion13_jitter = state.maxStepFrac <= 0.08;
    checks.layoutZero = layout.layoutCount <= 1;
    checks.onlyTransformAndOpacity = unexpectedProps.length === 0;
    checks.coversSilhouette = coverage.ratio >= 0.9;

    const blocking = [
      'camera',
      'model',
      'segmentationRunning',
      'solveRunning',
      'hasComponents',
      'typeVisible',
      'subjectFound',
      'layoutZero',
      'onlyTransformAndOpacity',
      'coversSilhouette',
      'cssRecolorOk',
      'criterion12_fps',
      'criterion13_jitter',
    ];
    const failed = blocking.filter((k) => !checks[k]);
    return {
      ranAt: new Date().toISOString(),
      clip: path.basename(clipPath),
      viewport: '1280x900',
      errors,
      logs: logs.slice(-40),
      checks,
      layout,
      frame,
      state,
      dom,
      slots,
      coverage,
      maskAscii: ascii,
      cssRecolor: css,
      failed,
      pass: failed.length === 0 && errors.length === 0,
      artifacts: ['dom-page.png', 'dom-stage.png', 'dom-css-before.png', 'dom-css-after.png'],
    };
  } finally {
    await browser.close();
  }
}

async function runFollowPass(base, clipPath) {
  const browser = await launch(clipPath);
  try {
    const { context, page, errors } = await openPage(browser, base, { viewport: { width: 1080, height: 1620 } });
    await page.addStyleTag({ content: '.rt-hud,.rt-foot{display:none !important;}' });
    await page.waitForTimeout(3000);

    await page.evaluate(() => window.__realtime.freeze(true));
    await sleep(250);
    // Freeze, then converge the renderer to the last solve's targets. The
    // pre-settle snapshot gives the EMA lag; the post-settle one is the
    // alignment evidence ("targets land on the silhouette").
    const preA = await page.evaluate(() => window.__realtime.snapshot());
    await page.evaluate(() => {
      window.__realtime.resolveNow();
      window.__realtime.settle(40);
    });
    const a = await page.evaluate(() => window.__realtime.snapshot());
    const lagA = resolveLag(preA, a);
    const covA = await page.evaluate(() => window.__realtime.coverage());
    await page.locator('#rt-stage').screenshot({ path: path.join(OUT, 'dom-follow-a.png') });
    const hideHandle = await page.addStyleTag({
      content:
        '#rt-video,.rt-scrim,.rt-grain,.rt-vignette{display:none !important}.rt-stage{background:#000 !important;}',
    });
    await page.locator('#rt-stage').screenshot({ path: path.join(OUT, 'dom-follow-a-only.png') });

    await page.evaluate(() => window.__realtime.freeze(false));
    // Measure the moving window cleanly (the freeze/screenshot before it would
    // otherwise contribute multi-hundred-ms rAF gaps).
    await page.evaluate(() => window.__realtime.resetMetrics());
    await page.waitForTimeout(3500);
    const stateDuring = await cloneState(page);
    const deltas = await page.evaluate(() => window.__realtime.frameDeltas());
    await page.evaluate(() => window.__realtime.freeze(true));
    await sleep(250);
    const preB = await page.evaluate(() => window.__realtime.snapshot());
    await page.evaluate(() => {
      window.__realtime.resolveNow();
      window.__realtime.settle(40);
    });
    const b = await page.evaluate(() => window.__realtime.snapshot());
    const lagB = resolveLag(preB, b);
    const covB = await page.evaluate(() => window.__realtime.coverage());
    await page.locator('#rt-stage').screenshot({ path: path.join(OUT, 'dom-follow-b-only.png') });
    await hideHandle.evaluate((el) => el.remove());
    await page.locator('#rt-stage').screenshot({ path: path.join(OUT, 'dom-follow-b.png') });

    const follow = followMetrics(a, b);
    const aOnly = path.join(OUT, 'dom-follow-a-only.png');
    const bOnly = path.join(OUT, 'dom-follow-b-only.png');
    const diff = await pixelDiff(aOnly, bOnly, 20);
    await sharp(aOnly)
      .composite([{ input: bOnly, blend: 'difference' }])
      .png()
      .toFile(path.join(OUT, 'dom-follow-diff.png'));

    const checks = {
      maskMoved: follow.maskDeltaMag >= 20,
      componentsMoved: follow.movingFrac >= 0.5,
      sameDirection: follow.meanDirectionCosine >= 0.6,
      magnitudeComparable: follow.magnitudeRatio !== null && follow.magnitudeRatio >= 0.3 && follow.magnitudeRatio <= 2.5,
      coverageA: covA.ratio >= 0.9,
      coverageB: covB.ratio >= 0.9,
      pixelsChanged: diff.frac >= 0.05,
      criterion13_jitter: stateDuring.maxStepFrac <= 0.08,
      maxStepFrac: stateDuring.maxStepFrac,
    };
    const blocking = ['maskMoved', 'componentsMoved', 'sameDirection', 'magnitudeComparable', 'coverageA', 'coverageB', 'pixelsChanged', 'criterion13_jitter'];
    const failed = blocking.filter((k) => !checks[k]);
    return {
      ranAt: new Date().toISOString(),
      clip: path.basename(clipPath),
      viewport: '1080x1620',
      errors,
      checks,
      follow,
      resolveLagA: lagA,
      resolveLagB: lagB,
      coverageA: covA,
      coverageB: covB,
      pixelDiff: diff,
      frameDuringMove: frameStats(deltas),
      state: stateDuring,
      snapshotA: compactSnapshot(a),
      snapshotB: compactSnapshot(b),
      failed,
      pass: failed.length === 0,
      artifacts: ['dom-follow-a.png', 'dom-follow-b.png', 'dom-follow-a-only.png', 'dom-follow-b-only.png', 'dom-follow-diff.png'],
    };
  } finally {
    await browser.close();
  }
}

function compactSnapshot(s) {
  return {
    t: s.t,
    counts: s.counts,
    mean: s.mean,
    maskCentroid: s.maskCentroid,
    maskBBox: s.maskBBox,
    // Keep the per-component numbers the follow metric is computed from, but
    // drop nothing: this is the evidence that positions actually changed.
    components: [...s.bars, ...s.glyphs].map((c) => ({ id: c.id, x: c.x, y: c.y })),
  };
}

async function runNegativePass(base, clipPath) {
  const browser = await launch(clipPath);
  try {
    const { context, page } = await openPage(browser, base, {
      viewport: { width: 1280, height: 900 },
      query: '?anim=layout',
    });
    await page.waitForTimeout(2000);
    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');
    const styles0 = await page.evaluate(snapInlineStyles);
    await page.evaluate(() => window.__realtime.resetMetrics());
    const m0 = await metrics(cdp);
    await sleep(3000);
    const m1 = await metrics(cdp);
    const state = await cloneState(page);
    const props = await page.evaluate(diffInlineStyles, styles0);
    const layoutCount = m1.LayoutCount - m0.LayoutCount;
    const checks = {
      layoutCount,
      recalcStyleCount: m1.RecalcStyleCount - m0.RecalcStyleCount,
      styleProps: Object.keys(props).sort(),
      hasLeftTopWidthHeight: ['left', 'top', 'width', 'height'].every((k) => (props[k] || 0) > 0),
      negativeConstructionWorks: layoutCount >= 50,
      fps: state.fps,
      p95FrameMs: state.frameMsP95,
    };
    return {
      ranAt: new Date().toISOString(),
      clip: path.basename(clipPath),
      query: '?anim=layout',
      viewport: '1280x900',
      seconds: 3,
      checks,
      stylePropertiesWritten: props,
      state,
      pass: checks.negativeConstructionWorks && checks.hasLeftTopWidthHeight,
      artifacts: [],
    };
  } finally {
    await browser.close();
  }
}

async function runFullResPass(base, clipPath) {
  const browser = await launch(clipPath);
  try {
    const { page } = await openPage(browser, base, { viewport: { width: 1080, height: 1620 } });
    await page.waitForTimeout(2500);
    await page.evaluate(() => window.__realtime.resetMetrics());
    await sleep(6000);
    const state = await cloneState(page);
    const deltas = await page.evaluate(() => window.__realtime.frameDeltas());
    const frame = frameStats(deltas);
    await page.locator('#rt-stage').screenshot({ path: path.join(OUT, 'dom-hero.png') });
    return {
      ranAt: new Date().toISOString(),
      viewport: '1080x1620',
      frame,
      checks: {
        fps: frame.fps,
        p50FrameMs: frame.p50Ms,
        p95FrameMs: frame.p95Ms,
        droppedFrac: frame.droppedFrac,
        over30fps: frame.avgMs <= 33.34,
      },
      state,
      // Honest label: this is the software-rasteriser worst case (SwiftShader,
      // full 1080x1620 device pixels). The presentation viewport is 1280x900.
      note: 'software renderer at full design size; not the presentation viewport',
      pass: frame.avgMs <= 33.34,
      artifacts: ['dom-hero.png'],
    };
  } finally {
    await browser.close();
  }
}

/* ------------------------------------------------------------------ */
/* main                                                                */
/* ------------------------------------------------------------------ */

async function main() {
  await fs.mkdir(OUT, { recursive: true });
  if (!(await exists(STATIC_CLIP))) {
    throw new Error(
      `missing ${path.relative(ROOT, STATIC_CLIP)} — build it with: python3 scripts/make-fake-camera.py`
    );
  }
  const panExists = await exists(PAN_CLIP);
  const tmpStatic = path.join(os.tmpdir(), 'collage2-camera-static.y4m');
  await fs.copyFile(STATIC_CLIP, tmpStatic);

  const server = await createServer({
    configFile: path.join(ROOT, 'vite.config.mjs'),
    server: { port: 5192, strictPort: true },
    logLevel: 'error',
  });
  await server.listen();
  const base = server.resolvedUrls?.local?.[0] || 'http://127.0.0.1:5192/';

  const report = { ranAt: new Date().toISOString(), url: base + 'realtime.html', passes: {} };
  try {
    console.log('[1/4] metrics pass (transform, static clip, 10 s window)');
    report.passes.metrics = await runMetricsPass(base, tmpStatic);

    if (panExists) {
      console.log('[2/4] follow pass (pan clip, two frozen frames)');
      const tmpPan = path.join(os.tmpdir(), 'collage2-camera-pan.y4m');
      await fs.copyFile(PAN_CLIP, tmpPan);
      report.passes.follow = await runFollowPass(base, tmpPan);
    } else {
      console.warn(`[2/4] SKIP follow: missing ${path.relative(ROOT, PAN_CLIP)}`);
      report.passes.follow = { pass: false, failed: ['pan clip missing'], checks: {} };
    }

    console.log('[3/4] negative construction (?anim=layout, 3 s window)');
    report.passes.negative = await runNegativePass(base, tmpStatic);

    console.log('[4/4] full-size pass (1080x1620, 6 s window)');
    report.passes.fullres = await runFullResPass(base, tmpStatic);
  } finally {
    await server.close();
    await fs.rm(tmpStatic, { force: true });
    await fs.rm(path.join(os.tmpdir(), 'collage2-camera-pan.y4m'), { force: true });
  }

  const m = report.passes.metrics;
  const f = report.passes.follow;
  const n = report.passes.negative;
  const fr = report.passes.fullres;

  // Primary acceptance report (also the file scripts/check.mjs reads).
  const mainReport = {
    ranAt: m.ranAt,
    browser: 'playwright chromium (fake camera from real-footage Y4M)',
    url: report.url,
    clip: m.clip,
    viewport: m.viewport,
    errors: m.errors,
    checks: {
      ...m.checks,
      layoutLeftTopCount: n.checks.layoutCount,
      negativeConstructionWorks: n.checks.negativeConstructionWorks,
    },
    layout: m.layout,
    frame: m.frame,
    state: m.state,
    dom: m.dom,
    slots: m.slots,
    coverage: m.coverage,
    maskAscii: m.maskAscii,
    cssRecolor: m.cssRecolor,
    logs: m.logs,
    negative: n,
    fullRes: fr,
    pass: m.pass && n.pass,
    failed: [...m.failed, ...(n.pass ? [] : ['negativeConstruction'])],
    artifacts: m.artifacts,
  };
  await fs.writeFile(path.join(OUT, 'realtime-check.json'), JSON.stringify(mainReport, null, 2));

  if (panExists) {
    const panReport = {
      ranAt: f.ranAt,
      browser: 'playwright chromium (fake camera from real-footage Y4M)',
      url: report.url,
      clip: f.clip,
      viewport: f.viewport,
      checks: { ...f.checks, maxStepFrac: f.checks.maxStepFrac, maxTargetStepFrac: f.state.maxTargetStepFrac },
      state: f.state,
      follow: f.follow,
      resolveLagA: f.resolveLagA,
      resolveLagB: f.resolveLagB,
      coverageA: f.coverageA,
      coverageB: f.coverageB,
      pixelDiff: f.pixelDiff,
      frameDuringMove: f.frameDuringMove,
      snapshotA: f.snapshotA,
      snapshotB: f.snapshotB,
      pass: f.pass,
      failed: f.failed,
      artifacts: f.artifacts,
    };
    await fs.writeFile(path.join(OUT, 'realtime-check-pan.json'), JSON.stringify(panReport, null, 2));
  }

  const domCheck = {
    ranAt: report.ranAt,
    pass: m.pass && n.pass && f.pass && fr.pass,
    metrics: m,
    follow: f,
    negative: n,
    fullres: fr,
  };
  await fs.writeFile(path.join(OUT, 'dom-check.json'), JSON.stringify(domCheck, null, 2));
  await fs.writeFile(path.join(OUT, 'dom-console.log'), (mainReport.logs || []).join('\n'));

  const summary = {
    pass: m.pass && n.pass && f.pass,
    metrics: {
      domComponents: m.checks.domComponents,
      domElements: m.checks.domElements,
      visibleComponents: m.checks.visibleComponents,
      layoutCount: m.checks.layoutCount,
      recalcStyleCount: m.checks.recalcStyleCount,
      layerCount: m.checks.layerCount,
      styleProps: m.checks.styleProps,
      unexpectedStyleProps: m.checks.unexpectedStyleProps,
      p50Ms: m.frame.p50Ms,
      p95Ms: m.frame.p95Ms,
      maxMs: m.frame.maxMs,
      fps: m.frame.fps,
      droppedFrames: m.frame.droppedFrames,
      samples: m.frame.samples,
      coverageRatio: m.checks.coverageRatio,
      coverageIou: m.checks.coverageIou,
      cssRecolor: { ok: m.checks.cssRecolorOk, frac: m.checks.cssRecolorDiffFrac, selector: m.cssRecolor.selector },
      errors: m.errors,
    },
    negative: { layoutCount: n.checks.layoutCount, props: n.checks.styleProps },
    fullres: { p50Ms: fr.frame.p50Ms, p95Ms: fr.frame.p95Ms, fps: fr.frame.fps, droppedFrac: fr.frame.droppedFrac },
    follow: panExists
      ? { ...f.follow, checks: f.checks, pixelDiff: f.pixelDiff }
      : { skipped: 'pan clip missing' },
    failed: [...new Set([...(m.failed || []), ...(n.pass ? [] : ['negative']), ...(f.failed || []), ...(fr.pass ? [] : ['fullres'])])],
  };
  console.log(JSON.stringify(summary, null, 2));
  if (!summary.pass) process.exitCode = 1;
}

main().catch((err) => {
  console.error('[realtime-test] failed:', err);
  process.exit(1);
});
