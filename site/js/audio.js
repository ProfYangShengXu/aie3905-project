// 录音与转码。
// MediaRecorder 只负责按浏览器支持的容器录下来；随后解码、混成单声道、
// 线性重采样到 16 kHz、编码成 16-bit PCM WAV，再转 base64 交给 harness。

const WAV_RATE = 16000;
const MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg;codecs=opus',
  'audio/mp4'
];

export function recorderSupported() {
  return !!(
    typeof window !== 'undefined' &&
    window.MediaRecorder &&
    navigator.mediaDevices &&
    navigator.mediaDevices.getUserMedia
  );
}

function pickMimeType() {
  if (!window.MediaRecorder || !window.MediaRecorder.isTypeSupported) return '';
  for (const mime of MIME_CANDIDATES) {
    if (window.MediaRecorder.isTypeSupported(mime)) return mime;
  }
  return '';
}

export class Recorder {
  constructor() {
    this.stream = null;
    this.recorder = null;
    this.chunks = [];
    this.mimeType = '';
    this.startedAt = 0;
  }

  async start() {
    this.stopTracks();

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false
      }
    });

    this.stream = stream;

    let recorder;
    try {
      const mime = pickMimeType();
      recorder = mime
        ? new window.MediaRecorder(stream, { mimeType: mime, audioBitsPerSecond: 64000 })
        : new window.MediaRecorder(stream);
    } catch (err) {
      this.stopTracks();
      throw err;
    }

    this.recorder = recorder;
    this.mimeType = recorder.mimeType || recorder.mime || '';
    this.chunks = [];
    this.startedAt = performance.now();

    recorder.addEventListener('dataavailable', (event) => {
      if (event.data && event.data.size > 0) this.chunks.push(event.data);
    });

    recorder.start(250);
  }

  stop() {
    return new Promise((resolve, reject) => {
      const recorder = this.recorder;
      if (!recorder || recorder.state === 'inactive') {
        reject(new Error('recorder_not_running'));
        return;
      }

      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        const blob = new Blob(this.chunks, { type: this.mimeType || 'audio/webm' });
        const duration = (performance.now() - this.startedAt) / 1000;
        this.recorder = null;
        this.stopTracks();
        resolve({ blob, mimeType: this.mimeType, duration });
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.recorder = null;
        this.stopTracks();
        reject(new Error('recorder_timeout'));
      }, 4000);

      recorder.addEventListener(
        'stop',
        () => {
          clearTimeout(timer);
          finish();
        },
        { once: true }
      );

      try {
        recorder.stop();
      } catch (err) {
        clearTimeout(timer);
        settled = true;
        this.stopTracks();
        reject(err);
      }
    });
  }

  cancel() {
    const recorder = this.recorder;
    if (recorder && recorder.state !== 'inactive') {
      try {
        recorder.stop();
      } catch (err) {
        /* 已经停了就算了 */
      }
    }
    this.recorder = null;
    this.chunks = [];
    this.stopTracks();
  }

  stopTracks() {
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop();
      this.stream = null;
    }
  }
}

function mixToMono(audioBuffer) {
  const channels = audioBuffer.numberOfChannels;
  const length = audioBuffer.length;
  const mono = new Float32Array(length);

  for (let c = 0; c < channels; c += 1) {
    const data = audioBuffer.getChannelData(c);
    const gain = 1 / channels;
    for (let i = 0; i < length; i += 1) mono[i] += data[i] * gain;
  }

  return mono;
}

function resample(samples, sourceRate, targetRate) {
  if (sourceRate === targetRate) return samples;

  const ratio = targetRate / sourceRate;
  const outLength = Math.max(1, Math.floor(samples.length * ratio));
  const out = new Float32Array(outLength);
  const last = samples.length - 1;

  for (let i = 0; i < outLength; i += 1) {
    const pos = i / ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(last, i0 + 1);
    const t = pos - i0;
    out[i] = samples[i0] * (1 - t) + samples[i1] * t;
  }

  return out;
}

function encodeWav(samples, sampleRate) {
  const length = samples.length;
  const buffer = new ArrayBuffer(44 + length * 2);
  const view = new DataView(buffer);

  const writeString = (offset, text) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };

  writeString(0, 'RIFF');
  view.setUint32(4, 36 + length * 2, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeString(36, 'data');
  view.setUint32(40, length * 2, true);

  let offset = 44;
  for (let i = 0; i < length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }

  return buffer;
}

function toBase64(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const chunk = 0x8000;
  let binary = '';

  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }

  return btoa(binary);
}

export async function blobToWavBase64(blob, audioContext) {
  const arrayBuffer = await blob.arrayBuffer();
  let decoded;

  try {
    decoded = await audioContext.decodeAudioData(arrayBuffer);
  } catch (err) {
    throw new Error('decode_failed');
  }

  const mono = mixToMono(decoded);
  const resampled = resample(mono, decoded.sampleRate, WAV_RATE);
  return toBase64(encodeWav(resampled, WAV_RATE));
}
