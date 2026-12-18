/* 简介的五套版式预设。
   约束：文字只占中间带（x 30–70vw）之外的地方 —— 人物在中间动，字不许压上去。
   实现：只改 CSS 变量（transform 用），不写 top/left，交给合成层跑。 */

const PRESETS = {
  // 居中：标题顶、正文底，人物在中间整块露出来
  P1: {
    idx:   { x: 50, y: 6,  tx: '-50%' },
    title: { x: 50, y: 10, tx: '-50%' },
    sub:   { x: 50, y: 30, tx: '-50%' },
    copy:  { x: 50, y: 74, tx: '-50%', w: '34vw' },
    sig:   { x: 94, y: 88, tx: '-100%' },
  },
  // 左右：整条左栏，人物让到右
  P2: {
    idx:   { x: 6, y: 8 },
    title: { x: 6, y: 14 },
    sub:   { x: 6, y: 33 },
    copy:  { x: 6, y: 41, w: '24vw' },
    sig:   { x: 6, y: 78, w: '24vw' },
  },
  // 上下：标题压顶，正文右下，人物站中
  P3: {
    idx:   { x: 50, y: 6,  tx: '-50%' },
    title: { x: 50, y: 9,  tx: '-50%' },
    sub:   { x: 50, y: 32, tx: '-50%' },
    copy:  { x: 8,  y: 76, w: '28vw' },
    sig:   { x: 72, y: 76, w: '24vw' },
  },
  // 四角：四件东西占四个角，中间完全空出来
  P4: {
    idx:   { x: 5,  y: 7 },
    title: { x: 5,  y: 11 },
    sub:   { x: 80, y: 7,  w: '18vw' },
    copy:  { x: 5,  y: 70, w: '24vw' },
    sig:   { x: 74, y: 74, w: '20vw' },
  },
  // 散点：贴边走，位置错开，人物仍是画面主体
  P5: {
    idx:   { x: 8,  y: 10 },
    title: { x: 10, y: 64, w: '26vw' },
    sub:   { x: 62, y: 9,  w: '20vw' },
    copy:  { x: 69, y: 68, w: '24vw' },
    sig:   { x: 6,  y: 86, w: '26vw' },
  },
};

const ORDER = ['P1', 'P2', 'P3', 'P4', 'P5'];
const HOLD_MS = 12000;

function init() {
  const hero = document.getElementById('hero');
  if (!hero) return;

  const slots = [...hero.querySelectorAll('.intro-item')];
  const dots = [...hero.querySelectorAll('.preset-dots button')];
  const wrap = hero.querySelector('.intro-slots');
  let timer = null;
  let paused = false;

  function apply(name) {
    const preset = PRESETS[name] || PRESETS.P1;
    for (const el of slots) {
      const pos = preset[el.dataset.slot];
      if (!pos) continue;
      el.style.setProperty('--x', pos.x + 'vw');
      el.style.setProperty('--y', pos.y + 'vh');
      el.style.setProperty('--tx', pos.tx || '0');
      el.style.setProperty('--w', pos.w || 'auto');
    }
    hero.dataset.preset = name;
    for (const b of dots) b.setAttribute('aria-current', String(b.dataset.go === name));
  }

  function next() {
    const i = ORDER.indexOf(hero.dataset.preset || 'P1');
    apply(ORDER[(i + 1) % ORDER.length]);
  }

  function schedule() {
    clearInterval(timer);
    if (paused) return;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    timer = setInterval(next, HOLD_MS);
  }

  // 切换时短暂开合成层，其余时间不留 will-change
  function pulse() {
    if (!wrap) return;
    wrap.classList.add('is-moving');
    clearTimeout(pulse._t);
    pulse._t = setTimeout(() => wrap.classList.remove('is-moving'), 560);
  }

  for (const b of dots) {
    b.addEventListener('click', () => {
      apply(b.dataset.go);
      pulse();
      schedule();
    });
  }

  addEventListener('keydown', (e) => {
    const n = Number(e.key);
    if (n >= 1 && n <= 5) {
      apply(ORDER[n - 1]);
      pulse();
      schedule();
    }
  });

  // 讲的时候别自己跳页：鼠标进区域 / 窗口失焦就停
  hero.addEventListener('mouseenter', () => { paused = true; schedule(); });
  hero.addEventListener('mouseleave', () => { paused = false; schedule(); });
  document.addEventListener('visibilitychange', () => {
    paused = document.hidden;
    schedule();
  });

  apply('P1');
  pulse();
  schedule();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init, { once: true });
} else {
  init();
}
