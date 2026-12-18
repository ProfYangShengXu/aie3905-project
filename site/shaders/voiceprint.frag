// 声纹：一圈极细的短线段，按 32 段能量伸缩；不是柱状频谱。
// uRms 控制整体半径与内环呼吸，uRate 控制转动速度，uPause 控制缺口。
varying vec2 vUv;

uniform float uTime;
uniform float uRms;
uniform float uRate;
uniform float uPause;
uniform float uOpacity;
uniform float uEnergy[32];

float hash11(float n) {
  return fract(sin(n * 127.1) * 43758.5453);
}

void main() {
  vec2 p = (vUv - 0.5) * 2.0;
  float r = length(p);
  if (r > 1.0) discard;

  float ang = atan(p.y, p.x) / 6.28318530718 + 0.5;
  ang = fract(ang + uTime * (0.004 + uRate * 0.0045));

  float a32 = ang * 32.0;
  float band = floor(a32);
  float seg = fract(a32);
  int bi = int(band);

  // 固定上界循环 + 常数索引，兼容 GLSL ES 1.00
  float e = 0.0;
  for (int i = 0; i < 32; i++) {
    if (i == bi) e = uEnergy[i];
  }
  e = max(e, 0.05);

  // 每段两端留缺口，停顿越大缺口越宽
  float gap = mix(0.06, 0.2, clamp(uPause, 0.0, 1.0)) + hash11(band) * 0.07;
  float segMask = smoothstep(gap, gap + 0.055, seg) * smoothstep(gap, gap + 0.055, 1.0 - seg);

  // 停顿让一部分短段熄灭
  float keep = mix(1.0, step(0.52, hash11(band * 3.17 + 1.0)), clamp(uPause, 0.0, 1.0) * 0.92);
  segMask *= keep;

  float radius = 0.615 + uRms * 0.075 + e * 0.085 + sin(uTime * 0.55) * 0.003;
  float thick = 0.0032 + e * 0.0042;
  float aa = 0.0024 + 0.0018 * r;
  float line = 1.0 - smoothstep(thick - aa, thick + aa, abs(r - radius));

  // 内侧一圈更细的连续环，随音量呼吸
  float innerR = 0.455 + uRms * 0.06 + sin(uTime * 0.42 + 1.1) * 0.004;
  float inner = 1.0 - smoothstep(0.0016 - aa, 0.0016 + aa, abs(r - innerR));
  inner *= 0.22 * (0.5 + uRms * 0.5);

  // 高能量段偏陶土红，其余为纸白
  vec3 paper = vec3(0.918, 0.906, 0.878);
  vec3 accent = vec3(0.785, 0.337, 0.184);
  vec3 col = mix(paper, accent, smoothstep(0.66, 1.0, e) * 0.85);

  float alpha = (line * segMask + inner) * clamp(uOpacity, 0.0, 1.0) * 0.9;
  if (alpha < 0.002) discard;
  gl_FragColor = vec4(col, alpha);
}
