// 字符图集与文字场实例数据。
// 图集只在启动时画一次（CanvasTexture），之后每帧只更新 uniform，不重传纹理。
// 字的落点是「人形剪影」：头部 + 颈 + 肩 + 胸，按轮廓与内部两条分布采样。

const FONT_STACK =
  '"Noto Serif SC","Source Han Serif SC","Songti SC","STSong","SimSun",serif';

// 取自文案本身用到的字，只作为视觉素材，不构成页面文案。
const CHARS =
  '你站到镜头前屏幕上的没有脸只字那些不是我写模型看着一个词说出来被见存储方式多态把图像文放进同语义空间于这组事实做可以形就人剪影由言构成作品视觉也它技术原理三块眼中摄体轮廓汉从落下堆里质量会摩擦叠卡住填满件和重提问解答麦风音识别准许给建议总结安慰能句八段示范任何释性输都判违规遍声状除了变还条曲线节密度停顿驱画面环疏在内为什参照系统如天书徐冰四明宋手刻版印册大每认连起读采集物特征数据具戴失效拿回自己次助拆开矿厂心直话得接往步口而且';

const MAX_GLYPHS = 160;
const COLS = 16;
const CELL = 96;
const COUNT = 600;
const OUTLINE_RATIO = 0.45;

// 人形半宽随高度变化的控制点（y 从头顶向下递减，w 为单侧宽度）
const KEYS = [
  [0.372, 0.0],
  [0.356, 0.044],
  [0.334, 0.082],
  [0.306, 0.106],
  [0.272, 0.118],
  [0.234, 0.119],
  [0.196, 0.111],
  [0.16, 0.096],
  [0.128, 0.074],
  [0.102, 0.055],
  [0.072, 0.047],
  [0.036, 0.049],
  [0.0, 0.059],
  [-0.04, 0.09],
  [-0.078, 0.148],
  [-0.118, 0.212],
  [-0.162, 0.264],
  [-0.214, 0.298],
  [-0.276, 0.322],
  [-0.352, 0.34],
  [-0.432, 0.352],
  [-0.5, 0.36]
];

function tangentAt(i) {
  const a = KEYS[Math.max(0, i - 1)];
  const b = KEYS[Math.min(KEYS.length - 1, i + 1)];
  return (b[1] - a[1]) / (b[0] - a[0]);
}

function widthAt(y) {
  const first = KEYS[0];
  const last = KEYS[KEYS.length - 1];
  if (y >= first[0]) return 0;
  if (y <= last[0]) return last[1];

  let i = 0;
  while (i < KEYS.length - 2 && y < KEYS[i + 1][0]) i += 1;

  const y0 = KEYS[i][0];
  const w0 = KEYS[i][1];
  const y1 = KEYS[i + 1][0];
  const w1 = KEYS[i + 1][1];
  const h = y1 - y0;
  const t = (y - y0) / h;
  const t2 = t * t;
  const t3 = t2 * t;
  const m0 = tangentAt(i) * h;
  const m1 = tangentAt(i + 1) * h;

  return (
    (2 * t3 - 3 * t2 + 1) * w0 +
    (t3 - 2 * t2 + t) * m0 +
    (-2 * t3 + 3 * t2) * w1 +
    (t3 - t2) * m1
  );
}

function buildOutline() {
  const pts = [];
  const steps = 260;
  const top = KEYS[0][0];
  const bottom = KEYS[KEYS.length - 1][0];

  for (let s = 0; s <= steps; s += 1) {
    const y = top + ((bottom - top) * s) / steps;
    pts.push([widthAt(y), y]);
  }

  const halfWidth = KEYS[KEYS.length - 1][1];
  for (let s = 1; s < 8; s += 1) {
    pts.push([halfWidth - (2 * halfWidth * s) / 8, bottom]);
  }

  for (let s = steps; s >= 0; s -= 1) {
    const y = top + ((bottom - top) * s) / steps;
    pts.push([-widthAt(y), y]);
  }

  return pts;
}

function buildArcTable(pts) {
  const table = new Float32Array(pts.length);
  let total = 0;
  for (let i = 1; i < pts.length; i += 1) {
    const dx = pts[i][0] - pts[i - 1][0];
    const dy = pts[i][1] - pts[i - 1][1];
    total += Math.hypot(dx, dy);
    table[i] = total;
  }
  return { table, total };
}

