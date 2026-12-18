/**
 * fragments.mjs — decorative fragments as a *grid definition*, not free
 * coordinates. The solver decides the final slot; the author only picks a
 * count / palette role. `poster.fragments` may be "auto" or an explicit array
 * of {cols, rows, w, h, tone} definitions (still grid units, never pixels).
 */

const ROLES = ['accent', 'ink', 'rule'];

/**
 * Default fragment recipe for a canvas. Sizes are in grid columns/rows so the
 * same definition works at every canvas size.
 */
export function autoFragments(canvas, seedLabel = 'auto') {
  const W = canvas.w;
  const H = canvas.h;
  const aspect = W / H;
  // A small, deliberately uneven set: one wide band, two blocks, two small
  // chips. Uneven counts are what makes the page read as composed, not tiled.
  return [
    { id: 'frag-a', cols: 4, rows: 2, tone: 'accent', shape: 'band' },
    { id: 'frag-b', cols: 2, rows: 5, tone: 'ink', shape: 'bar' },
    { id: 'frag-c', cols: 3, rows: 3, tone: 'rule', shape: 'block' },
    { id: 'frag-d', cols: 2, rows: 1, tone: 'ink', shape: 'chip' },
    { id: 'frag-e', cols: 3, rows: 1, tone: 'accent', shape: 'chip' },
  ].map((f) => ({ ...f, aspect: f.cols / f.rows, aspectOfCanvas: aspect }));
}

/** Turn fragment definitions into solver components (no text). */
export function fragmentComponents(defs, canvas, palette) {
  const count = Array.isArray(defs) ? defs.length : 5;
  const list = Array.isArray(defs) ? defs : autoFragments(canvas);
  const margin = 0.06;
  const colW = (canvas.w * (1 - 2 * margin)) / 12;
  const rowH = (canvas.h * (1 - 2 * margin)) / 24;
  return list.slice(0, count).map((d, i) => ({
    id: d.id || `frag-${i}`,
    role: 'frag',
    kind: 'frag',
    group: 'deco',
    text: '',
    fontSize: 20,
    lineHeight: 20,
    lines: [],
    cols: d.cols ?? 3,
    rows: d.rows ?? 2,
    w: Math.max(colW, (d.cols ?? 3) * colW),
    h: Math.max(rowH, (d.rows ?? 2) * rowH),
    fixedSize: true,
    tone: d.tone || ROLES[i % ROLES.length],
    color: d.tone === 'ink' ? palette.ink : d.tone === 'accent' ? palette.accent : palette.rule,
  }));
}

export default { autoFragments, fragmentComponents };
