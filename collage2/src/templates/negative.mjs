/**
 * templates/negative.mjs — paradigm B: the artwork is the layout boundary.
 *
 * `shape-outside` consumes the same alpha mask that Boundary uses. The float
 * and the mask image share the exact pixel size of the artwork box, because
 * shape-outside does not scale an image to the float box.
 */

import { esc, copyHTML } from './decor.mjs';

export function posterHTML(poster, ctx) {
  const b = ctx.box;
  const side = poster.artSide === 'right' ? 'right' : 'left';
  const W = poster.canvas.w;
  const gap = 24;
  const ml = side === 'left' ? b.x : gap;
  const mr = side === 'right' ? Math.max(0, W - (b.x + b.w)) : gap;
  return `<div class="poster" data-paradigm="negative" data-poster="${esc(poster.id)}"
       data-art-side="${side}" data-solved="false">
    <div class="bg"></div>
    <div class="flow-wrap">
      <div class="art-frame"
           style="width:${num(b.w)}px;height:${num(b.h)}px;--art-y:${num(b.y)}px;--art-ml:${num(ml)}px;--art-mr:${num(mr)}px;--mask-url:url(&quot;${esc(ctx.maskUrl)}&quot;)">
        <img class="art" src="${esc(ctx.artUrl)}" alt="" draggable="false">
      </div>
      <div class="flow">
        ${copyHTML(poster)}
      </div>
    </div>
    <div class="frags" data-frags></div>
    <div class="grain"></div>
  </div>`;
}

function num(v) {
  return Math.round(v * 100) / 100;
}

export default { posterHTML };
