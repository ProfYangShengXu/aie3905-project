/**
 * prepare.mjs — build-time step: artwork -> alpha mask + palette CSS variables.
 *
 *   public/art/x.png ──> public/masks/<poster>.png   (alpha, shape-outside source)
 *                        public/masks/<poster>.meta.json
 *                        src/generated/palette-<poster>.json
 *
 * The mask is produced at the artwork box's pixel size and cover-cropped to
 * that box, so `shape-outside` and the Boundary integral image read the exact
 * same pixels (the architecture doc left this mapping undefined).
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { extractPalette, cssVars } from '../src/lib/palette.mjs';
import { makeArt } from './make-art.mjs';
import { coverCrop } from '../src/lib/boundary.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const POSTERS = path.join(ROOT, 'src', 'posters');
const GEN = path.join(ROOT, 'src', 'generated');
const MASKS = path.join(ROOT, 'public', 'masks');
const ART = path.join(ROOT, 'public', 'art');

const r2 = (v) => Math.round(v * 100) / 100;

async function readRGBA(file) {
  return sharp(file).rotate().ensureAlpha().raw().toBuffer({ resolveWithObject: true });
}

/** Derive an alpha channel from a near-uniform border colour (no alpha input). */
function deriveAlpha(rgba, w, h) {
  const border = [];
  const pad = Math.max(2, Math.round(Math.min(w, h) * 0.02));
  for (let y = 0; y < h; y += 2) {
    for (let x = 0; x < w; x += 2) {
      if (x < pad || x >= w - pad || y < pad || y >= h - pad) {
        const i = (y * w + x) * 4;
        border.push([rgba[i], rgba[i + 1], rgba[i + 2]]);
      }
    }
  }
  const med = [0, 1, 2].map((c) => {
    const vals = border.map((p) => p[c]).sort((a, b) => a - b);
    return vals[Math.floor(vals.length / 2)] || 255;
  });
  const out = new Uint8Array(w * h);
  for (let i = 0, p = 0; i < w * h; i++, p += 4) {
    const dr = rgba[p] - med[0];
    const dg = rgba[p + 1] - med[1];
    const db = rgba[p + 2] - med[2];
    const d = Math.sqrt(dr * dr + dg * dg + db * db);
    out[i] = Math.max(0, Math.min(255, Math.round(((d - 14) / 34) * 255)));
  }
  return out;
}

function alphaFrom(rgba, w, h) {
  let transparent = 0;
  for (let i = 3; i < rgba.length; i += 4) if (rgba[i] < 250) transparent++;
  if (transparent > w * h * 0.005) {
    const out = new Uint8Array(w * h);
    for (let i = 0, p = 3; i < w * h; i++, p += 4) out[i] = rgba[p];
    return { alpha: out, derived: false };
  }
  return { alpha: deriveAlpha(rgba, w, h), derived: true };
}

function bboxOf(alpha, w, h, threshold = 20) {
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (alpha[y * w + x] > threshold) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) return { x: 0, y: 0, w, h };
  const padX = Math.round((x1 - x0 + 1) * 0.02);
  const padY = Math.round((y1 - y0 + 1) * 0.02);
  return {
    x: Math.max(0, x0 - padX),
    y: Math.max(0, y0 - padY),
    w: Math.min(w, x1 + 1 + padX) - Math.max(0, x0 - padX),
    h: Math.min(h, y1 + 1 + padY) - Math.max(0, y0 - padY),
  };
}