function pointAtLength(pts, table, length) {
  let lo = 0;
  let hi = table.length - 1;
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if (table[mid] <= length) lo = mid;
    else hi = mid;
  }
  const span = table[hi] - table[lo] || 1;
  const t = Math.min(1, Math.max(0, (length - table[lo]) / span));
  return [
    pts[lo][0] + (pts[hi][0] - pts[lo][0]) * t,
    pts[lo][1] + (pts[hi][1] - pts[lo][1]) * t
  ];
}

function createAtlas(chars) {
  const rows = Math.ceil(chars.length / COLS);
  const width = COLS * CELL;
  const height = rows * CELL;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;

  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2d context unavailable');

  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  const fontSize = Math.round(CELL * 0.66);
  ctx.font = '600 ' + fontSize + 'px ' + FONT_STACK;

  for (let i = 0; i < chars.length; i += 1) {
    const cx = (i % COLS + 0.5) * CELL;
    const cy = (Math.floor(i / COLS) + 0.5) * CELL;
    ctx.fillText(chars[i], cx, cy + fontSize * 0.045);
  }

  return { canvas, rows, width, height };
}

export function createGlyphField(THREE) {
  const unique = Array.from(new Set(Array.from(CHARS)));
  const chars = unique.slice(0, MAX_GLYPHS);
  const atlas = createAtlas(chars);

  const texture = new THREE.CanvasTexture(atlas.canvas);
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.anisotropy = 1;

  const outline = buildOutline();
  const { table, total } = buildArcTable(outline);

  const aTarget = new Float32Array(COUNT * 2);
  const aScatter = new Float32Array(COUNT * 2);
  const aGlyph = new Float32Array(COUNT);
  const aSeed = new Float32Array(COUNT);
  const aSize = new Float32Array(COUNT);

  const outlineCount = Math.round(COUNT * OUTLINE_RATIO);

  for (let i = 0; i < COUNT; i += 1) {
    let x;
    let y;

    if (i < outlineCount) {
      // 沿轮廓均匀取点，加一点抖动，让边缘不至于像机器描的线
      const l = (total * (i + Math.random() * 0.7)) / outlineCount;
      const pt = pointAtLength(outline, table, Math.min(total, l));
      x = pt[0] + (Math.random() - 0.5) * 0.012;
      y = pt[1] + (Math.random() - 0.5) * 0.012;
    } else {
      // 内部填充，向边缘聚集：字被轮廓吸引，而不是均匀铺满
      y = -0.495 + Math.random() * 0.85;
      const w = widthAt(y) * 0.92;
      const side = Math.random() < 0.5 ? -1 : 1;
      const near = 0.32 + 0.66 * Math.sqrt(Math.random());
      x = side * near * w;
    }

    aTarget[i * 2] = x;
    aTarget[i * 2 + 1] = y;

    aScatter[i * 2] = (Math.random() * 2 - 1) * 1.04;
    aScatter[i * 2 + 1] = (Math.random() * 2 - 1) * 1.04;

    aGlyph[i] = Math.floor(Math.random() * chars.length);
    aSeed[i] = Math.random();
    aSize[i] = 0.028 + Math.random() * 0.019;
  }

  const base = new THREE.PlaneGeometry(1, 1);
  const geometry = new THREE.InstancedBufferGeometry();
  geometry.index = base.index;
  geometry.setAttribute('position', base.getAttribute('position'));
  geometry.setAttribute('uv', base.getAttribute('uv'));
  geometry.setAttribute('aTarget', new THREE.InstancedBufferAttribute(aTarget, 2));
  geometry.setAttribute('aScatter', new THREE.InstancedBufferAttribute(aScatter, 2));
  geometry.setAttribute('aGlyph', new THREE.InstancedBufferAttribute(aGlyph, 1));
  geometry.setAttribute('aSeed', new THREE.InstancedBufferAttribute(aSeed, 1));
  geometry.setAttribute('aSize', new THREE.InstancedBufferAttribute(aSize, 1));
  geometry.instanceCount = COUNT;

  return {
    geometry,
    texture,
    cols: COLS,
    rows: atlas.rows,
    count: COUNT,
    chars
  };
}
