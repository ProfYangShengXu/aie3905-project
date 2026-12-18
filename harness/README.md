# 《倒影》提问模型 sidecar（模块 B + C）

纯标准库（`http.server` + `urllib` + `wave`/`array`/`struct`）。契约见上级目录
`harness-api.md`，**字段名一个都没改**。不依赖 numpy / librosa / torch。

## 启动

```bash
cd 倒影-展示站
python3 -m harness.server --port 8790
# 或：sh harness/run.sh --port 8790
```

> 本机 WSL 的 PATH 里**没有 `python`**（只有 `python3` 3.12.3），所以契约里的
> `python -m harness.server` 原样执行会 `command not found`。等价命令是上面的
> `python3 -m ...`；`run.sh` 就是为此准备的。要恢复字面命令，需要建一个系统级
> 软链（`ln -s $(command -v python3) /usr/local/bin/python`）——那属于系统目录
> 改动，未擅自执行。

依赖：DeepSeek API key（`DEEPSEEK_API_KEY` 或 `secrets/deepseek.env`）。
key 缺失时 `/health` 报 `degraded`，`/ask` 返回 503，**不会**返回 200 + 空 question。

## 接口

### `GET /health`

```json
{"ok": true, "asr": "sensevoice|whisper|none", "model": "deepseek-chat", "degraded": []}
```

`degraded` 里只会出现具名原因：`asr_unavailable`、`deepseek_api_key_missing`。
`ok = (degraded 为空)`。

### `POST /ask`

请求：`{"session_id": "demo-1", "text": "...", "audio_b64": "<可选>"}`

- `text` 与 `audio_b64` 至少给一个；两个都给时**以音频识别结果为准**，`text` 忽略。
- 没有 `audio_b64` 时 `features` 全 0（`energy_curve` 仍是 16 个 0，不是 `[]`）。

响应：

```json
{"question": "……？", "heard": "……", "features": {...}, "violations": [], "model": "deepseek-chat"}
```

`features`：`rms` 0..1、`syllable_rate` 每秒音节数（0..12）、`pause_ratio` 0..1、
`duration_s` 秒、`energy_curve` 16 个 0..1（契约要求 8~32）。

`violations` 固定枚举，空数组表示通过：

| 值 | 含义 |
|---|---|
| `explains` | 命中解释/建议/因果词（`你应该` `建议你` `因为` `总之` `希望能帮到你`） |
| `not_a_question` | 不以 `?` 或 `？` 结尾 |

错误体统一为 `{"error": "...", "where": "...", "hint": "..."}`，状态码只用
400 / 503 / 500（另有 404 路由不存在、204 预检）。**任何情况下不返回 200 + 空 question。**

## 只提问的硬约束（模块 B）

`harness/prompts.py` 写死 8 组「只问不答」示范 + 系统约束（不联网拉取）。
每轮模型输出后过一次后置校验；命中任一条就带纠错提示**重写一次**；两次都不过
则 `violations` 非空，但仍返回最后一次结果（契约）。

自检里有两条断言保证这套东西不是摆设：
1. 8 组示范**自身**必须全部通过校验（示范里出现违规词 = 自己拆自己的台）；
2. `HARNESS_FAKE_REPLY` 故障注入让模型返回解释性文本 → 响应 `violations` 必须非空。

## 声音特征（模块 C）

16 kHz 单声道 16 bit PCM，20 ms 帧 / 10 ms 帧移：

- `rms`：全局 RMS ÷ 32768（16 bit 满量程）。
- 能量门：`max(0.95 分位能量 × 0.12, 0.004)`，避免整体偏轻的录音被整段判静音。
- `syllable_rate`：能量包络上的**音节核**（局部峰，间隔 ≥150 ms），帧级过零率
  高于 7000/s 的宽带噪声帧被剔除；分母用总时长。这是 de Jong & Wempe (2009)
  音节核方法的纯 Python 移植，不是「过零数 ÷ 2」那种民间公式。
