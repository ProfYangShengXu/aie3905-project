// 启动：视觉层、滚动叙事、演示区。
// 视觉层失败时页面仍可读，演示区也照常工作。

import { Stage } from './visuals.js';
import { Demo } from './demo.js';

const root = document.documentElement;
const motionQuery =
  typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)')
    : null;

let reducedMotion = !!(motionQuery && motionQuery.matches);
let stage = null;

function applyReducedMotion(value) {
  reducedMotion = !!value;
  root.classList.toggle('reduced-motion', reducedMotion);
  if (stage) stage.setReducedMotion(reducedMotion);
}

function setupReveal() {
  const sections = Array.from(document.querySelectorAll('.section'));
  const hero = document.getElementById('hero');
  if (hero) hero.classList.add('is-in');

  // 不用 IntersectionObserver：快速跳转时回调可能被合并，
  // 直接按视口位置判断，保证内容不会停在 opacity: 0。
  let pending = false;

  const check = () => {
    pending = false;
    const viewportHeight = window.innerHeight || 800;
    for (const section of sections) {
      if (section.classList.contains('is-in')) continue;
      const rect = section.getBoundingClientRect();
      if (rect.top < viewportHeight * 0.94 && rect.bottom > viewportHeight * 0.04) {
        section.classList.add('is-in');
      }
    }
  };

  const request = () => {
    if (pending) return;
    pending = true;
    requestAnimationFrame(check);
  };

  window.addEventListener('scroll', request, { passive: true });
  window.addEventListener('resize', request, { passive: true });

  check();

  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(request).catch(() => {});
  }
}

function setupScroll() {
  let ticking = false;

  const update = () => {
    ticking = false;
    if (!stage) return;
    const y = window.scrollY || window.pageYOffset || 0;
    const t = Math.min(1, Math.max(0, y / Math.max(1, window.innerHeight * 0.82)));
    stage.setAttraction(t * t * (3 - 2 * t));
  };

  const request = () => {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(update);
  };

  window.addEventListener('scroll', request, { passive: true });
  window.addEventListener('resize', request, { passive: true });
  update();
}

async function boot() {
  applyReducedMotion(reducedMotion);
  setupReveal();
  root.classList.add('motion-ready');

  const canvas = document.getElementById('stage');

  try {
    const probe = document.createElement('canvas');
    const gl = probe.getContext('webgl2') || probe.getContext('webgl');
    if (!gl) throw new Error('WebGL 不可用');

    stage = new Stage(canvas, { reducedMotion });
    await stage.init();
    stage.setAttraction(0);
  } catch (err) {
    stage = null;
    root.classList.add('no-webgl');
    console.warn('视觉层未启动：' + (err && err.message ? err.message : String(err)));
  }

  setupScroll();

  const demo = new Demo({
    onFeatures: (features) => {
      if (stage) stage.setFeatures(features);
    },
    onRecording: (active) => {
      if (stage) stage.setRecording(active);
    }
  });
  demo.init();

  if (motionQuery) {
    const onChange = (event) => applyReducedMotion(event.matches);
    if (typeof motionQuery.addEventListener === 'function') {
      motionQuery.addEventListener('change', onChange);
    } else if (typeof motionQuery.addListener === 'function') {
      motionQuery.addListener(onChange);
    }
  }

  window.addEventListener(
    'pagehide',
    (event) => {
      if (event.persisted) return;
      if (stage) stage.dispose();
      demo.dispose();
    },
    { once: true }
  );
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot, { once: true });
} else {
  boot();
}
