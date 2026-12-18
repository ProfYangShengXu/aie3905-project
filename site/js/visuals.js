// three.js 视觉层：背景 fbm、声纹细环、文字场。
// 全部为屏幕空间的正交相机，三层按 renderOrder 叠放。

import * as THREE from '../vendor/three.module.js';
import { createGlyphField } from './glyphs.js';

const SHADERS = {
  quadVertex: 'shaders/quad.vert',
  background: 'shaders/background.frag',
  voiceprint: 'shaders/voiceprint.frag',
  glyphVertex: 'shaders/glyph.vert',
  glyphFragment: 'shaders/glyph.frag'
};

const MAX_PIXELS = 2600000;

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function buildIdleEnergy() {
  const energy = new Float32Array(32);
  for (let i = 0; i < 32; i += 1) {
    const a = 0.5 + 0.5 * Math.sin(i * 0.62 + 0.4);
    const b = 0.5 + 0.5 * Math.sin(i * 1.73 + 2.1);
    energy[i] = 0.16 + 0.2 * a + 0.08 * b;
  }
  return energy;
}

async function loadShader(path) {
  const response = await fetch(path, { cache: 'no-cache' });
  if (!response.ok) throw new Error(path + ' 返回 HTTP ' + response.status);
  return response.text();
}

export class Stage {
  constructor(canvas, options = {}) {
    this.canvas = canvas;
    this.reducedMotion = !!options.reducedMotion;

    this.quality = 1;
    this.octaves = 4;
    this.dpr = 1;
    this.aspect = 1;
    this.ringBase = 0.7;

    this.elapsed = 0;
    this.startedAt = 0;
    this.last = 0;
    this.running = false;
    this.raf = 0;
    this.resizeTick = 0;

    this.frames = 0;
    this.accum = 0;

    this.recording = false;
    this.feature = null;
    this.featureUntil = 0;

    this.idleEnergy = buildIdleEnergy();
    this.energy = new Float32Array(this.idleEnergy);
  }

  async init() {
    const [quadVertex, background, voiceprint, glyphVertex, glyphFragment] = await Promise.all([
      loadShader(SHADERS.quadVertex),
      loadShader(SHADERS.background),
      loadShader(SHADERS.voiceprint),
      loadShader(SHADERS.glyphVertex),
      loadShader(SHADERS.glyphFragment)
    ]);

    this.renderer = new THREE.WebGLRenderer({
      canvas: this.canvas,
      antialias: false,
      alpha: false,
      depth: false,
      stencil: false,
      powerPreference: 'high-performance'
    });
    this.renderer.setClearColor(0x000000, 1);
    this.renderer.autoClear = true;

    this.scene = new THREE.Scene();
    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
    this.camera.position.z = 1;

    this.build(quadVertex, background, voiceprint, glyphVertex, glyphFragment);
    this.bindEvents();
    this.applySize();

    this.startedAt = performance.now();
    this.last = this.startedAt;

    const stats = window.__reflection || (window.__reflection = {});
    stats.ready = true;
    stats.glyphs = this.field.count;

    window.__stage = this;
    this.start();
  }

  build(quadVertex, background, voiceprint, glyphVertex, glyphFragment) {
    // 背景
    this.backgroundUniforms = {
      uTime: { value: 0 },
      uResolution: { value: new THREE.Vector2(1, 1) },
      uOctaves: { value: this.octaves }
    };
    this.backgroundMaterial = new THREE.ShaderMaterial({
      uniforms: this.backgroundUniforms,
      vertexShader: quadVertex,
      fragmentShader: background,
      depthTest: false,
      depthWrite: false
    });
    this.background = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.backgroundMaterial);
    this.background.frustumCulled = false;
    this.background.renderOrder = -10;

