"""DeepSeek 客户端（纯标准库 urllib）。

关键点（本机实测）：请求体里必须带 {"thinking": {"type": "disabled"}}——
开着思考时这台机器会拿回空 content，所以这里恒定关闭思考，
并且把「空 content」当成失败抛出去，绝不让它变成 200 + 空问题。
"""

from __future__ import annotations

import json
import socket
import urllib.error
import urllib.request


class LLMError(Exception):
    """模型调用失败。status_hint 给 server 选 HTTP 状态码。"""


class LLMUnavailable(LLMError):
    """没配 key / 连不上。"""


class LLMEmpty(LLMError):
    """模型返回了空 content（思考没关干净、被截断等）。"""


class LLMTimeout(LLMError):
    pass


class DeepSeekClient:
    def __init__(self, settings):
        self._settings = settings

    def available(self) -> bool:
        return self._settings.deepseek_configured()

    def chat(self, messages, max_tokens: int = 120, temperature: float = 1.0) -> str:
        if not self.available():
            raise LLMUnavailable("DEEPSEEK_API_KEY 未配置")

        body = {
            "model": self._settings.model,
            "messages": messages,
            "max_tokens": max_tokens,
            "temperature": temperature,
            "stream": False,
            # 本机开思考会返回空 content —— 契约要求恒定关闭
            "thinking": {"type": "disabled"},
        }
        url = self._settings.deepseek_base_url + "/chat/completions"
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        request = urllib.request.Request(
            url,
            data=data,
            headers={
                "Authorization": "Bearer " + self._settings.deepseek_api_key,
                "Content-Type": "application/json",
                "Accept": "application/json",
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=self._settings.deepseek_timeout) as response:
                raw = response.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as exc:
            detail = ""
            try:
                detail = exc.read().decode("utf-8", "replace")[:300]
            except Exception:
                pass
            raise LLMUnavailable("DeepSeek HTTP %s: %s" % (exc.code, detail))
        except (socket.timeout, TimeoutError):
            raise LLMTimeout("DeepSeek 请求超时")
        except urllib.error.URLError as exc:
            if isinstance(exc.reason, (socket.timeout, TimeoutError)):
                raise LLMTimeout("DeepSeek 请求超时")
            raise LLMUnavailable("DeepSeek 连接失败: %s" % exc.reason)

        try:
            payload = json.loads(raw)
        except ValueError:
            raise LLMUnavailable("DeepSeek 返回的不是 JSON")

        choices = payload.get("choices") or []
        if not choices:
            raise LLMEmpty("DeepSeek 响应里没有 choices")
        message = choices[0].get("message") or {}
        content = message.get("content") or ""
        if not content.strip():
            finish = choices[0].get("finish_reason")
            raise LLMEmpty("DeepSeek 返回空 content（finish_reason=%s）" % finish)
        return content.strip()
