"""运行期配置：API key / base_url / ASR 后端的选择。

安全纪律：本模块只把凭据读进内存，绝不打印、绝不写日志、绝不写回文件。
诊断接口只暴露「有没有」和「键名」，不暴露值。

key 的读取顺序（两边一致）：
  1. 进程环境变量
  2. 显式的 *_ENV_FILE（一旦设置就只读它，用于自测里模拟「拔掉 key」）
  3. 项目 secrets/*.env
  4. ~/.sf_key（SiliconFlow）
  5. 本机 ~/AppData/Local/hermes/secrets/*.env（只读，不复制）
"""

from __future__ import annotations

import os
import threading
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent

# 本机凭据目录（只读，不复制）。没有这个目录的机器上会被跳过。
# 同一台机器在 WSL 与 Windows Python 下看到的路径不同：写死一种，
# 另一种环境下就会「找不到 key」而报 degraded。
_MACHINE_SECRETS_CANDIDATES = [
    Path.home() / "AppData" / "Local" / "hermes" / "secrets",
    Path.home() / ".config" / "hermes" / "secrets",
]
_MACHINE_SECRETS = next(
    (c for c in _MACHINE_SECRETS_CANDIDATES if c.is_dir()),
    _MACHINE_SECRETS_CANDIDATES[0],
)

MODEL_DEFAULT = "deepseek-chat"
DEEPSEEK_BASE_DEFAULT = "https://api.deepseek.com"
SILICONFLOW_BASE_DEFAULT = "https://api.siliconflow.cn"
SENSEVOICE_MODEL = "FunAudioLLM/SenseVoiceSmall"


def parse_env_text(text: str) -> dict:
    """把 KEY=VALUE 文本解析成 dict。支持 export 前缀、引号、注释行。"""
    cfg = {}
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        if key.startswith("export "):
            key = key[len("export "):].strip()
        if not key:
            continue
        cfg[key] = value.strip().strip('"').strip("'")
    return cfg


def _read_file(path) -> dict:
    try:
        return parse_env_text(Path(path).read_text(encoding="utf-8", errors="replace"))
    except OSError:
        return {}


def _first_file(paths):
    for path in paths:
        if not path:
            continue
        p = Path(path)
        if p.is_file():
            return p
    return None


def _deepseek_env_file():
    explicit = os.environ.get("DEEPSEEK_ENV_FILE")
    if explicit is not None:
        # 显式指定时不再回退：自测把这里指向 /dev/null 来模拟无 key。
        return Path(explicit)
    return _first_file([
        PROJECT_ROOT / "secrets" / "deepseek.env",
        PROJECT_ROOT / "harness" / "secrets" / "deepseek.env",
        Path.home() / ".config" / "deepseek" / "deepseek.env",
        _MACHINE_SECRETS / "deepseek.env",
    ])


def _siliconflow_env_file():
    explicit = os.environ.get("SILICONFLOW_ENV_FILE")
    if explicit is not None:
        return Path(explicit)
    return _first_file([
        PROJECT_ROOT / "secrets" / "siliconflow.env",
        PROJECT_ROOT / "harness" / "secrets" / "siliconflow.env",
        Path.home() / ".sf_key",
        _MACHINE_SECRETS / "siliconflow.env",
    ])


def _sf_key_from_file(path: Path) -> str:
    """~/.sf_key 可能是一行裸 key，也可能是 KEY=VALUE 形式。"""
    cfg = _read_file(path)
    for name in ("SILICONFLOW_API_KEY", "SF_KEY", "API_KEY"):
        if cfg.get(name):
            return cfg[name]
    try:
        text = path.read_text(encoding="utf-8", errors="replace").strip()
    except OSError:
        return ""
    if "=" not in text and "\n" not in text and 8 <= len(text) <= 200:
        return text
    return ""


class Settings:
    """一次进程启动内固定的配置。构造时只读文件，不发起任何网络请求。"""

    def __init__(self):
        # ---- DeepSeek ----
        file_cfg = {}
        f = _deepseek_env_file()
        if f is not None:
            file_cfg = _read_file(f)
        self.deepseek_api_key = (os.environ.get("DEEPSEEK_API_KEY") or file_cfg.get("DEEPSEEK_API_KEY", "")).strip()
        self.deepseek_base_url = (
            os.environ.get("DEEPSEEK_BASE_URL")
            or file_cfg.get("DEEPSEEK_BASE_URL")
            or DEEPSEEK_BASE_DEFAULT
        ).strip().rstrip("/")
        self.model = (os.environ.get("DEEPSEEK_MODEL") or MODEL_DEFAULT).strip()

        # ---- SiliconFlow / ASR ----
        sf_file = _siliconflow_env_file()
        sf_cfg = {}
        sf_raw = ""
        if sf_file is not None:
            sf_cfg = _read_file(sf_file)
            sf_raw = _sf_key_from_file(sf_file)
        self.sf_api_key = (
            os.environ.get("SILICONFLOW_API_KEY")
            or os.environ.get("SF_API_KEY")
            or sf_cfg.get("SILICONFLOW_API_KEY", "")
            or sf_raw
        ).strip()
        self.sf_base_url = (
            os.environ.get("SILICONFLOW_BASE_URL")
            or sf_cfg.get("SILICONFLOW_BASE_URL")
            or SILICONFLOW_BASE_DEFAULT
        ).strip().rstrip("/")
        self.sf_model = (os.environ.get("SILICONFLOW_ASR_MODEL") or SENSEVOICE_MODEL).strip()

        # ASR 后端：auto（默认，whisper 优先）/ whisper / sensevoice / none
        self.asr_mode = (os.environ.get("ASR") or "auto").strip().lower()

        # 自测开关：关掉重写以验证后置校验确实会响。默认开启。
        self.rewrite_enabled = (os.environ.get("HARNESS_REWRITE") or "on").strip().lower() not in (
            "off", "0", "false", "no",
        )
        # 自测用的故障注入：把模型回复固定成指定文本，用来确定性地验证
        # 「后置校验 + 重写 + violations 非空」这条链路。生产环境不要设置。
        self.fake_reply = (os.environ.get("HARNESS_FAKE_REPLY") or "").strip()

        self.deepseek_timeout = float(os.environ.get("DEEPSEEK_TIMEOUT", "60"))
        self.asr_timeout = float(os.environ.get("ASR_TIMEOUT", "120"))
        self.max_audio_seconds = float(os.environ.get("MAX_AUDIO_SECONDS", "120"))

    # 只报存在性，绝不返回值
    def deepseek_configured(self) -> bool:
        return bool(self.deepseek_api_key)

    def siliconflow_configured(self) -> bool:
        return bool(self.sf_api_key)


_lock = threading.Lock()
_settings = None


def get_settings() -> Settings:
    global _settings
    if _settings is None:
        with _lock:
            if _settings is None:
                _settings = Settings()
    return _settings


def reset_settings() -> None:
    """仅供自测：丢掉缓存，重新读环境。"""
    global _settings
    with _lock:
        _settings = None
