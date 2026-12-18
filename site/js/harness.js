// harness 客户端。契约见项目根目录 harness-api.md。
// 任何失败都抛 HarnessError，kind 用来决定演示区显示哪一条中文状态。

const BASE = 'http://127.0.0.1:8790';

export class HarnessError extends Error {
  constructor(kind, detail, status) {
    super(kind);
    this.name = 'HarnessError';
    this.kind = kind;
    this.detail = detail || '';
    this.status = status || 0;
  }
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fetch(url, { ...options, signal: controller.signal, cache: 'no-store' });
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new HarnessError('timeout', '127.0.0.1:8790 在 ' + Math.round(timeoutMs / 1000) + ' 秒内没有响应');
    }
    throw new HarnessError('unreachable', '127.0.0.1:8790 无响应，或跨源请求被浏览器拦截');
  } finally {
    clearTimeout(timer);
  }
}

async function readJson(response) {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (err) {
    return null;
  }
}

function describeBody(body) {
  if (!body || typeof body !== 'object') return '';
  const parts = [];
  if (typeof body.error === 'string') parts.push(body.error);
  if (typeof body.where === 'string') parts.push(body.where);
  if (typeof body.hint === 'string') parts.push(body.hint);
  return parts.join(' · ');
}

export async function checkHealth(timeoutMs = 2500) {
  try {
    const response = await fetchWithTimeout(BASE + '/health', { method: 'GET' }, timeoutMs);
    const body = await readJson(response);
    if (!response.ok) {
      return {
        reachable: true,
        ok: false,
        degraded: [],
        detail: '/health 返回 HTTP ' + response.status
      };
    }
    if (!body || typeof body !== 'object') {
      return { reachable: true, ok: false, degraded: [], detail: '/health 返回的不是 JSON' };
    }
    const degraded = Array.isArray(body.degraded)
      ? body.degraded.map((item) => (typeof item === 'string' ? item : JSON.stringify(item)))
      : [];
    return {
      reachable: true,
      ok: body.ok === true && degraded.length === 0,
      degraded,
      asr: typeof body.asr === 'string' ? body.asr : '',
      model: typeof body.model === 'string' ? body.model : '',
      detail: ''
    };
  } catch (err) {
    return {
      reachable: false,
      ok: false,
      degraded: [],
      detail: err instanceof HarnessError ? err.detail : '127.0.0.1:8790 无响应'
    };
  }
}

export function normalizeFeatures(features) {
  const source = features && typeof features === 'object' ? features : {};
  const curve = Array.isArray(source.energy_curve)
    ? source.energy_curve.slice(0, 32).map((v) => clamp(num(v), 0, 1))
    : [];

  let energy;
  if (curve.length === 0) {
    energy = new Array(32).fill(0);
  } else if (curve.length === 32) {
    energy = curve;
  } else {
    // harness 可能给 8~32 个点，统一重采样到 32，形状不丢
    energy = new Array(32);
    const last = curve.length - 1;
    for (let i = 0; i < 32; i += 1) {
      const pos = (i * last) / 31;
      const i0 = Math.floor(pos);
      const i1 = Math.min(last, i0 + 1);
      const t = pos - i0;
      energy[i] = curve[i0] + (curve[i1] - curve[i0]) * t;
    }
  }

  return {
    rms: clamp(num(source.rms), 0, 1),
    rate: clamp(num(source.syllable_rate), 0, 40),
    pause: clamp(num(source.pause_ratio), 0, 1),
    duration: clamp(num(source.duration_s), 0, 120),
    curve: energy
  };
}

export async function ask({ sessionId, text, audioBase64 }, timeoutMs = 30000) {
  const payload = { session_id: sessionId };
  if (audioBase64) payload.audio_b64 = audioBase64;
  else if (text) payload.text = text;
  else throw new HarnessError('bad_request', '没有可发送的文本或音频');

  const response = await fetchWithTimeout(
    BASE + '/ask',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    },
    timeoutMs
  );

  const body = await readJson(response);

  if (!response.ok) {
    throw new HarnessError(
      'http',
      describeBody(body) || 'HTTP ' + response.status,
      response.status
    );
  }

  if (!body || typeof body !== 'object') {
    throw new HarnessError('bad_response', '响应不是 JSON');
  }

  const question = typeof body.question === 'string' ? body.question.trim() : '';
  if (!question) {
    throw new HarnessError('empty_question', '响应里没有 question');
  }

  return {
    question,
    heard: typeof body.heard === 'string' ? body.heard : '',
    violations: Array.isArray(body.violations) ? body.violations : [],
    features: normalizeFeatures(body.features),
    model: typeof body.model === 'string' ? body.model : ''
  };
}
