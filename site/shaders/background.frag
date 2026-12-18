// 背景：fbm 噪声 + 缓慢流动 + 纸质颗粒。
// 颜色按 sRGB 数值直接输出，与 CSS 变量同一套取值，不做线性空间来回换算。
varying vec2 vUv;

uniform vec2 uResolution;
uniform float uTime;
uniform int uOctaves;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

float fbm(vec2 p) {
  float v = 0.0;
  float amp = 0.5;
  for (int i = 0; i < 4; i++) {
    if (i >= uOctaves) break;
    v += amp * noise(p);
    p = p * 2.03 + vec2(17.1, 9.2);
    amp *= 0.5;
  }
  return v;
}

void main() {
  float aspect = uResolution.x / max(uResolution.y, 1.0);
  vec2 p = vec2((vUv.x - 0.5) * aspect, vUv.y - 0.5);

  // 流动速度压到几乎察觉不到，只留下呼吸感
  float t = uTime * 0.011;
  vec2 q = p * 0.85 + vec2(t * 0.6, -t * 0.34);
  float warp = fbm(q * 0.9 + vec2(3.7, -1.9));
  float f = fbm(q * 1.55 + warp * 0.95 + vec2(-t * 0.22, t * 0.18));

  // 近黑底，略偏冷
  vec3 col = vec3(0.034, 0.037, 0.043);
  col += vec3(0.018, 0.020, 0.024) * f;
  col += vec3(0.009, 0.008, 0.007) * smoothstep(0.25, 1.0, warp) * 0.6;

  // 左上角一层极淡的纸面反光
  float glow = 1.0 - smoothstep(0.0, 1.15, length((vUv - vec2(0.22, 0.88)) * vec2(aspect, 1.0)));
  col += vec3(0.013, 0.012, 0.011) * glow * 0.5;

  // 纸质颗粒：屏幕空间静态细噪，不随时间闪烁
  float grain = hash21(gl_FragCoord.xy);
  col += (grain - 0.5) * 0.019;

  // 暗部抖动，压掉渐变的色带。
  // 用 Interleaved Gradient Noise：按整数像素取哈希，不随 DPR 摩尔纹、不闪烁
  float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  col += (ign - 0.5) / 255.0;

  // 四角压暗
  vec2 uv = vUv - 0.5;
  float vig = 1.0 - dot(uv * vec2(1.0, 1.15), uv * vec2(1.0, 1.15)) * 1.35;
  col *= clamp(vig, 0.0, 1.0);

  gl_FragColor = vec4(max(col, vec3(0.0)), 1.0);
}
