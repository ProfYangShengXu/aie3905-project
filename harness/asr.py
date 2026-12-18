"""ASR：优先本机 faster-whisper，装不上走 SiliconFlow HTTP（SenseVoice）。

契约要求：两个都没有时 /health 报 degraded，/ask 对音频返回 503，
**不许编造 heard**。所以这里「不可用」是一等状态，不猜、不兜底成空字符串。
"""

from __future__ import annotations

import importlib.util
import io
import json
import os
import re
import socket
import tempfile
import threading
import urllib.error
import urllib.request
import wave

# SenseVoice 是 rich-transcription 模型，可能吐出 <|zh|><|NEUTRAL|> 这类控制标记。
# SiliconFlow 是否剥离没有文档保证，这里统一清掉，避免污染 heard 与提问。
_CONTROL_TOKEN = re.compile(r"<\|[^|>]*\|>")


class ASRError(Exception):
    pass


class ASRUnavailable(ASRError):
    """没有任何可用后端。"""


class ASRFailed(ASRError):
    """后端存在但这次识别失败（网络、超时、服务端错误）。"""


class ASREmpty(ASRError):
    """识别成功但结果是空的。"""


def detect_backend(settings) -> str:
    """返回 whisper / sensevoice / none。只做探测，不下载模型、不发请求。

    /health 必须如实反映「这条音频实际会走哪个分支」：装了 faster-whisper 但
    本地没有模型、又有 HTTP 后端时，运行期会退到 SenseVoice，这里就报
    sensevoice，而不是报一个每次都要失败的 whisper。
    """
    mode = settings.asr_mode
    if mode == "none":
        return "none"
    if mode == "whisper":
        return "whisper" if _whisper_importable() else "none"
    if mode == "sensevoice":
        return "sensevoice" if settings.siliconflow_configured() else "none"
    # auto
    if _whisper_importable():
        if not settings.siliconflow_configured() or _whisper_model_cached():
            return "whisper"
        return "sensevoice"
    if settings.siliconflow_configured():
        return "sensevoice"
    return "none"


def _whisper_model_cached() -> bool:
    size = os.environ.get("WHISPER_MODEL", "small")
    hf_home = os.environ.get("HF_HOME")
    if hf_home:
        root = os.path.join(hf_home, "hub")
    else:
        root = os.path.expanduser(os.path.join("~", ".cache", "huggingface", "hub"))
    return os.path.isdir(os.path.join(root, "models--Systran--faster-whisper-" + size))


def _whisper_importable() -> bool:
    try:
        if importlib.util.find_spec("faster_whisper") is None:
            return False
        # 只有 faster_whisper 本体、没有它的两个硬依赖时，import 也照样炸。
        return (
            importlib.util.find_spec("ctranslate2") is not None
            and importlib.util.find_spec("av") is not None
        )
    except (ImportError, ValueError):
        return False


