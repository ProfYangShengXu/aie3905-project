// 现场演示区：说话 → MediaRecorder → WAV 16k 单声道 → harness /ask → 问题。
// harness 不可达时显示「提问服务未启动」，不编造问题。

import { Recorder, recorderSupported, blobToWavBase64 } from './audio.js';
import { checkHealth, ask, HarnessError } from './harness.js';

const MAX_SECONDS = 15;
const MIN_SECONDS = 0.45;
const THREAD_LIMIT = 4;

export class Demo {
  constructor(options = {}) {
    this.onFeatures = options.onFeatures || (() => {});
    this.onRecording = options.onRecording || (() => {});

    this.sessionId =
      'demo-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 46656).toString(36);

    this.recorder = new Recorder();
    this.audioContext = null;
    this.state = 'idle';
    this.timer = null;
    this.autoStop = null;
    this.startedAt = 0;
    this.health = { reachable: false, ok: false, degraded: [], detail: '' };
  }

  init() {
    this.talk = document.getElementById('talk');
    this.label = this.talk ? this.talk.querySelector('.btn-label') : null;
    this.status = document.getElementById('demo-status');
    this.detail = document.getElementById('demo-detail');
    this.result = document.getElementById('demo-result');
    this.thread = document.getElementById('demo-thread');
    this.heardBlock = document.querySelector('.demo-heard-block');
    this.heard = document.getElementById('demo-heard');

    if (!this.talk || !this.label || !this.status) return;

    this.talk.addEventListener('click', () => this.onClick());
    window.addEventListener('pagehide', () => this.dispose(), { once: true });

    this.setStatus('正在检测提问服务');
    this.probe();
  }

  async probe() {
    this.health = await checkHealth(2500);
    if (this.state === 'idle') this.renderHealth();
  }

  renderHealth() {
    if (!this.health.reachable) {
      this.setStatus('提问服务未启动', { error: true, detail: this.health.detail });
      return;
    }
    if (this.health.degraded.length > 0) {
      this.setStatus('提问服务已启动，依赖缺失', {
        error: true,
        detail: this.health.degraded.join(' · ')
      });
      return;
    }
    if (!this.health.ok) {
      this.setStatus('提问服务已启动，依赖缺失', {
        error: true,
        detail: this.health.detail || '服务端报告 degraded'
      });
      return;
    }
    this.setStatus('提问服务已启动');
  }

  setStatus(text, options = {}) {
    if (this.status) {
      this.status.textContent = text;
      this.status.classList.toggle('is-error', !!options.error);
    }
    if (this.detail) {
      const detail = options.detail || '';
      this.detail.textContent = detail;
      this.detail.hidden = !detail;
    }
  }

  onClick() {
    if (this.state === 'recording') {
      this.stopRecording();
      return;
    }
    if (this.state !== 'idle') return;
    this.startRecording();
  }

  async startRecording() {
    if (!recorderSupported()) {
      this.setStatus('当前浏览器不支持录音', {
        error: true,
        detail: '需要 MediaRecorder 与麦克风权限，并放在 http://localhost 下打开'
      });
      return;
    }

    this.state = 'starting';
    this.talk.disabled = true;
    this.setStatus('正在请求麦克风');

    try {
      await this.recorder.start();
    } catch (err) {
      this.recorder.cancel();
      this.state = 'idle';
      this.talk.disabled = false;
      this.reportRecorderError(err);
      return;
    }

    this.state = 'recording';
    this.startedAt = performance.now();
    this.talk.disabled = false;
    this.talk.classList.add('is-recording');
    this.label.textContent = '停止';
    this.onRecording(true);

    this.setStatus('正在听', { detail: '00:00' });
    this.timer = setInterval(() => this.tick(), 200);
    this.autoStop = setTimeout(() => {
      if (this.state === 'recording') this.stopRecording();
    }, MAX_SECONDS * 1000);
  }

  tick() {
    const seconds = Math.floor((performance.now() - this.startedAt) / 1000);
    if (this.detail) {
      this.detail.textContent = '00:' + String(seconds).padStart(2, '0');
      this.detail.hidden = false;
    }
  }

