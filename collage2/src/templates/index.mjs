/** templates/index.mjs — choose the paradigm template. */
import decor from './decor.mjs';
import negative from './negative.mjs';

export function templateFor(poster) {
  return poster.paradigm === 'negative' ? negative : decor;
}

export function renderPoster(poster, ctx) {
  return templateFor(poster).posterHTML(poster, ctx);
}

export { decor, negative };
export default { renderPoster, templateFor, decor, negative };