export async function prepare({ verbose = true } = {}) {
  await fs.mkdir(GEN, { recursive: true });
  await fs.mkdir(MASKS, { recursive: true });
  await fs.mkdir(ART, { recursive: true });
  await makeArt();

  const files = (await fs.readdir(POSTERS)).filter((f) => f.endsWith('.json')).sort();
  const summary = [];
  for (const f of files) {
    const t0 = performance.now();
    const poster = JSON.parse(await fs.readFile(path.join(POSTERS, f), 'utf8'));
    const artPath = path.join(ROOT, 'public', poster.art);
    const buf = await fs.readFile(artPath);
    const { data, info } = await readRGBA(artPath);
    const { alpha, derived } = alphaFrom(data, info.width, info.height);
    const bb = bboxOf(alpha, info.width, info.height);
    const box = {
      x: (poster.artBox?.x ?? 0.5) * poster.canvas.w,
      y: (poster.artBox?.y ?? 0.12) * poster.canvas.h,
      w: (poster.artBox?.w ?? 0.44) * poster.canvas.w,
      h: (poster.artBox?.h ?? 0.76) * poster.canvas.h,
    };
    // The visible <img> is object-fit: cover inside the artwork box. The mask
    // must be cropped exactly the same way, otherwise shape-outside wraps a
    // different silhouette than the one on screen (measured 49.8% of ink in
    // the wrong place on comp-wide-negative). Do NOT crop to the alpha bbox
    // first: that changes the scale relative to the visible image.
    const crop = coverCrop(info.width, info.height, box.w, box.h);
    const sx = Math.max(0, Math.min(info.width - 1, Math.round(crop.sx)));
    const sy = Math.max(0, Math.min(info.height - 1, Math.round(crop.sy)));
    const sw = Math.max(1, Math.min(info.width - sx, Math.round(crop.sw)));
    const sh = Math.max(1, Math.min(info.height - sy, Math.round(crop.sh)));

    // Build a white RGB + alpha mask at source resolution, then crop/resize it.
    const maskSrc = Buffer.alloc(info.width * info.height * 4);
    for (let i = 0, p = 0; i < alpha.length; i++, p += 4) {
      maskSrc[p] = 255;
      maskSrc[p + 1] = 255;
      maskSrc[p + 2] = 255;
      maskSrc[p + 3] = alpha[i];
    }
    const boxW = Math.max(16, Math.round(box.w));
    const boxH = Math.max(16, Math.round(box.h));
    const maskBuf = await sharp(maskSrc, { raw: { width: info.width, height: info.height, channels: 4 } })
      .extract({ left: sx, top: sy, width: sw, height: sh })
      .resize(boxW, boxH, { fit: 'fill' })
      .png()
      .toBuffer();

    const maskFile = path.join(MASKS, `${poster.id}.png`);
    await fs.writeFile(maskFile, maskBuf);
    // Boundary only needs 192x256. Keeping the full-res PNG for shape-outside
    // and a small grid for the integral image cuts mask load from ~95 ms (a
    // 907x1523 decode) to a few milliseconds.
    const gridBuf = await sharp(maskBuf).resize(192, 256, { fit: 'fill' }).png().toBuffer();
    const gridFile = path.join(MASKS, `${poster.id}.grid.png`);
    await fs.writeFile(gridFile, gridBuf);
    // Raw alpha (49 KB, no PNG decode) is what Boundary actually consumes.
    const gridRaw = await sharp(gridBuf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const gridAlpha = Buffer.alloc(192 * 256);
    for (let i = 0, p = 3; i < gridAlpha.length; i++, p += gridRaw.info.channels) gridAlpha[i] = gridRaw.data[p];
    await fs.writeFile(path.join(MASKS, `${poster.id}.grid.bin`), gridAlpha);
    const maskMeta = await sharp(maskBuf).raw().toBuffer({ resolveWithObject: true });
    let covered = 0;
    for (let p = 3; p < maskMeta.data.length; p += 4) covered += maskMeta.data[p] / 255;
    const coverage = covered / (boxW * boxH);
    const hash = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 12);

    await fs.writeFile(
      path.join(MASKS, `${poster.id}.meta.json`),
      JSON.stringify(
        {
          id: poster.id,
          art: poster.art,
          artHash: hash,
          derivedAlpha: derived,
          sourceSize: [info.width, info.height],
          bbox: bb,
          visibleCrop: { x: sx, y: sy, w: sw, h: sh },
          box: { x: r2(box.x), y: r2(box.y), w: r2(box.w), h: r2(box.h) },
          maskSize: [boxW, boxH],
          coverage: r2(coverage),
          maskUrl: `masks/${poster.id}.png`,
          gridUrl: `masks/${poster.id}.grid.png`,
          gridBin: `masks/${poster.id}.grid.bin`,
        },
        null,
        2
      )
    );

    const palette = await extractPalette(artPath, { seed: poster.seed, name: poster.id, source: poster.art });
    palette.maskCoverage = r2(coverage);
    palette.artHash = hash;
    await fs.writeFile(path.join(GEN, `palette-${poster.id}.json`), JSON.stringify(palette, null, 2));

    summary.push({
      id: poster.id,
      paradigm: poster.paradigm,
      mask: `${boxW}x${boxH}`,
      coverage,
      palette: palette.contrast,
      css: cssVars(palette),
      ms: Math.round(performance.now() - t0),
    });
    if (verbose) {
      console.log(
        `[prepare] ${poster.id.padEnd(18)} mask ${boxW}x${boxH} coverage=${(coverage * 100).toFixed(1)}% ink/paper=${palette.contrast.body}:1  ${Math.round(performance.now() - t0)}ms`
      );
    }
  }
  await fs.writeFile(path.join(GEN, 'prepare-summary.json'), JSON.stringify(summary, null, 2));
  return summary;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  prepare().catch((e) => {
    console.error('[prepare] failed:', e);
    process.exit(1);
  });
}