  async stopRecording() {
    if (this.state !== 'recording') return;

    this.state = 'processing';
    this.clearTimers();
    this.talk.disabled = true;
    this.talk.classList.remove('is-recording');
    this.label.textContent = '请稍候';
    this.onRecording(false);

    let recording;
    try {
      recording = await this.recorder.stop();
    } catch (err) {
      this.reset('录音失败', { error: true });
      return;
    }

    if (recording.duration < MIN_SECONDS) {
      this.reset('录音太短，请再试一次', { error: true });
      return;
    }

    this.setStatus('正在提问');

    let audioBase64;
    try {
      if (!this.audioContext) {
        const Ctor = window.AudioContext || window.webkitAudioContext;
        if (!Ctor) throw new Error('no_audio_context');
        this.audioContext = new Ctor();
      }
      if (this.audioContext.state === 'suspended') await this.audioContext.resume();
      audioBase64 = await blobToWavBase64(recording.blob, this.audioContext);
    } catch (err) {
      this.reset('录音转码失败', {
        error: true,
        detail: '浏览器无法把本次录音解码成 WAV'
      });
      return;
    }

    try {
      const answer = await ask({ sessionId: this.sessionId, audioBase64 });
      this.health = { reachable: true, ok: true, degraded: [], detail: '' };
      this.renderAnswer(answer);
      this.reset('提问服务已启动');
      this.onFeatures(answer.features);
    } catch (err) {
      this.reset(null);
      this.reportAskError(err);
    }
  }

  renderAnswer(answer) {
    if (this.result) this.result.hidden = false;

    if (this.thread) {
      for (const node of this.thread.querySelectorAll('.demo-question')) {
        node.classList.add('is-past');
      }

      const question = document.createElement('p');
      question.className = 'demo-question';
      question.textContent = answer.question;
      this.thread.appendChild(question);

      while (this.thread.children.length > THREAD_LIMIT) {
        this.thread.removeChild(this.thread.firstElementChild);
      }
    }

    if (this.heard && this.heardBlock) {
      if (answer.heard) {
        this.heard.textContent = answer.heard;
        this.heardBlock.hidden = false;
      } else {
        this.heard.textContent = '';
        this.heardBlock.hidden = true;
      }
    }

    if (this.result && this.result.scrollIntoView) {
      this.result.scrollIntoView({ block: 'nearest' });
    }
  }

  reportRecorderError(err) {
    const name = err && err.name;
    if (name === 'NotAllowedError' || name === 'SecurityError') {
      this.setStatus('麦克风权限被拒绝', {
        error: true,
        detail: '在浏览器地址栏允许麦克风后重试'
      });
    } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      this.setStatus('未找到麦克风', { error: true });
    } else if (name === 'NotReadableError') {
      this.setStatus('麦克风被占用', { error: true });
    } else {
      this.setStatus('无法开始录音', {
        error: true,
        detail: (err && err.message) || ''
      });
    }
  }

  reportAskError(err) {
    if (!(err instanceof HarnessError)) {
      this.setStatus('请求提问服务失败', {
        error: true,
        detail: (err && err.message) || ''
      });
      return;
    }

    switch (err.kind) {
      case 'unreachable':
        this.setStatus('提问服务未启动', { error: true, detail: err.detail });
        break;
      case 'timeout':
        this.setStatus('提问服务未响应', { error: true, detail: err.detail });
        break;
      case 'empty_question':
        this.setStatus('提问服务返回了空问题', { error: true, detail: err.detail });
        break;
      case 'bad_response':
        this.setStatus('提问服务返回无法解析', { error: true, detail: err.detail });
        break;
      case 'http':
        if (err.status === 503) {
          this.setStatus('提问服务已启动，依赖缺失', { error: true, detail: err.detail });
        } else if (err.status === 400) {
          this.setStatus('请求被拒绝', { error: true, detail: err.detail });
        } else if (err.status >= 500) {
          this.setStatus('提问服务内部错误', { error: true, detail: err.detail });
        } else {
          this.setStatus('提问服务返回 HTTP ' + err.status, {
            error: true,
            detail: err.detail
          });
        }
        break;
      default:
        this.setStatus('提问服务返回异常', { error: true, detail: err.detail });
    }
  }

  reset(statusText, options = {}) {
    this.state = 'idle';
    this.clearTimers();
    if (this.talk) {
      this.talk.disabled = false;
      this.talk.classList.remove('is-recording');
    }
    if (this.label) this.label.textContent = '说话';
    if (statusText) this.setStatus(statusText, options);
  }

  clearTimers() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.autoStop) {
      clearTimeout(this.autoStop);
      this.autoStop = null;
    }
  }

  dispose() {
    this.clearTimers();
    this.recorder.cancel();
    if (this.audioContext && this.audioContext.state !== 'closed') {
      this.audioContext.close().catch(() => {});
    }
  }
}
