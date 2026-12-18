"""WAV 解码（纯标准库，不依赖 wave 模块对扩展格式的兼容性）。

输入：base64 字符串或 RIFF/WAVE 字节流。
输出：16 kHz、单声道、16 bit 小端 PCM（bytes）。

契约只承诺「wav 16k 单声道」，但浏览器实际可能送来 44.1k / 双声道 /
WAVE_FORMAT_EXTENSIBLE，所以这里做了转换而不是直接拒绝；真正解不出来的
字节流一律抛 AudioError（上层转 400），绝不静默返回空音频。
"""

from __future__ import annotations

import array
import base64
import binascii
import struct

TARGET_RATE = 16000

# 防呆：解码后超过这个长度的音频直接拒绝，避免把 CPU 拖死。
MAX_SAMPLES = 16000 * 300  # 300 秒


class AudioError(ValueError):
    """音频无法解码：格式不对、截断、超长。"""


def decode_audio_b64(text: str) -> bytes:
    """base64（可带 data: 前缀）→ 16k 单声道 s16le PCM。"""
    if not isinstance(text, str):
        raise AudioError("audio_b64 不是字符串")
    payload = text.strip()
    if payload.startswith("data:") and "," in payload:
        payload = payload.split(",", 1)[1]
    payload = "".join(payload.split())
    if not payload:
        raise AudioError("audio_b64 为空")
    # 允许客户端省略 padding
    pad = (-len(payload)) % 4
    if pad:
        payload += "=" * pad
    try:
        blob = base64.b64decode(payload, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise AudioError("audio_b64 不是合法 base64: %s" % exc)
    if not blob:
        raise AudioError("audio_b64 解码后为空")
    return decode_wav(blob)


def decode_wav(blob: bytes) -> bytes:
    """RIFF/WAVE 字节流 → 16k 单声道 s16le PCM。"""
    if len(blob) < 12:
        raise AudioError("字节数不足以构成 WAV 头")
    riff = blob[0:4]
    if riff not in (b"RIFF", b"RIFX"):
        raise AudioError("不是 RIFF/WAVE 数据（前 4 字节不是 RIFF/RIFX）")
    if blob[8:12] != b"WAVE":
        raise AudioError("不是 WAVE 数据（第 8..12 字节不是 WAVE）")

    endian = "<" if riff == b"RIFF" else ">"
    fmt = None
    data = None
    pos = 12
    total = len(blob)
    while pos + 8 <= total:
        chunk_id = blob[pos:pos + 4]
        (size,) = struct.unpack(endian + "I", blob[pos + 4:pos + 8])
        body_start = pos + 8
        body_end = body_start + size
        # 有些流式写出器把 data 长度写成 0xFFFFFFFF 或不写尾部
        if body_end > total:
            body_end = total
        chunk = blob[body_start:body_end]
        if chunk_id == b"fmt ":
            fmt = chunk
        elif chunk_id == b"data":
            data = chunk
            if fmt is not None:
                break  # data 在 fmt 之后、且已拿到 fmt，后续 chunk 不再需要
        # 空 chunk 时 body_end == body_start == pos + 8，天然推进 8 字节，不会死循环
        pos = body_end + (size & 1)

    if fmt is None:
        raise AudioError("WAV 缺少 fmt 块")
    if data is None:
        raise AudioError("WAV 缺少 data 块")
    return _decode_frames(fmt, data, endian)


def _decode_frames(fmt: bytes, data: bytes, endian: str) -> bytes:
    if len(fmt) < 16:
        raise AudioError("fmt 块过短")
    audio_format, channels, rate, _byte_rate, _block_align, bits = struct.unpack(
        endian + "HHIIHH", fmt[:16]
    )
    if channels < 1:
        raise AudioError("声道数为 0")
    if rate <= 0:
        raise AudioError("采样率为 0")

    # WAVE_FORMAT_EXTENSIBLE：真正的格式在 SubFormat GUID 的前 2 字节
    if audio_format == 0xFFFE:
        if len(fmt) < 40:
            raise AudioError("WAVE_FORMAT_EXTENSIBLE 的 fmt 块过短")
        (sub,) = struct.unpack("<H", fmt[24:26])
        audio_format = sub

    if audio_format == 1:      # PCM
        samples = _pcm_to_s16(data, bits, endian)
    elif audio_format == 3:    # IEEE float
        samples = _float_to_s16(data, bits, endian)
    else:
        raise AudioError("不支持的 WAV 编码格式 %d（只支持 PCM / float）" % audio_format)

    if channels > 1:
        samples = _downmix(samples, channels)
    if rate != TARGET_RATE:
        samples = _resample(samples, rate, TARGET_RATE)
    if len(samples) > MAX_SAMPLES:
        raise AudioError("音频过长（%.1f 秒）" % (len(samples) / TARGET_RATE))

    out = array.array("h", samples)
    if out.itemsize != 2:  # 理论上不会发生
        raise AudioError("内部错误：样本位宽异常")
    if struct.pack("<h", 1) != struct.pack("=h", 1):
        out.byteswap()
    return out.tobytes()


def _pcm_to_s16(data: bytes, bits: int, endian: str) -> array.array:
    if bits == 16:
        usable = len(data) - (len(data) % 2)
        arr = array.array("h")
        arr.frombytes(data[:usable])
        if (endian == ">" and struct.pack("=h", 1) == struct.pack("<h", 1)) or (
            endian == "<" and struct.pack("=h", 1) == struct.pack(">h", 1)
        ):
            arr.byteswap()
        return arr
    if bits == 8:  # 8 bit WAV 是无符号
        return array.array("h", ((b - 128) << 8 for b in data))
    if bits == 24:
        n = len(data) // 3
        # 24 bit LE: [low, mid, high] → 取高 16 bit（mid,high）即为 s16。
        fmt = endian + ("hx" if endian == ">" else "xh")
        return array.array("h", (v for (v,) in struct.iter_unpack(fmt, data[:n * 3])))
    if bits == 32:
        n = len(data) // 4
        vals = (v for (v,) in struct.iter_unpack(endian + "i", data[:n * 4]))
        return array.array("h", (max(-32768, min(32767, v >> 16)) for v in vals))
    raise AudioError("不支持的位宽 %d" % bits)


def _float_to_s16(data: bytes, bits: int, endian: str) -> array.array:
    if bits == 32:
        n = len(data) // 4
        return array.array(
            "h",
            (max(-32768, min(32767, int(v * 32767.0))) for (v,) in struct.iter_unpack(endian + "f", data[:n * 4])),
        )
    if bits == 64:
        n = len(data) // 8
        return array.array(
            "h",
            (max(-32768, min(32767, int(v * 32767.0))) for (v,) in struct.iter_unpack(endian + "d", data[:n * 8])),
        )
    raise AudioError("不支持的浮点位宽 %d" % bits)


def _downmix(samples: array.array, channels: int) -> array.array:
    n = len(samples) // channels
    if n == 0:
        return array.array("h")
    out = array.array("h", bytes(2 * n))
    for i in range(n):
        base = i * channels
        total = 0
        for c in range(channels):
            total += samples[base + c]
        out[i] = int(total / channels)
    return out


def _resample(samples: array.array, src_rate: int, dst_rate: int) -> array.array:
    if not samples:
        return array.array("h")
    ratio = src_rate / float(dst_rate)
    n_out = max(1, int(round(len(samples) / ratio)))
    out = array.array("h", bytes(2 * n_out))
    last = len(samples) - 1
    for i in range(n_out):
        pos = i * ratio
        i0 = int(pos)
        if i0 >= last:
            out[i] = samples[last]
            continue
        frac = pos - i0
        s0 = samples[i0]
        s1 = samples[i0 + 1]
        out[i] = int(s0 + (s1 - s0) * frac)
    return out
