"""HTTP 服务：GET /health + POST /ask。

启动：python3 -m harness.server --port 8790
（本机 PATH 里没有 `python`，只有 `python3`；详见 README。）

状态码纪律：400 参数错 / 503 依赖缺失 / 500 内部错。
任何情况下不返回 200 + 空 question。
"""

from __future__ import annotations

import argparse
import json
import sys
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# 允许 `python3 harness/server.py` 直接跑（不经过 -m）
if __package__ in (None, ""):
    import os

    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from harness import audio, config, features, llm, prompts
from harness import validate as validator
from harness.asr import ASREmpty, ASREngine, ASRFailed, ASRUnavailable
from harness.session import SessionStore

MAX_BODY_BYTES = 32 * 1024 * 1024  # base64 后的上限（≈24 MB wav）
MAX_AUDIO_B64 = 24 * 1024 * 1024
MAX_TEXT_CHARS = 4000


class ApiError(Exception):
    def __init__(self, status: int, error: str, where: str, hint: str = ""):
        super().__init__(error)
        self.status = status
        self.error = error
        self.where = where
        self.hint = hint

    def payload(self) -> dict:
        body = {"error": self.error, "where": self.where}
        if self.hint:
            body["hint"] = self.hint
        return body


class App:
    """把依赖（配置 / ASR / 模型 / 会话）收在一处，方便自测注入。"""

    def __init__(self):
        self.settings = config.get_settings()
        self.asr = ASREngine(self.settings)
        self.llm = llm.DeepSeekClient(self.settings)
        self.sessions = SessionStore()

    def health(self) -> dict:
        degraded = []
        backend = self.asr.name
        if backend == "none":
            degraded.append("asr_unavailable")
        if not self.llm.available():
            degraded.append("deepseek_api_key_missing")
        return {
            "ok": len(degraded) == 0,
            "asr": backend,
            "model": self.settings.model,
            "degraded": degraded,
        }

    def ask(self, body) -> dict:
        if not isinstance(body, dict):
            raise ApiError(400, "bad_request", "request", "请求体必须是 JSON 对象")

        session_id = body.get("session_id")
        if session_id is not None and not isinstance(session_id, str):
            raise ApiError(400, "bad_request", "session_id", "session_id 必须是字符串")
        session_id = (session_id or "")[:200]

        text = body.get("text")
        audio_b64 = body.get("audio_b64")
        if text is not None and not isinstance(text, str):
            raise ApiError(400, "bad_request", "text", "text 必须是字符串")
        if audio_b64 is not None and not isinstance(audio_b64, str):
            raise ApiError(400, "bad_request", "audio_b64", "audio_b64 必须是字符串")

        text = (text or "").strip()
        audio_b64 = audio_b64 or ""

        if not text and not audio_b64:
            raise ApiError(400, "missing_input", "request", "text 与 audio_b64 至少给一个")
        # 有音频时 text 按契约被忽略，长度上限只管纯文本路径
        if not audio_b64 and len(text) > MAX_TEXT_CHARS:
            raise ApiError(400, "text_too_long", "text", "文本超过 %d 字" % MAX_TEXT_CHARS)
        if len(audio_b64) > MAX_AUDIO_B64:
            raise ApiError(400, "payload_too_large", "audio_b64", "音频过大（base64 上限 24MB）")

        # 先确认模型可用：没 key 时不必白跑一次 ASR，也绝不编造 heard。
        if not self.llm.available():
            raise ApiError(
                503, "deepseek_unavailable", "llm",
                "设置 DEEPSEEK_API_KEY（或 secrets/deepseek.env）",
            )

        heard = text
        extracted = features.zeros()

        if audio_b64:
            # 两个都给时以音频为准，text 忽略（契约写死）
            try:
                pcm = audio.decode_audio_b64(audio_b64)
            except audio.AudioError as exc:
                raise ApiError(400, "bad_audio", "audio_decode", str(exc))
            extracted = features.extract(pcm)
            backend = self.asr.name
            if backend == "none":
                raise ApiError(
                    503, "asr_unavailable", "audio_decode",
                    "装 faster-whisper 或设置 ASR=none",
                )
            try:
                heard = self.asr.transcribe(pcm).strip()
            except ASREmpty:
                raise ApiError(400, "asr_empty", "asr", "音频里没有识别到语音，请重新说一句")
            except ASRUnavailable:
                raise ApiError(
                    503, "asr_unavailable", "audio_decode",
                    "装 faster-whisper 或设置 ASR=none",
                )
            except ASRFailed as exc:
                raise ApiError(503, "asr_failed", "asr", str(exc))
            if not heard:
                raise ApiError(400, "asr_empty", "asr", "音频里没有识别到语音，请重新说一句")
        else:
            if not text:
                raise ApiError(400, "missing_input", "request", "text 与 audio_b64 至少给一个")

        history = self.sessions.history(session_id)
        messages = prompts.build_messages(history, heard)

        question = self._ask_model(messages)
        violations = validator.validate(question)

        if violations and self.settings.rewrite_enabled:
            rewrite_messages = list(messages)
            rewrite_messages.append({"role": "assistant", "content": question})
            rewrite_messages.append({
                "role": "user",
                "content": prompts.REWRITE_TEMPLATE.format(reasons=validator.reasons_for(violations)),
            })
            rewritten = None
            try:
                rewritten = self._ask_model(rewrite_messages, allow_empty=True)
            except ApiError:
                # 重写失败不能把第一次的结果也弄丢：退回第一次 + violations
                rewritten = None
            if rewritten is not None:
                # 契约：仍返回最后一次结果
                question = rewritten
                violations = validator.validate(question)

        if not question:
            raise ApiError(503, "model_empty", "llm", "模型返回空内容；确认 thinking 已关闭")

        if session_id:
            self.sessions.record(session_id, heard, question)

        return {
            "question": question,
            "heard": heard,
            "features": extracted,
            "violations": violations,
            "model": self.settings.model,
        }

    def _ask_model(self, messages, allow_empty: bool = False):
        if self.settings.fake_reply:  # 仅自测故障注入
            return self.settings.fake_reply
        try:
            return self.llm.chat(messages)
        except llm.LLMEmpty:
            if allow_empty:
                return None
            raise ApiError(503, "model_empty", "llm", "模型返回空内容；确认 thinking 已关闭")
        except llm.LLMTimeout:
            raise ApiError(503, "model_timeout", "llm", "DeepSeek 超时")
        except llm.LLMUnavailable as exc:
            raise ApiError(503, "deepseek_unavailable", "llm", str(exc))


