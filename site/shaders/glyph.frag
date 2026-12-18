// 文字场片元：只取图集的 alpha 通道，颜色统一由 uColor 决定。
uniform sampler2D uAtlas;
uniform vec3 uColor;

varying vec2 vAtlasUv;
varying float vAlpha;

void main() {
  float a = texture2D(uAtlas, vAtlasUv).a;
  if (a < 0.03) discard;
  gl_FragColor = vec4(uColor, a * vAlpha);
}
