/**
 * templates/decor.mjs — paradigm A: the artwork is a decorative component.
 *
 * The HTML is fully static: all copy is in the DOM, so with JavaScript
 * disabled every word is still on screen. src/poster.js only *repositions*
 * those nodes after the solver returns.
 */

export function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function copyHTML(poster) {
  const c = poster.copy || {};
  const meta = Array.isArray(c.meta) ? c.meta.filter(Boolean).join('   ') : c.meta || '';
  return [
    c.kicker ? `<p class="kicker" data-role="kicker" data-group="head">${esc(c.kicker)}</p>` : '',
    c.title ? `<h1 class="title" data-role="title" data-group="head">${esc(c.title)}</h1>` : '',
    c.lead ? `<p class="lead" data-role="lead" data-group="head">${esc(c.lead)}</p>` : '',
    c.leadEn ? `<p class="lead-en" data-role="leadEn" data-group="head">${esc(c.leadEn)}</p>` : '',
    c.body ? `<p class="body" data-role="body" data-group="body">${esc(c.body)}</p>` : '',
    meta ? `<p class="meta" data-role="meta" data-group="meta">${esc(meta)}</p>` : '',
  ]
    .filter(Boolean)
    .join('\n      ');
}

export function posterHTML(poster, ctx) {
  const b = ctx.box;
  return `<div class="poster" data-paradigm="decor" data-poster="${esc(poster.id)}" data-solved="false">
    <div class="bg"></div>
    <img class="art" src="${esc(ctx.artUrl)}" alt="" draggable="false"
         style="left:${num(b.x)}px;top:${num(b.y)}px;width:${num(b.w)}px;height:${num(b.h)}px">
    <div class="copy">
      ${copyHTML(poster)}
    </div>
    <div class="frags" data-frags></div>
    <div class="grain"></div>
  </div>`;
}

function num(v) {
  return Math.round(v * 100) / 100;
}

export default { posterHTML, copyHTML, esc };