    // 声纹
    this.voiceUniforms = {
      uTime: { value: 0 },
      uRms: { value: 0.12 },
      uRate: { value: 1.2 },
      uPause: { value: 0.35 },
      uOpacity: { value: this.ringBase },
      uEnergy: { value: this.energy }
    };
    this.voiceMaterial = new THREE.ShaderMaterial({
      uniforms: this.voiceUniforms,
      vertexShader: quadVertex,
      fragmentShader: voiceprint,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.AdditiveBlending
    });
    this.voice = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), this.voiceMaterial);
    this.voice.frustumCulled = false;
    this.voice.renderOrder = 5;

    // 文字场
    const field = createGlyphField(THREE);
    this.field = field;
    this.glyphUniforms = {
      uTime: { value: 0 },
      uAttract: { value: 0 },
      uDensity: { value: 0.78 },
      uFigureScale: { value: 1.6 },
      uFigureOpacity: { value: 0.6 },
      uFigureCenter: { value: new THREE.Vector2(0, 0) },
      uAspect: { value: 1 },
      uAtlasCols: { value: field.cols },
      uAtlasRows: { value: field.rows },
      uAtlas: { value: field.texture },
      uColor: { value: new THREE.Vector3(0.918, 0.906, 0.878) }
    };
    this.glyphMaterial = new THREE.ShaderMaterial({
      uniforms: this.glyphUniforms,
      vertexShader: glyphVertex,
      fragmentShader: glyphFragment,
      transparent: true,
      depthTest: false,
      depthWrite: false
    });
    this.glyphs = new THREE.Mesh(field.geometry, this.glyphMaterial);
    this.glyphs.frustumCulled = false;
    this.glyphs.renderOrder = 10;

    this.scene.add(this.background, this.voice, this.glyphs);
  }

  bindEvents() {
    this.onResize = () => {
      if (this.resizeTick) return;
      this.resizeTick = requestAnimationFrame(() => {
        this.resizeTick = 0;
        this.applySize();
      });
    };

    this.onContextLost = (event) => {
      event.preventDefault();
      this.stop();
    };

    this.onContextRestored = () => {
      this.startedAt = performance.now();
      this.last = this.startedAt;
      this.start();
    };

    this.onVisibility = () => {
      this.last = performance.now();
    };

    window.addEventListener('resize', this.onResize, { passive: true });
    this.canvas.addEventListener('webglcontextlost', this.onContextLost);
    this.canvas.addEventListener('webglcontextrestored', this.onContextRestored);
    document.addEventListener('visibilitychange', this.onVisibility);
  }

  computeDpr(width, height) {
    // 上一版封顶 1.75：4K/高 DPI 下像素量 ≈3 倍，投影仪上掉帧主要掉在这。
    // 1.35 在 1920 宽下肉眼几乎无差，像素量少 ~40%，帧率明显更稳。
    const base = Math.min(window.devicePixelRatio || 1, 1.35);
    let dpr = base * this.quality;
    const area = Math.max(1, width * height);
    if (area * dpr * dpr > MAX_PIXELS) dpr = Math.sqrt(MAX_PIXELS / area);
    return clamp(dpr, 0.6, 2);
  }

  applySize() {
    const width = Math.max(1, window.innerWidth);
    const height = Math.max(1, window.innerHeight);
    const dpr = this.computeDpr(width, height);

    this.dpr = dpr;
    this.renderer.setPixelRatio(dpr);
    this.renderer.setSize(width, height, false);

    this.aspect = width / height;
    this.camera.left = -this.aspect;
    this.camera.right = this.aspect;
    this.camera.top = 1;
    this.camera.bottom = -1;
    this.camera.updateProjectionMatrix();

    this.backgroundUniforms.uResolution.value.set(width, height);
    this.background.scale.set(this.aspect, 1, 1);
    this.glyphUniforms.uAspect.value = this.aspect;

    this.layout();
  }

  layout() {
    const width = window.innerWidth;
    let config;

    if (width >= 1180) {
      config = {
        figureX: 0.76,
        figureY: 0.49,
        scale: 1.62,
        opacity: 0.62,
        ringX: 0.76,
        ringY: 0.455,
        ringSize: 0.98,
        ringOpacity: 0.95
      };
    } else if (width >= 760) {
      config = {
        figureX: 0.5,
        figureY: 0.53,
        scale: 1.44,
        opacity: 0.22,
        ringX: 0.5,
        ringY: 0.47,
        ringSize: 0.82,
        ringOpacity: 0.62
      };
    } else {
      config = {
        figureX: 0.5,
        figureY: 0.56,
        scale: 1.32,
        opacity: 0.17,
        ringX: 0.5,
        ringY: 0.5,
        ringSize: 0.68,
        ringOpacity: 0.56
      };
    }

    const figure = this.screenToWorld(config.figureX, config.figureY);
    this.glyphUniforms.uFigureCenter.value.set(figure.x, figure.y);
    this.glyphUniforms.uFigureScale.value = config.scale;
    this.glyphUniforms.uFigureOpacity.value = config.opacity;

    const ring = this.screenToWorld(config.ringX, config.ringY);
    this.voice.position.set(ring.x, ring.y, 0);
    this.voice.scale.set(config.ringSize, config.ringSize, 1);

    this.ringBase = config.ringOpacity;
    this.voiceUniforms.uOpacity.value = this.ringBase;
  }

  screenToWorld(fx, fy) {
    return { x: (fx * 2 - 1) * this.aspect, y: 1 - fy * 2 };
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.last = performance.now();
    this.loop(this.last);
  }

  stop() {
    this.running = false;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  loop = (now) => {
    if (!this.running) return;
    this.raf = requestAnimationFrame(this.loop);

    const current = typeof now === 'number' && Number.isFinite(now) ? now : performance.now();
    let dt = (current - this.last) / 1000;
    if (!Number.isFinite(dt)) dt = 0;
    dt = Math.min(0.05, Math.max(0, dt));
    this.last = current;
    this.elapsed += dt;

    this.update(dt);
    this.renderer.render(this.scene, this.camera);
    this.measure(current, dt);
  };

  update(dt) {
    const scale = this.reducedMotion ? 0.22 : 1;
    const time = this.elapsed * scale;

    this.backgroundUniforms.uTime.value = time * 0.9;
    this.voiceUniforms.uTime.value = time;
    this.glyphUniforms.uTime.value = time * 0.65;

    const active = this.feature !== null && this.elapsed < this.featureUntil;
    const breathe = this.reducedMotion ? 0 : Math.sin(this.elapsed * 0.5);

    let rmsTarget;
    let rateTarget;
    let pauseTarget;
    let densityTarget;
    let ringTarget;

    if (this.recording) {
      rmsTarget = 0.26 + (this.reducedMotion ? 0 : 0.05 * Math.sin(this.elapsed * 5));
      rateTarget = 2.6;
      pauseTarget = 0.1;
      densityTarget = 0.95;
      ringTarget = this.ringBase * 1.15;
    } else if (active) {
      rmsTarget = this.feature.rms;
      rateTarget = this.feature.rate;
      pauseTarget = this.feature.pause;
      densityTarget = clamp(0.56 + this.feature.rms * 0.5 - this.feature.pause * 0.22, 0.35, 1);
      ringTarget = this.ringBase * 1.12;
    } else {
      rmsTarget = 0.12 + 0.03 * breathe;
      rateTarget = 1.2;
      pauseTarget = 0.35;
      densityTarget = 0.78;
      ringTarget = this.ringBase;
    }

    const k = this.reducedMotion ? 1 : 1 - Math.exp(-dt * 2.6);

    this.voiceUniforms.uRms.value += (rmsTarget - this.voiceUniforms.uRms.value) * k;
    this.voiceUniforms.uRate.value += (rateTarget - this.voiceUniforms.uRate.value) * k;
    this.voiceUniforms.uPause.value += (pauseTarget - this.voiceUniforms.uPause.value) * k;
    this.voiceUniforms.uOpacity.value += (ringTarget - this.voiceUniforms.uOpacity.value) * k;
    this.glyphUniforms.uDensity.value += (densityTarget - this.glyphUniforms.uDensity.value) * k;

    const energyTarget = active ? this.feature.curve : this.idleEnergy;
    const energy = this.voiceUniforms.uEnergy.value;
    for (let i = 0; i < 32; i += 1) {
      energy[i] += (energyTarget[i] - energy[i]) * k;
    }
  }

  measure(now, dt) {
    if (now - this.startedAt < 1200) return;

    this.frames += 1;
    this.accum += dt;
    if (this.frames < 96) return;

    const average = this.accum / this.frames;
    const fps = average > 0 ? 1 / average : 0;
    this.frames = 0;
    this.accum = 0;

    const stats = window.__reflection || (window.__reflection = {});
    stats.fps = Math.round(fps);
    stats.quality = Math.round(this.quality * 100) / 100;
    stats.dpr = Math.round(this.dpr * 100) / 100;
    stats.octaves = this.octaves;
    stats.glyphs = this.field ? this.field.count : 0;

    // 只降不升，避免来回抖动
    if (average > 0.0205 && this.quality > 0.7) {
      this.quality = Math.max(0.7, this.quality - 0.15);
      this.applySize();
    } else if (average > 0.0215 && this.octaves > 2) {
      this.octaves -= 1;
      this.backgroundUniforms.uOctaves.value = this.octaves;
    }
  }

  setAttraction(value) {
    this.glyphUniforms.uAttract.value = clamp(value, 0, 1);
    const stats = window.__reflection || (window.__reflection = {});
    stats.attract = Math.round(this.glyphUniforms.uAttract.value * 100) / 100;
  }

  setRecording(value) {
    this.recording = !!value;
  }

  setFeatures(features) {
    if (!features) return;
    this.feature = {
      rms: clamp(features.rms, 0, 1),
      rate: clamp(features.rate, 0, 20),
      pause: clamp(features.pause, 0, 1),
      curve: features.curve
    };
    this.featureUntil = this.elapsed + 9;

    const stats = window.__reflection || (window.__reflection = {});
    stats.features = {
      rms: this.feature.rms,
      rate: this.feature.rate,
      pause: this.feature.pause,
      points: features.curve ? features.curve.length : 0
    };
  }

  setReducedMotion(value) {
    this.reducedMotion = !!value;
  }

  dispose() {
    this.stop();
    window.removeEventListener('resize', this.onResize);
    this.canvas.removeEventListener('webglcontextlost', this.onContextLost);
    this.canvas.removeEventListener('webglcontextrestored', this.onContextRestored);
    document.removeEventListener('visibilitychange', this.onVisibility);

    this.scene.traverse((object) => {
      if (object.geometry) object.geometry.dispose();
      if (object.material) {
        if (object.material.uniforms && object.material.uniforms.uAtlas) {
          object.material.uniforms.uAtlas.value.dispose();
        }
        object.material.dispose();
      }
    });

    this.renderer.dispose();
  }
}