- `pause_ratio`：低于能量门的帧占比。
- `energy_curve`：均分 16 段，每段 RMS。

WAV 解码是手写 RIFF 解析（比 stdlib `wave` 更能吃 `WAVE_FORMAT_EXTENSIBLE`、
24 bit、float32、双声道、44.1k）。非 16k/单声道会**自动转换**而不是 400；
垃圾字节流一定报 400，不会静默成空音频。

## ASR

优先级：`faster-whisper`（本机装了就用）→ SiliconFlow HTTP（SenseVoice）→ 都没有则
`/health` 报 `asr_unavailable`，音频 `/ask` 返回 503，**不编造 heard**。

- `asr` 字段如实反映**运行期实际会走的分支**：装了 whisper 但本地没模型、又有 HTTP
  后端时，报 `sensevoice`（否则每次音频都白失败一次）。
- 有 HTTP 后端可退时，whisper 只认本地缓存（`local_files_only`），不会为一句话在
  现场下载 460 MB 模型。
- SenseVoice 返回的 `<|zh|><|NEUTRAL|>` 控制标记会被清掉。

## 会话记忆

同一 `session_id` 保留最近 **6 轮**（一问一答算一轮）；全进程最多 256 条会话，
LRU 淘汰；空闲 1 小时过期。重写不额外算一轮；`heard` 只放本轮文本。

## 配置（环境变量）

| 变量 | 默认 | 说明 |
|---|---|---|
| `DEEPSEEK_API_KEY` | — | 也可放在 `secrets/deepseek.env`（`DEEPSEEK_API_KEY=`） |
| `DEEPSEEK_BASE_URL` | `https://api.deepseek.com` | |
| `DEEPSEEK_MODEL` | `deepseek-chat` | 契约值。实测该名字仍被服务端接受（回落 `deepseek-flash`） |
| `DEEPSEEK_ENV_FILE` | — | 设置后**只**读这个文件（自测用 `/dev/null` 模拟拔 key） |
| `SILICONFLOW_API_KEY` | — | 也可放 `~/.sf_key` / `secrets/siliconflow.env` |
| `ASR` | `auto` | `auto` / `whisper` / `sensevoice` / `none` |
| `WHISPER_MODEL` | `small` | faster-whisper 模型规格 |
| `MAX_AUDIO_SECONDS` | `120` | 超长音频 400 |
| `HARNESS_REWRITE` | `on` | 设 `off` 关闭重写（只报不修），用于观测校验 |
| `HARNESS_FAKE_REPLY` | — | **仅自测**：固定模型回复，确定性验证校验链路 |

key 查找顺序：环境变量 → 显式 `*_ENV_FILE` → 项目 `secrets/` → `~/.sf_key`
→ 本机 `~/AppData/Local/hermes/secrets/`。**只读进内存，不打印、不写日志、不复制。**

## 请求模型

`POST https://api.deepseek.com/chat/completions`，body 顶层恒定带
`"thinking": {"type": "disabled"}`（本机开思考会拿回空 content）。空 content 一律
按失败处理（503 `model_empty`），绝不落到 200 + 空问题。

## 自测

```bash
cd 倒影-展示站
python3 harness/selfcheck.py
```

会依次启动 4 个临时服务（主服务 / 故障注入 / 无 key / 无 ASR），跑完自动关掉，
打印**原始响应**。覆盖契约 5 项验收 + 23 项边界（WAV 各格式、CORS 预检、
6 路并发、会话条数上限、垃圾输入）。

## 已知限制（如实说）

- 本机未安装 `faster-whisper`，所以当前 `asr=sensevoice`。装了它也不会自动下载
  模型（见上）；`WHISPER_MODEL=base` + 先手动下载可切换。
- `/health` 契约只有 4 个字段，没有 `last_error`。故障定位靠服务端 stderr 的
  一行结构化日志（`POST /ask -> 503 error=... 0.012s`）与错误体里的 `where`。
- 没有流式输出、没有鉴权（只绑 127.0.0.1，按契约）。
