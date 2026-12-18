/**
 * pages.mjs — build the static poster pages.
 *
 * Each poster JSON becomes a real multi-page HTML entry with the copy baked
 * into the DOM (no-JS requirement). JSON data is also embedded so the client
 * can solve and reposition the same nodes.
 *
 * Run before `vite dev` / `vite build` (see package.json scripts).
 */

import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderPoster } from '../src/templates/index.mjs';
import { cssVars } from '../src/lib/palette.mjs';
import { TYPE_SCALE } from '../src/lib/solve.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const POSTERS = path.join(ROOT, 'src', 'posters');
const GEN = path.join(ROOT, 'src', 'generated');
const MASKS = path.join(ROOT, 'public', 'masks');

const r2 = (v) => Math.round(v * 100) / 100;

function page({ poster, palette, box, maskUrl, gridUrl, gridBin, gridAlpha, artUrl }) {
  const vars = cssVars(palette);
  const varText = Object.entries(vars)
    .map(([k, v]) => `${k}: ${v};`)
    .join('\n    ');
  const cssName = poster.paradigm === 'negative' ? 'negative' : 'decor';
  const data = {
    poster: {
      id: poster.id,
      paradigm: poster.paradigm,
      canvas: poster.canvas,
      art: poster.art,
      artBox: poster.artBox,
      artSide: poster.artSide || 'left',
      copy: poster.copy,
      fragments: poster.fragments ?? 'auto',
      seed: poster.seed,
    },
    palette,
    maskUrl,
    gridUrl,
    gridBin,
    gridAlpha,
    box,
    artUrl,
    typeScale: TYPE_SCALE,
  };
  const body = renderPoster(poster, { artUrl, maskUrl, box, palette, artSide: poster.artSide });
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${poster.id} · collage2</title>
  <style>
    :root {
    ${varText}
    --canvas-w: ${poster.canvas.w}px;
    --canvas-h: ${poster.canvas.h}px;
    --margin-x: ${r2(poster.canvas.w * 0.06)}px;
    --margin-y: ${r2(poster.canvas.h * 0.05)}px;
    }
  </style>
  <link rel="stylesheet" href="/src/styles/base.css">
  <link rel="stylesheet" href="/src/styles/type.css">
  <link rel="stylesheet" href="/src/styles/${cssName}.css">
</head>
<body class="page" data-poster="${poster.id}" data-paradigm="${poster.paradigm}">
  <div class="stage" id="stage">
    ${body}
  </div>
  <script type="application/json" id="poster-data">${JSON.stringify(data)}</script>
  <script type="module" src="/src/poster.js"></script>
</body>
</html>
`;
}

export async function buildPages() {
  await fs.mkdir(GEN, { recursive: true });
  const files = (await fs.readdir(POSTERS)).filter((f) => f.endsWith('.json')).sort();
  const manifest = [];
  for (const f of files) {
    const poster = JSON.parse(await fs.readFile(path.join(POSTERS, f), 'utf8'));
    const paletteFile = path.join(GEN, `palette-${poster.id}.json`);
    const palette = JSON.parse(await fs.readFile(paletteFile, 'utf8'));
    const meta = JSON.parse(await fs.readFile(path.join(MASKS, `${poster.id}.meta.json`), 'utf8'));
    // Fail loudly if the artwork changed without re-running prepare: otherwise
    // the page would silently pair a new image with an old mask.
    const artBuf = await fs.readFile(path.join(ROOT, 'public', poster.art));
    const artHash = crypto.createHash('sha1').update(artBuf).digest('hex').slice(0, 12);
    if (meta.artHash && meta.artHash !== artHash) {
      throw new Error(
        `[pages] ${poster.id}: artwork hash ${artHash} != mask hash ${meta.artHash}. Run \`npm run prepare\` first.`
      );
    }
    const box = meta.box;
    const maskUrl = `/masks/${poster.id}.png`;
    const gridUrl = `/masks/${poster.id}.grid.png`;
    const gridBin = `/masks/${poster.id}.grid.bin`;
    const gridAlpha = (await fs.readFile(path.join(MASKS, `${poster.id}.grid.bin`))).toString('base64');
    const artUrl = `/${poster.art}`;
    const html = page({ poster, palette, box, maskUrl, gridUrl, gridBin, gridAlpha, artUrl });
    const out = path.join(ROOT, `poster-${poster.id}.html`);
    await fs.writeFile(out, html);
    manifest.push({
      id: poster.id,
      paradigm: poster.paradigm,
      page: `poster-${poster.id}.html`,
      canvas: poster.canvas,
      art: poster.art,
      mask: maskUrl,
      box,
      palette,
      seed: poster.seed,
    });
  }
  await fs.writeFile(path.join(GEN, 'pages.json'), JSON.stringify(manifest, null, 2));
  return manifest;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  buildPages()
    .then((m) => console.log(`[pages] wrote ${m.length} poster pages`))
    .catch((e) => {
      console.error('[pages] failed:', e);
      process.exit(1);
    });
}
