"""模块 C：从 WAV PCM 自算声音特征（纯标准库，不用 numpy/librosa）。

字段（契约写死）：
  rms            0..1，按 16 bit 满量程（32768）归一
  syllable_rate  每秒音节数，用「能量门 + 包络过零/峰值计数」估计
  pause_ratio    0..1，低于能量门限的帧占比
  duration_s     时长（秒）
  energy_curve   均分 16 段的 RMS，每段 0..1

口径说明（便于复核）：
- 帧长 20 ms、帧移 10 ms（16 kHz）。
- 能量门是自适应的：max(0.12 * 95 分位能量, 绝对下限)，避免一段整体偏轻的
  录音被整段判成静音。
- 每个「音节核」= 能量包络上的一次局部峰：落在门限之上、彼此至少隔 120 ms。
  帧级过零率用来把宽带噪声（过零极高）排除在音节核之外。
- syllable_rate 的分母是**总时长**（字面意义的「每秒音节数」），停顿由
  pause_ratio 单独表达。
"""

from __future__ import annotations

import array
import math
import struct

SR = 16000
FRAME_SEC = 0.020
HOP_SEC = 0.010
MIN_SYLLABLE_GAP = 0.150
ZCR_NOISE_CEILING = 7000.0   # 过零/秒；高于它视为宽带噪声，不算音节
ENERGY_FLOOR = 0.004         # 约 -48 dBFS


def zeros() -> dict:
    """没有音频时按契约返回全 0（前端据此把环收起来）。"""
    return {
        "rms": 0.0,
        "syllable_rate": 0.0,
        "pause_ratio": 0.0,
        "duration_s": 0.0,
        "energy_curve": [0.0] * 16,
    }


def extract(pcm: bytes, sample_rate: int = SR) -> dict:
    """pcm: 16 bit 小端单声道。返回契约里的 features。"""
    n = len(pcm) // 2
    if n == 0:
        return zeros()
    samples = array.array("h")
    samples.frombytes(pcm[: n * 2])
    if struct.pack("<h", 1) != struct.pack("=h", 1):
        samples.byteswap()

    duration = n / float(sample_rate)
    rms = _rms(samples, n)

    frame_len = max(1, int(round(sample_rate * FRAME_SEC)))
    hop = max(1, int(round(sample_rate * HOP_SEC)))
    energies = []
    zcrs = []
    starts = list(range(0, max(1, n - frame_len + 1), hop))
    if not starts:
        starts = [0]
    for start in starts:
        seg = samples[start:start + frame_len]
        if not seg:
            break
        energies.append(_rms(seg, len(seg)))
        zcrs.append(_zcr(seg, sample_rate))

    gate = _gate(energies)
    voiced = [e >= gate for e in energies]
    pause_ratio = (sum(1 for v in voiced if not v) / float(len(voiced))) if voiced else 0.0

    peaks = _syllable_peaks(energies, zcrs, voiced, gate, hop / float(sample_rate))
    syllable_rate = len(peaks) / duration if duration > 0 else 0.0
    # 上界做个护栏：纯噪声最密也只能到 1/0.12 ≈ 8.3，留一点余量。
    syllable_rate = max(0.0, min(12.0, syllable_rate))

    return {
        "rms": round(rms, 4),
        "syllable_rate": round(syllable_rate, 2),
        "pause_ratio": round(pause_ratio, 3),
        "duration_s": round(duration, 3),
        "energy_curve": _energy_curve(samples, n),
    }


def _rms(samples, count: int) -> float:
    if count <= 0:
        return 0.0
    total = 0
    for v in samples:
        total += v * v
    return min(1.0, math.sqrt(total / float(count)) / 32768.0)


def _zcr(seg, sample_rate: int) -> float:
    crossings = 0
    prev = seg[0]
    for v in seg[1:]:
        if (prev < 0) != (v < 0):
            crossings += 1
        prev = v
    seconds = len(seg) / float(sample_rate)
    return crossings / seconds if seconds > 0 else 0.0


def _percentile(values, pct: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    idx = min(len(ordered) - 1, max(0, int(round((len(ordered) - 1) * pct))))
    return ordered[idx]


def _gate(energies) -> float:
    if not energies:
        return ENERGY_FLOOR
    return max(_percentile(energies, 0.95) * 0.12, ENERGY_FLOOR)


def _syllable_peaks(energies, zcrs, voiced, gate, hop_sec):
    """能量包络上的局部峰 = 音节核。相邻峰至少隔 MIN_SYLLABLE_GAP。"""
    peaks = []
    min_gap_frames = max(1, int(round(MIN_SYLLABLE_GAP / hop_sec)))
    last_idx = -(10 ** 9)
    n = len(energies)
    for i in range(n):
        if not voiced[i] or zcrs[i] > ZCR_NOISE_CEILING:
            continue
        left = energies[i - 1] if i > 0 else -1.0
        right = energies[i + 1] if i + 1 < n else -1.0
        # 局部极大（平顶也认）
        if energies[i] < left or energies[i] < right:
            continue
        if i - last_idx < min_gap_frames:
            continue
        peaks.append(i)
        last_idx = i
    return peaks


def _energy_curve(samples, n: int, segments: int = 16) -> list:
    if n <= 0:
        return [0.0] * segments
    size = max(1, n // segments)
    curve = []
    for k in range(segments):
        start = k * size
        end = n if k == segments - 1 else min(n, (k + 1) * size)
        seg = samples[start:end]
        curve.append(round(_rms(seg, len(seg)) if len(seg) else 0.0, 4))
    return curve
