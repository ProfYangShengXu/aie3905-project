// 文字场：字符图集 + 实例化。
// 每个字在「散落位置」与「剪影轮廓附近的目标位置」之间做插值，不做物理模拟。
attribute vec2 aTarget;
attribute vec2 aScatter;
attribute float aGlyph;
attribute float aSeed;
attribute float aSize;

uniform float uTime;
uniform float uAttract;
uniform float uDensity;
uniform float uFigureScale;
uniform float uFigureOpacity;
uniform vec2 uFigureCenter;
uniform float uAspect;
uniform float uAtlasCols;
uniform float uAtlasRows;

varying vec2 vAtlasUv;
varying float vAlpha;

void main() {
  // 错峰抵达：种子决定延迟，整体仍是一条插值曲线
  float delay = fract(aSeed * 7.31) * 0.45;
  float p = clamp((uAttract - delay) / max(0.0001, 1.0 - delay), 0.0, 1.0);
  p = p * p * (3.0 - 2.0 * p);

  vec2 figurePos = uFigureCenter + aTarget * uFigureScale;
  vec2 scatterPos = vec2(aScatter.x * uAspect, aScatter.y);

  // 漂浮：散落时幅度大，成型后几乎静止
  float floatAmp = mix(0.016, 0.005, p);
  float ph = aSeed * 6.2831853;
  vec2 drift = vec2(
    sin(uTime * (0.14 + aSeed * 0.22) + ph),
    cos(uTime * (0.11 + aSeed * 0.19) + ph * 1.7)
  ) * floatAmp;

  vec2 world = mix(scatterPos, figurePos, p) + drift;

  // 密度：停顿与音量改变可见字的疏密
  float dens = 1.0 - smoothstep(uDensity - 0.06, uDensity + 0.06, aSeed);
  float appear = mix(0.12, 1.0, p);
  vAlpha = uFigureOpacity * appear * dens * (0.55 + 0.45 * fract(aSeed * 3.7));

  vec2 quad = position.xy * aSize;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(world + quad, 0.0, 1.0);

  // 图集单元。uv 内缩一点，避免相邻字互相渗色
  float c = mod(aGlyph, uAtlasCols);
  float rr = floor(aGlyph / uAtlasCols);
  vec2 cell = vec2(1.0 / uAtlasCols, 1.0 / uAtlasRows);
  vec2 inset = vec2(0.012, 0.012);
  vec2 uvv = inset + uv * (1.0 - 2.0 * inset);
  vAtlasUv = vec2((c + uvv.x) * cell.x, 1.0 - (rr + 1.0 - uvv.y) * cell.y);
}
