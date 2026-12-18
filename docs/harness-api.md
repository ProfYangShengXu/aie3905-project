# 接口契约：提问模型 sidecar（模块 B + C）

> 站点与模型服务是两个进程，靠这份契约对接。**两边都按这份文件实现，不许各自加字段名。**

## 端口与启动

```
端口   8790（127.0.0.1）
启动   python -m harness.server --port 8790
依赖   DeepSeek API key 从环境变量 DEEPSEEK_API_KEY 读；缺失则 /health 报 degraded，不许静默
```

## GET /health

```json
{"ok": true, "asr": "sensevoice|whisper|none", "model": "deepseek-chat", "degraded": []}
```

## POST /ask

请求：

```json
{
  "session_id": "demo-1",
  "text": "今天有点累，但还想试试这个",
  "audio_b64": "<可选，wav 16k 单声道>"
}
```

- `text` 与 `audio_b64` **至少给一个**；两个都给时，以 `audio_b64` 的识别结果为准，`text` 忽略。
- 没有 `audio_b64` 时 `features` 全为 0，前端据此把环收起来。

响应：

```json
{
  "question": "你说累——是身体累，还是不想再回答问题的那种累？",
  "heard": "今天有点累，但还想试试这个",
  "features": {
    "rms": 0.18,
    "syllable_rate": 4.6,
    "pause_ratio": 0.22,
    "duration_s": 3.4,
    "energy_curve": [0.1, 0.3, 0.2]
  },
  "violations": [],
  "model": "deepseek-chat"
}
```

字段纪律：

```
question     必须以问号结尾；不满足则服务端重写一次，仍不满足就返回 violations:["not_a_question"]
heard        实际送进模型的文本（ASR 结果或原始 text）
features.rms 0..1；syllable_rate 每秒音节数；pause_ratio 0..1；energy_curve 8~32 个点，0..1
violations   违规类型数组，空数组表示通过
```

## 错误

```json
{"error": "asr_unavailable", "where": "audio_decode", "hint": "装 faster-whisper 或设置 ASR=none"}
```

HTTP 状态：400 参数错、503 依赖缺失、500 内部错。**任何情况下不许返回 200 + 空 question。**

## 只提问的约束（模块 B 的核心）

服务端在调用模型后必须做一次**后置校验**：

```
含 "你应该" "建议你" "因为" "总之" "希望能帮到你" ⇒ 判为解释性输出
不以 "?" 或 "？" 结尾                                   ⇒ 判为不是提问
命中任一条 ⇒ 带纠错提示重写一次；两次都不过 ⇒ violations 非空，但仍返回最后一次结果
```

few-shot：内置 8 组「只问不答」示范，写死在 `harness/prompts.py`，不许从网络拉。