class ASREngine:
    """懒加载：只有真的来了音频才去 import / 下模型 / 发请求。"""

    def __init__(self, settings):
        self._settings = settings
        self._whisper_model = None
        self._whisper_broken = False
        self._whisper_lock = threading.Lock()

    @property
    def name(self) -> str:
        return detect_backend(self._settings)

    def transcribe(self, pcm: bytes) -> str:
        backend = self.name
        if backend == "none":
            raise ASRUnavailable("没有可用的 ASR 后端")
        if backend == "whisper":
            try:
                return self._whisper(pcm)
            except ASRError:
                raise
            except Exception as exc:  # 模型下载失败 / 依赖损坏 → 有 HTTP 后端就退
                if self._settings.siliconflow_configured():
                    return self._sensevoice(pcm)
                raise ASRFailed("faster-whisper 调用失败: %s" % exc)
        return self._sensevoice(pcm)

    # ---------- faster-whisper ----------
    def _whisper(self, pcm: bytes) -> str:
        model = self._load_whisper()
        path = _write_temp_wav(pcm)
        try:
            segments, _info = model.transcribe(path, language="zh", vad_filter=True)
            text = "".join(seg.text for seg in segments).strip()
        finally:
            try:
                os.unlink(path)
            except OSError:
                pass
        text = _CONTROL_TOKEN.sub("", text).strip()
        if not text:
            raise ASREmpty("whisper 没有识别到语音")
        return text

    def _load_whisper(self):
        if self._whisper_model is not None:
            return self._whisper_model
        if self._whisper_broken:
            raise ASRFailed("faster-whisper 之前加载失败过")
        with self._whisper_lock:
            if self._whisper_model is not None:
                return self._whisper_model
            try:
                from faster_whisper import WhisperModel  # noqa: PLC0415

                size = os.environ.get("WHISPER_MODEL", "small")
                device = os.environ.get("WHISPER_DEVICE", "cpu")
                compute = os.environ.get("WHISPER_COMPUTE", "int8")
                # 有 HTTP 后端可退时，不为一句话在演示现场下载 460MB 模型：
                # 只认本地缓存，缺模型就直接走 SenseVoice。
                local_only = self._settings.siliconflow_configured()
                try:
                    self._whisper_model = WhisperModel(
                        size, device=device, compute_type=compute, local_files_only=local_only
                    )
                except TypeError:
                    # 老版本 faster-whisper 没有 local_files_only 参数
                    self._whisper_model = WhisperModel(size, device=device, compute_type=compute)
            except Exception:
                self._whisper_broken = True
                raise
            return self._whisper_model

    # ---------- SiliconFlow SenseVoice ----------
    def _sensevoice(self, pcm: bytes) -> str:
        if not self._settings.siliconflow_configured():
            raise ASRUnavailable("SiliconFlow key 未配置")
        endpoint = self._sf_endpoint()
        wav_bytes = _pcm_to_wav(pcm)
        body, content_type = _multipart(
            fields=[("model", self._settings.sf_model)],
            files=[("file", "audio.wav", "audio/wav", wav_bytes)],
        )
        request = urllib.request.Request(
            endpoint,
            data=body,
            headers={
                "Authorization": "Bearer " + self._settings.sf_api_key,
                "Content-Type": content_type,
                "Accept": "application/json",
            },
            method="POST",
        )
        # 实测这个端点会偶发 5xx（同一段音频一次 500 一次 200），所以对 5xx
        # 只重试一次；超时不重试，避免把 120s 的等待翻倍。
        last_error = None
        for attempt in range(2):
            try:
                with urllib.request.urlopen(request, timeout=self._settings.asr_timeout) as response:
                    raw = response.read().decode("utf-8", "replace")
                last_error = None
                break
            except urllib.error.HTTPError as exc:
                detail = ""
                try:
                    detail = exc.read().decode("utf-8", "replace")[:300]
                except Exception:
                    pass
                last_error = ASRFailed("SiliconFlow HTTP %s: %s" % (exc.code, detail))
                if exc.code >= 500 and attempt == 0:
                    continue
                raise last_error
            except (socket.timeout, TimeoutError):
                raise ASRFailed("SiliconFlow 识别超时")
            except urllib.error.URLError as exc:
                if isinstance(exc.reason, (socket.timeout, TimeoutError)):
                    raise ASRFailed("SiliconFlow 识别超时")
                last_error = ASRFailed("SiliconFlow 连接失败: %s" % exc.reason)
                if attempt == 0:
                    continue
                raise last_error
        if last_error is not None:
            raise last_error

        try:
            payload = json.loads(raw)
        except ValueError:
            raise ASRFailed("SiliconFlow 返回的不是 JSON")
        text = (payload.get("text") or "").strip()
        text = _CONTROL_TOKEN.sub("", text).strip()
        if not text:
            raise ASREmpty("SenseVoice 没有识别到语音")
        return text

    def _sf_endpoint(self) -> str:
        base = self._settings.sf_base_url.rstrip("/")
        if base.endswith("/v1"):
            return base + "/audio/transcriptions"
        return base + "/v1/audio/transcriptions"


def _pcm_to_wav(pcm: bytes, rate: int = 16000) -> bytes:
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as writer:
        writer.setnchannels(1)
        writer.setsampwidth(2)
        writer.setframerate(rate)
        writer.writeframes(pcm)
    return buffer.getvalue()


def _write_temp_wav(pcm: bytes) -> str:
    handle, path = tempfile.mkstemp(suffix=".wav", prefix="harness_asr_")
    try:
        os.write(handle, _pcm_to_wav(pcm))
    finally:
        os.close(handle)
    return path


def _multipart(fields, files):
    boundary = "----harness" + os.urandom(8).hex()
    chunks = []
    for name, value in fields:
        chunks.append(
            ("--%s\r\nContent-Disposition: form-data; name=\"%s\"\r\n\r\n" % (boundary, name)).encode()
        )
        chunks.append(str(value).encode())
        chunks.append(b"\r\n")
    for name, filename, content_type, payload in files:
        chunks.append(
            (
                "--%s\r\nContent-Disposition: form-data; name=\"%s\"; filename=\"%s\"\r\n"
                "Content-Type: %s\r\n\r\n" % (boundary, name, filename, content_type)
            ).encode()
        )
        chunks.append(payload)
        chunks.append(b"\r\n")
    chunks.append(("--%s--\r\n" % boundary).encode())
    return b"".join(chunks), "multipart/form-data; boundary=" + boundary