class Handler(BaseHTTPRequestHandler):
    server_version = "ReflectionHarness/1.0"
    protocol_version = "HTTP/1.1"

    @property
    def app(self) -> App:
        return self.server.app

    def log_message(self, fmt, *args):  # 不打印请求体/凭据，只留一行摘要
        sys.stderr.write("[harness] %s - %s\n" % (self.address_string(), fmt % args))

    def _cors_headers(self) -> None:
        # 站点和 sidecar 不同端口 ⇒ 浏览器会先发 OPTIONS 预检。没有这些头，
        # 前端只会看到被浏览器拦掉的请求（而不是我们的 JSON 错误）。
        origin = self.headers.get("Origin")
        self.send_header("Access-Control-Allow-Origin", origin or "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Max-Age", "600")
        self.send_header("Vary", "Origin")

    def _send_json(self, status: int, payload: dict) -> None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self._cors_headers()
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _read_body(self) -> bytes:
        if self.headers.get("Transfer-Encoding"):
            raise ApiError(400, "chunked_not_supported", "request", "请用 Content-Length 发送定长请求体")
        length = self.headers.get("Content-Length")
        if length is None:
            raise ApiError(400, "missing_content_length", "request", "缺少 Content-Length")
        try:
            length = int(length)
        except ValueError:
            raise ApiError(400, "bad_content_length", "request", "Content-Length 不是整数")
        if length < 0:
            raise ApiError(400, "bad_content_length", "request", "Content-Length 为负")
        if length > MAX_BODY_BYTES:
            raise ApiError(400, "payload_too_large", "request", "请求体超过 32MB")
        chunks = []
        remaining = length
        while remaining > 0:
            chunk = self.rfile.read(min(remaining, 65536))
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        return b"".join(chunks)

    def do_OPTIONS(self):
        # 浏览器预检。没有它，前端只会看到「被 CORS 拦掉」，拿不到任何 JSON 错误。
        self.send_response(204)
        self.send_header("Content-Length", "0")
        self._cors_headers()
        self.end_headers()

    def do_GET(self):
        route = self.path.split("?")[0]
        try:
            if route in ("/health", "/healthz"):
                self._send_json(200, self.app.health())
            elif route == "/":
                self._send_json(200, {
                    "name": "倒影 提问模型 sidecar",
                    "endpoints": ["GET /health", "POST /ask"],
                    "start": "python3 -m harness.server --port 8790",
                })
            else:
                self._send_json(404, {"error": "not_found", "where": "route", "hint": route})
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception:
            traceback.print_exc()
            try:
                self._send_json(500, {"error": "internal_error", "where": "server", "hint": ""})
            except Exception:
                pass

    def do_POST(self):
        started = time.monotonic()
        route = self.path.split("?")[0]
        status = 500
        code = ""
        try:
            body = self._read_body()
            if route == "/ask":
                try:
                    payload = json.loads(body.decode("utf-8"))
                except (UnicodeDecodeError, ValueError):
                    raise ApiError(400, "bad_json", "request", "请求体不是合法 JSON")
                result = self.app.ask(payload)
                status = 200
                self._send_json(200, result)
            else:
                raise ApiError(404, "not_found", "route", route)
        except ApiError as exc:
            status, code = exc.status, exc.error
            self._send_json(exc.status, exc.payload())
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception:
            traceback.print_exc()
            try:
                self._send_json(500, {"error": "internal_error", "where": "server", "hint": ""})
            except (BrokenPipeError, ConnectionResetError):
                pass
        finally:
            suffix = (" error=%s" % code) if code else ""
            sys.stderr.write(
                "[harness] POST %s -> %d%s %.3fs\n"
                % (route, status, suffix, time.monotonic() - started)
            )


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 64

    def __init__(self, address, handler, app: App):
        self.app = app
        super().__init__(address, handler)


def build_server(host: str, port: int, app: App = None) -> Server:
    return Server((host, port), Handler, app or App())


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="《倒影》提问模型 sidecar")
    parser.add_argument("--port", type=int, default=8790)
    parser.add_argument("--host", default="127.0.0.1")
    args = parser.parse_args(argv)

    try:
        server = build_server(args.host, args.port)
    except OSError as exc:
        sys.stderr.write(
            "[harness] 无法监听 %s:%d：%s（端口被占用？换个 --port）\n" % (args.host, args.port, exc)
        )
        return 2
    health = server.app.health()
    sys.stderr.write(
        "[harness] listening on http://%s:%d  asr=%s model=%s degraded=%s\n"
        % (args.host, args.port, health["asr"], health["model"], health["degraded"] or "[]")
    )
    try:
        server.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
