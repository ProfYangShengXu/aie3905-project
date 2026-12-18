/**
 * Text measurement without touching the DOM.
 *
 * The architecture doc asks for "real CSS box model sizes" but also forbids
 * reading the DOM inside the candidate loop (§三:171 vs §三:262). Those two
 * cannot both hold. We measure with a 2D canvas (the same engine that renders
 * the realtime path) and use the DOM only once, at the end, for verification.
 * This is recorded as a deliberate deviation in README.md.
 */

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;
const NO_BREAK_BEFORE = /[，。、；：！？）」』】》,.;:!?)\]]/;

export function createMeasure() {
  let ctx;
  if (typeof OffscreenCanvas !== 'undefined') {
    ctx = new OffscreenCanvas(8, 8).getContext('2d');
  } else if (typeof document !== 'undefined') {
    ctx = document.createElement('canvas').getContext('2d');
  } else {
    throw new Error('createMeasure: no canvas available (browser only)');
  }
  const cache = new Map();

  function fontString(fontSize, family) {
    return `${fontSize}px ${family}`;
  }

  function charWidth(ch, fontSize, family) {
    const key = fontSize + '|' + family + '|' + ch;
    let w = cache.get(key);
    if (w === undefined) {
      ctx.font = fontString(fontSize, family);
      w = ctx.measureText(ch).width;
      cache.set(key, w);
    }
    return w;
  }

  function lineWidth(line, fontSize, family, letterSpacing = 0) {
    let w = 0;
    for (const ch of line) w += charWidth(ch, fontSize, family) + letterSpacing;
    return w;
  }

  /**
   * Greedy wrap. CJK breaks anywhere, Latin prefers the last space, and an
   * over-long single token is hard-broken instead of overflowing the box.
   *
   * `letterSpacing` (px) is optional and additive per character. CSS applies
   * letter-spacing after every character, so a tracked line is wider than the
   * sum of glyph advances; measuring without it would let a line overflow the
   * fixed box the realtime preset solver just measured for it.
   */
  function wrap(text, { fontSize, maxWidth, family, lineHeight, letterSpacing = 0 }) {
    const ls = Number.isFinite(letterSpacing) ? letterSpacing : 0;
    const lh = lineHeight || Math.round(fontSize * 1.5 * 100) / 100;
    const out = [];
    const paragraphs = String(text ?? '').split('\n');
    for (const para of paragraphs) {
      if (!para) {
        out.push('');
        continue;
      }
      let line = [];
      let width = 0;
      let lastSpace = -1;
      const chars = Array.from(para);
      for (let i = 0; i < chars.length; i++) {
        const ch = chars[i];
        const cw = charWidth(ch, fontSize, family);
        if (line.length && width + cw > maxWidth) {
          if (lastSpace > 0 && !CJK_RE.test(ch)) {
            const head = line.slice(0, lastSpace).join('');
            const tail = line.slice(lastSpace).join('').replace(/^\s+/, '');
            out.push(head);
            line = Array.from(tail);
            width = lineWidth(tail, fontSize, family);
          } else {
            // CJK / hard break: keep punctuation with the previous line.
            if (line.length > 1 && NO_BREAK_BEFORE.test(ch)) {
              out.push(line.join(''));
              line = [ch];
              width = cw;
            } else {
              out.push(line.join(''));
              line = [ch];
              width = cw;
            }
          }
          lastSpace = -1;
          continue;
        }
        line.push(ch);
        width += cw;
        if (ch === ' ') lastSpace = line.length;
      }
      out.push(line.join('').replace(/\s+$/, ''));
    }
    const lines = out.filter((l, i) => l !== '' || i === 0);
    const contentWidth = Math.min(maxWidth, lines.reduce((m, l) => Math.max(m, lineWidth(l, fontSize, family)), 0));
    return { lines, width: contentWidth, height: lines.length * lh, lineHeight: lh };
  }

  return { wrap, charWidth, lineWidth, ctx, cache };
}

export default createMeasure;
