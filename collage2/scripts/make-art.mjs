/**
 * make-art.mjs — deterministic demo artwork (transparent PNGs).
 *
 * The repo ships no copyrighted source images, so the example artworks are
 * vector silhouettes rendered with sharp. They exist to exercise the mask /
 * boundary / solver path with three genuinely different compositions
 * (full-canvas figure, tall narrow totem, wide low serpent).
 *
 * Run by scripts/prepare.mjs when public/art/*.png are missing.
 */

import sharp from 'sharp';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ART = path.join(ROOT, 'public', 'art');

const INK = '#123c3c';
const INK2 = '#1f5a54';
const ACCENT = '#c2693f';
const ACCENT2 = '#8f3f2a';

const svgHead = (w, h, body) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${body}</svg>`;

function mage() {
  return svgHead(
    900,
    1500,
    `
    <g fill="${INK}">
      <circle cx="450" cy="205" r="96"/>
      <path d="M350 300 Q450 245 550 300 L612 880 Q592 1200 560 1420 L340 1420 Q308 1200 288 880 Z"/>
      <path d="M332 560 Q190 620 120 790 Q95 850 140 882 Q190 812 260 700 Z"/>
      <path d="M568 560 Q710 620 780 790 Q805 850 760 882 Q710 812 640 700 Z"/>
      <path d="M382 1180 Q300 1320 252 1452 L362 1452 Q402 1360 432 1230 Z"/>
      <path d="M518 1180 Q600 1320 648 1452 L538 1452 Q498 1360 468 1230 Z"/>
      <path d="M300 700 Q230 760 190 860 Q180 900 214 912 Q250 840 300 786 Z"/>
      <path d="M600 700 Q670 760 710 860 Q720 900 686 912 Q650 840 600 786 Z"/>
    </g>
    <g fill="${INK2}">
      <path d="M306 806 Q450 762 594 806 L584 986 Q450 944 316 986 Z" opacity="0.9"/>
    </g>
    <g fill="${ACCENT}">
      <circle cx="450" cy="205" r="38"/>
      <rect x="330" y="1004" width="240" height="14" rx="7"/>
      <rect x="360" y="1052" width="180" height="10" rx="5"/>
      <path d="M450 246 L482 302 L450 334 L418 302 Z"/>
      <circle cx="140" cy="866" r="22"/>
      <circle cx="762" cy="882" r="18"/>
    </g>
    <g fill="${ACCENT2}">
      <rect x="404" y="1140" width="92" height="10" rx="5"/>
      <rect x="424" y="1180" width="52" height="8" rx="4"/>
    </g>`
  );
}

function fullFigure() {
  return svgHead(
    1000,
    1500,
    `
    <g fill="${INK}">
      <circle cx="500" cy="190" r="108"/>
      <path d="M392 300 Q500 240 608 300 L650 900 Q628 1220 596 1460 L404 1460 Q372 1220 350 900 Z"/>
      <path d="M398 520 Q250 560 130 700 Q70 770 118 812 Q200 740 300 668 Z"/>
      <path d="M602 520 Q750 560 870 700 Q930 770 882 812 Q800 740 700 668 Z"/>
      <path d="M410 1120 Q320 1260 270 1420 L300 1460 Q380 1330 440 1210 Z"/>
      <path d="M590 1120 Q680 1260 730 1420 L700 1460 Q620 1330 560 1210 Z"/>
    </g>
    <g fill="${INK2}">
      <path d="M356 800 Q500 748 644 800 L632 1030 Q500 980 368 1030 Z" opacity="0.92"/>
      <path d="M120 760 Q160 700 240 660 L250 700 Q180 742 140 800 Z"/>
    </g>
    <g fill="${ACCENT}">
      <circle cx="500" cy="190" r="40"/>
      <rect x="360" y="1060" width="280" height="16" rx="8"/>
      <rect x="400" y="1110" width="200" height="11" rx="5"/>
      <path d="M500 236 L534 300 L500 336 L466 300 Z"/>
      <circle cx="118" cy="800" r="26"/>
      <circle cx="882" cy="800" r="26"/>
    </g>
    <g fill="${ACCENT2}">
      <rect x="440" y="1220" width="120" height="12" rx="6"/>
      <rect x="460" y="1262" width="80" height="9" rx="4"/>
    </g>`
  );
}

function tallTotem() {
  return svgHead(
    360,
    1500,
    `
    <g fill="${INK}">
      <path d="M180 40 L312 300 L180 560 L48 300 Z"/>
      <rect x="112" y="520" width="136" height="700" rx="46"/>
      <path d="M48 1290 L180 1130 L312 1290 L180 1460 Z"/>
      <circle cx="180" cy="700" r="34"/>
      <circle cx="180" cy="860" r="26"/>
      <circle cx="180" cy="1000" r="20"/>
    </g>
    <g fill="${INK2}">
      <rect x="140" y="540" width="80" height="640" rx="34" opacity="0.9"/>
    </g>
    <g fill="${ACCENT}">
      <path d="M180 120 L236 240 L180 360 L124 240 Z"/>
      <rect x="96" y="1274" width="168" height="14" rx="7"/>
      <rect x="128" y="1312" width="104" height="9" rx="4"/>
      <circle cx="180" cy="760" r="12"/>
      <circle cx="180" cy="930" r="9"/>
    </g>`
  );
}

function wideSerpent() {
  return svgHead(
    1400,
    520,
    `
    <g fill="none" stroke="${INK}" stroke-width="118" stroke-linecap="round">
      <path d="M96 330 C220 120 340 470 500 300 S800 110 980 320 S1240 470 1330 270"/>
    </g>
    <g fill="${INK}">
      <circle cx="96" cy="330" r="86"/>
      <circle cx="1330" cy="270" r="74"/>
    </g>
    <g fill="${INK2}">
      <path d="M320 180 Q420 60 520 170 Q420 230 320 180 Z" opacity="0.9"/>
      <path d="M860 220 Q960 100 1060 210 Q960 270 860 220 Z" opacity="0.9"/>
    </g>
    <g fill="${ACCENT}">
      <circle cx="96" cy="330" r="30"/>
      <circle cx="1330" cy="270" r="24"/>
      <rect x="440" y="300" width="120" height="13" rx="6" transform="rotate(-12 500 306)"/>
      <rect x="940" y="330" width="110" height="12" rx="6" transform="rotate(10 995 336)"/>
      <circle cx="520" cy="288" r="16"/>
      <circle cx="980" cy="320" r="14"/>
    </g>`
  );
}

const ARTS = [
  { file: 'mage.png', svg: mage() },
  { file: 'comp-full.png', svg: fullFigure() },
  { file: 'comp-tall.png', svg: tallTotem() },
  { file: 'comp-wide.png', svg: wideSerpent() },
];

export async function makeArt({ force = false } = {}) {
  await fs.mkdir(ART, { recursive: true });
  const made = [];
  for (const a of ARTS) {
    const out = path.join(ART, a.file);
    if (!force) {
      try {
        await fs.access(out);
        continue;
      } catch {
        /* missing -> render */
      }
    }
    await sharp(Buffer.from(a.svg)).png().toFile(out);
    made.push(out);
  }
  return made;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  makeArt({ force: process.argv.includes('--force') }).then((m) => {
    console.log('[make-art] wrote', m.length, 'files');
  });
}
