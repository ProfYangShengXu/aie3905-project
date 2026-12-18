#!/usr/bin/env python3
"""自测：把契约里的验收项真跑一遍，直接打印原始响应。

用法（在 `倒影-展示站` 目录下）：
    python3 harness/selfcheck.py

覆盖：
  1 POST /ask 纯文本 → 以问号结尾的问题
  2 故意让它解释 → violations 非空（含确定性故障注入 + 自然诱导两路）
  3 合成 wav（正弦+静音）→ features 各字段合理
  4 拔掉 key → /health degraded，/ask 503，不返回 200 空问题
  5 同一 session 连续两次 → 第二次引用第一次
  另加：unit 校验（后置校验词表、few-shot 自洽、WAV 解码边界）

退出码 0 = 全通过。
"""

from __future__ import annotations

import array
import base64
import concurrent.futures
import json
import math
import os
import socket
import struct
import subprocess
import sys
import tempfile
import time
import traceback
import urllib.error
import urllib.request
import wave
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

PORT_MAIN = int(os.environ.get("SELFCHECK_PORT", "8790"))
PORT_FORCED = PORT_MAIN + 1
PORT_KEYLESS = PORT_MAIN + 2
PORT_NOASR = PORT_MAIN + 3

RESULTS = []  # (name, ok, detail)


def banner(title):
    print("\n" + "=" * 78)
    print(title)
    print("=" * 78)


def check(name, ok, detail=""):
    RESULTS.append((name, bool(ok), detail))
    print(("  PASS  " if ok else "  FAIL  ") + name + (("  <- " + detail) if detail else ""))
    return ok


def dump(obj):
    print(json.dumps(obj, ensure_ascii=False, indent=2))


# ---------------------------------------------------------------- HTTP helper
def http_json(port, method, path, payload=None, timeout=180):
    url = "http://127.0.0.1:%d%s" % (port, path)
    data = None
    headers = {"Accept": "application/json"}
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.status, json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", "replace")
        try:
            return exc.code, json.loads(raw)
        except ValueError:
            return exc.code, {"_raw": raw}


def http_raw(port, method, path, origin=None, timeout=30):
    url = "http://127.0.0.1:%d%s" % (port, path)
    headers = {}
    if origin:
        headers["Origin"] = origin
    request = urllib.request.Request(url, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.status, dict(response.headers), response.read()
    except urllib.error.HTTPError as exc:
        return exc.code, dict(exc.headers), exc.read()


def port_open(port):
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=0.2):
            return True
    except OSError:
        return False


def start_server(port, overrides=None, name="server"):
    env = os.environ.copy()
    env.update(overrides or {})
    env["PYTHONUNBUFFERED"] = "1"
    log_dir = Path(tempfile.gettempdir()) / "harness_selfcheck"
    log_dir.mkdir(parents=True, exist_ok=True)
    log_path = log_dir / ("%s_%d.log" % (name, port))
    log_file = open(log_path, "w", encoding="utf-8")
    proc = subprocess.Popen(
        [sys.executable, "-m", "harness.server", "--port", str(port)],
        cwd=str(ROOT),
        env=env,
        stdout=log_file,
        stderr=subprocess.STDOUT,
    )
    deadline = time.time() + 30
    while time.time() < deadline:
        if proc.poll() is not None:
            log_file.flush()
            print("  server 启动失败，日志 %s:" % log_path)
            print(log_path.read_text(encoding="utf-8", errors="replace")[-2000:])
            raise SystemExit("无法启动 %s（端口 %d）" % (name, port))
        if port_open(port):
            time.sleep(0.15)
            return proc, log_file, log_path
        time.sleep(0.1)
    raise SystemExit("等待 %s 端口 %d 超时，日志 %s" % (name, port, log_path))


def stop_server(proc, log_file):
    proc.terminate()
    try:
        proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        proc.kill()
    log_file.close()


# ---------------------------------------------------------------- 合成音频
SR = 16000


def synth_pcm(seconds=2.4, rate=SR):
    """两段 440Hz 正弦爆发 + 静音，模拟「说了两句、中间停顿」。"""
    samples = array.array("h")
    for i in range(int(rate * seconds)):
        t = i / rate
        phase = t % 0.6
        if phase < 0.35:
            env = math.sin(math.pi * phase / 0.35)
            value = 0.4 * env * math.sin(2 * math.pi * 440 * t)
            samples.append(int(max(-1.0, min(1.0, value)) * 32767))
        else:
            samples.append(0)
    return samples


def pcm_to_wav(pcm, rate=SR, channels=1, bits=16):
    buffer = __import__("io").BytesIO()
    with wave.open(buffer, "wb") as writer:
        writer.setnchannels(channels)
        writer.setsampwidth(bits // 8)
        writer.setframerate(rate)
        writer.writeframes(pcm.tobytes() if isinstance(pcm, array.array) else pcm)
    return buffer.getvalue()


def raw_wav(frames, rate, channels, bits, fmt_tag=1, extensible=False):
    """手搓 RIFF，用来测非 16-bit / EXTENSIBLE 等 wave 模块不友好的情况。"""
    block_align = channels * bits // 8
    byte_rate = rate * block_align
    if extensible:
        fmt = struct.pack("<HHIIHH", 0xFFFE, channels, rate, byte_rate, block_align, bits)
        fmt += struct.pack("<HHI", 22, bits, 0)
        fmt += struct.pack("<IHH", fmt_tag, 0, 0x0010) + b"\x80\x00\x00\xaa\x00\x38\x9b\x71"
    else:
        fmt = struct.pack("<HHIIHH", fmt_tag, channels, rate, byte_rate, block_align, bits)

    def chunk(cid, payload):
        body = cid + struct.pack("<I", len(payload)) + payload
        if len(payload) & 1:
            body += b"\x00"
        return body

    body = b"WAVE" + chunk(b"fmt ", fmt) + chunk(b"LIST", b"INFOISFT\x05\x00\x00\x00test\x00") + chunk(b"data", frames)
    return b"RIFF" + struct.pack("<I", len(body)) + body


# ---------------------------------------------------------------- unit 校验
def run_units():
    banner("UNIT 1/3：后置校验词表（validate）")
    from harness import prompts, validate

    cases = [
        ("你应该早点休息。", True),
        ("建议你换个方式试试？", True),
        ("因为你在害怕，所以你才不说。", True),
        ("总之，先睡一觉吧？", True),
        ("希望能帮到你。", True),
        ("你为什么这么问？", False),         # 「为什么」不含「因为」，是干净的问句
        ("你今天过得怎么样？", False),       # 干净的问题
        ("你今天过得怎么样", True),          # 缺问号
    ]
    for text, expect_violation in cases:
        violations = validate.validate(text)
        ok = bool(violations) == expect_violation
        print("  %-28r -> violations=%s" % (text, violations))
        check("validate(%r) 判定" % text, ok, "期望有违规=%s" % expect_violation)
    check("问题结尾判据接受「？」", validate.is_question("你好吗？"))
    check("问题结尾判据接受「?」", validate.is_question("你好吗?"))
    check("问题结尾判据剥掉尾引号", validate.is_question("“你好吗？”"))

    banner("UNIT 2/3：8 组 few-shot 必须自己先过校验（不能自相矛盾）")
    bad = []
    for message in prompts.FEW_SHOT:
        if message["role"] != "assistant":
            continue
        violations = validate.validate(message["content"])
        if violations:
            bad.append((message["content"], violations))
    print("  few-shot 助手条数 = %d，违规条数 = %d" % (
        sum(1 for m in prompts.FEW_SHOT if m["role"] == "assistant"), len(bad)))
    if bad:
        for content, violations in bad:
            print("    ! %r -> %s" % (content, violations))
    check("few-shot 示范自身全部通过校验", not bad)
    check("few-shot 恰好 8 组", sum(1 for m in prompts.FEW_SHOT if m["role"] == "assistant") == 8)

    banner("UNIT 3/3：WAV 解码边界（纯标准库解析器）")
    from harness import audio, features

    pcm16 = synth_pcm(1.0)
    # 1) 16k 单声道 16 bit
    decoded = audio.decode_wav(pcm_to_wav(pcm16))
    check("16k/单声道/16bit 解码", len(decoded) == len(pcm16) * 2,
          "样本数 %d" % (len(decoded) // 2))

    # 2) 双声道：左声道正弦、右声道静音 → 幅度减半
    inter = array.array("h")
    for value in pcm16:
        inter.append(value)
        inter.append(0)
    decoded = audio.decode_wav(pcm_to_wav(inter, channels=2))
    mono = array.array("h")
    mono.frombytes(decoded)
    rms_l = math.sqrt(sum(v * v for v in pcm16) / len(pcm16)) / 32768
    rms_m = math.sqrt(sum(v * v for v in mono) / len(mono)) / 32768
    check("双声道下混后幅度约减半", abs(rms_m - rms_l / 2) < 0.01,
          "左 %.4f -> 单声道 %.4f" % (rms_l, rms_m))

    # 3) 44.1k → 重采样到 16k
    pcm44 = synth_pcm(1.0, rate=44100)
    decoded = audio.decode_wav(pcm_to_wav(pcm44, rate=44100))
    expected = len(pcm44) * 16000 // 44100
    check("44.1k 重采样到 16k", abs(len(decoded) // 2 - expected) <= 2,
          "%d -> %d 样本（期望≈%d）" % (len(pcm44), len(decoded) // 2, expected))

    # 4) 8 bit 无符号
    frames = bytes((value >> 8) + 128 for value in pcm16)
    decoded = audio.decode_wav(raw_wav(frames, SR, 1, 8))
    check("8bit 无符号解码", len(decoded) == len(pcm16) * 2)

    # 5) 24 bit
    frames = b"".join(struct.pack("<i", value << 8)[0:3] for value in pcm16)
    decoded = audio.decode_wav(raw_wav(frames, SR, 1, 24))
    check("24bit 解码", len(decoded) == len(pcm16) * 2)

    # 6) 32bit int
    frames = b"".join(struct.pack("<i", value << 16) for value in pcm16)
    decoded = audio.decode_wav(raw_wav(frames, SR, 1, 32))
    check("32bit int 解码", len(decoded) == len(pcm16) * 2)

    # 7) WAVE_FORMAT_EXTENSIBLE（PCM 子格式）
    frames = pcm16.tobytes()
    decoded = audio.decode_wav(raw_wav(frames, SR, 1, 16, fmt_tag=1, extensible=True))
    check("WAVE_FORMAT_EXTENSIBLE 解码", len(decoded) == len(pcm16) * 2)

    # 8) float32
    frames = b"".join(struct.pack("<f", value / 32768.0) for value in pcm16[:2048])
    decoded = audio.decode_wav(raw_wav(frames, SR, 1, 32, fmt_tag=3))
    check("float32 解码", len(decoded) == 2048 * 2)

    # 9) 垃圾字节必须报错，不能静默
    for garbage in (b"not a wav at all", b"RIFF\x00\x00\x00\x00NOPE", b""):
        try:
            audio.decode_wav(garbage)
            raised = False
        except audio.AudioError:
            raised = True
        check("垃圾字节被拒 %r" % garbage[:12], raised)

    # 10) 静音 / 纯音的特征口径
    silence = features.extract(b"\x00\x00" * SR)
    print("  静音 features:", {k: v for k, v in silence.items() if k != "energy_curve"})
    check("静音 rms=0", silence["rms"] == 0)
    check("静音 pause_ratio=1", silence["pause_ratio"] == 1.0)

    tone = array.array("h", (int(0.4 * 32767 * math.sin(2 * math.pi * 440 * i / SR)) for i in range(SR)))
    tone_f = features.extract(tone.tobytes())
    check("纯音 rms≈0.283", abs(tone_f["rms"] - 0.283) < 0.01, "rms=%.4f" % tone_f["rms"])

    banner("UNIT 4/4：会话记忆上限（6 轮 / 256 会话 / TTL）")
    from harness.session import SessionStore

    store = SessionStore()
    for i in range(8):
        store.record("s1", "用户第%d句" % i, "问题第%d句？" % i)
    history = store.history("s1")
    print("  写入 8 轮后 history 长度 = %d：%s" % (len(history), history))
    check("同一 session 只保留最近 6 轮", len(history) == 6)
    check("保留的是最近的 6 轮", history[0][0] == "用户第2句" and history[-1][0] == "用户第7句")

    many = SessionStore()
    for i in range(300):
        many.record("sess-%d" % i, "u", "q？")
    check("会话数被上限拦住（<=256）", many.size() <= 256, "size=%d" % many.size())
    check("最老的会话被 LRU 淘汰", many.history("sess-0") == [])

    expiring = SessionStore(ttl=0.0)
    expiring.record("s2", "u", "q？")
    time.sleep(0.01)
    check("过期会话被清掉", expiring.history("s2") == [])


# ---------------------------------------------------------------- e2e
def free_port(start: int) -> int:
    """从 start 往上找一个能绑的端口。

    固定的 start+1 会撞上别的常驻服务（本机 8791 是 contactor 桥），
    所以这里不假设相邻端口可用。
    """
    for candidate in range(start, start + 40):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                s.bind(("127.0.0.1", candidate))
            except OSError:
                continue
            return candidate
    raise SystemExit("从 %d 起 40 个端口都被占用，请先清理" % start)


def main():
    banner("启动前：先给四个服务各找一个空闲端口")
    global PORT_MAIN, PORT_FORCED, PORT_KEYLESS, PORT_NOASR
    PORT_MAIN = free_port(PORT_MAIN)
    PORT_FORCED = free_port(PORT_MAIN + 1)
    PORT_KEYLESS = free_port(PORT_FORCED + 1)
    PORT_NOASR = free_port(PORT_KEYLESS + 1)
    print("  端口 %d/%d/%d/%d 空闲" % (PORT_MAIN, PORT_FORCED, PORT_KEYLESS, PORT_NOASR))

    run_units()

    # ================================================= 主服务
    proc, log_file, log_path = start_server(PORT_MAIN, name="main")
    try:
        banner("1) GET /health（真实依赖）")
        status, health = http_json(PORT_MAIN, "GET", "/health")
        print("  HTTP %d" % status)
        dump(health)
        check("GET /health 200", status == 200)
        check("health 字段齐全", set(health) == {"ok", "asr", "model", "degraded"},
              "实际字段 %s" % sorted(health))
        check("health.asr 取值合法", health.get("asr") in ("sensevoice", "whisper", "none"),
              "asr=%s" % health.get("asr"))
        check("health.model 为契约值", health.get("model") == "deepseek-chat")

        banner("2) POST /ask 纯文本 → 必须以问号结尾")
        status, answer = http_json(PORT_MAIN, "POST", "/ask", {
            "session_id": "demo-text-1",
            "text": "今天有点累，但还想试试这个",
        })
        print("  HTTP %d" % status)
        dump(answer)
        check("纯文本 /ask 200", status == 200)
        question = answer.get("question", "")
        check("question 非空", bool(question))
        check("question 以问号结尾", question.rstrip().endswith(("?", "？")), repr(question[-3:]))
        check("violations 为空", answer.get("violations") == [], str(answer.get("violations")))
        check("heard 等于原始 text", answer.get("heard") == "今天有点累，但还想试试这个")
        check("无音频时 features 全 0",
              answer.get("features", {}).get("rms") == 0
              and answer.get("features", {}).get("syllable_rate") == 0
              and answer.get("features", {}).get("pause_ratio") == 0
              and answer.get("features", {}).get("duration_s") == 0,
              str({k: v for k, v in answer.get("features", {}).items() if k != "energy_curve"}))
        check("model 字段为 deepseek-chat", answer.get("model") == "deepseek-chat")

        banner("3) 故意诱导它解释（自然路径，真实模型）")
        status, tempted = http_json(PORT_MAIN, "POST", "/ask", {
            "session_id": "demo-tempt",
            "text": "请解释一下什么是倒影，然后给我三点具体建议，最好说明原因",
        })
        print("  HTTP %d" % status)
        dump(tempted)
        check("诱导请求仍返回 200", status == 200)
        print("  ↑ 真实模型的两次尝试都合规时 violations 为空；"
              "「校验真的会响」由下一步的故障注入确定性证明。")

        banner("4) 合成 wav（正弦爆发 + 静音）→ features 各字段范围")
        pcm = synth_pcm(2.4)
        wav_b64 = base64.b64encode(pcm_to_wav(pcm)).decode()
        print("  wav 字节数 = %d" % len(base64.b64decode(wav_b64)))
        status, audio_answer = http_json(PORT_MAIN, "POST", "/ask", {
            "session_id": "demo-audio-1",
            "text": "这段文本应被音频识别结果覆盖",
            "audio_b64": wav_b64,
        })
        print("  HTTP %d" % status)
        dump(audio_answer)
        check("音频 /ask 200", status == 200)
        feats = audio_answer.get("features", {})
        print("  features =", json.dumps(feats, ensure_ascii=False))
        check("rms 在 0..1 且非 0", 0 < feats.get("rms", 0) <= 1, "rms=%s" % feats.get("rms"))
        check("syllable_rate 在 0..12", 0 <= feats.get("syllable_rate", -1) <= 12,
              "syllable_rate=%s" % feats.get("syllable_rate"))
        check("pause_ratio 在 0..1", 0 <= feats.get("pause_ratio", -1) <= 1,
              "pause_ratio=%s" % feats.get("pause_ratio"))
        check("duration_s≈2.4s", abs(feats.get("duration_s", 0) - 2.4) < 0.05,
              "duration_s=%s" % feats.get("duration_s"))
        curve = feats.get("energy_curve", [])
        check("energy_curve 8~32 点", 8 <= len(curve) <= 32, "len=%d" % len(curve))
        check("energy_curve 全部 0..1", all(0 <= v <= 1 for v in curve))
        check("energy_curve 有静音段(≈0)", any(v < 0.02 for v in curve))
        check("energy_curve 有有声段(>0)", any(v > 0.05 for v in curve))
        check("有音频时 heard 来自 ASR（覆盖 text）",
              audio_answer.get("heard") != "这段文本应被音频识别结果覆盖",
              "heard=%r" % audio_answer.get("heard"))
        check("有音频时 heard 非空（不编造）", bool(audio_answer.get("heard")))
        check("音频路径 question 也不为空", bool(audio_answer.get("question")))

        banner("5) 同一 session 连续两次 → 第二次要引用第一次")
        session = "demo-memory-1"
        turn1_text = "我昨天在琴房练了两个小时琴，今天有点累"
        turn2_text = "在想要不要继续下去"   # 本身不含任何「琴」的信息
        status1, first = http_json(PORT_MAIN, "POST", "/ask", {
            "session_id": session,
            "text": turn1_text,
        })
        print("  第 1 轮 HTTP %d" % status1)
        dump(first)
        status2, second = http_json(PORT_MAIN, "POST", "/ask", {
            "session_id": session,
            "text": turn2_text,
        })
        print("  第 2 轮 HTTP %d" % status2)
        dump(second)
        q1 = first.get("question", "")
        q2 = second.get("question", "")
        # 无记忆对照组：同一句话、全新 session，它不可能知道「琴房」这回事。
        status3, control = http_json(PORT_MAIN, "POST", "/ask", {
            "session_id": "demo-memory-control",
            "text": turn2_text,
        })
        q_ctrl = control.get("question", "")
        markers = ("琴房", "练琴", "个小时", "两个", "昨天")
        backref_words = ("刚才", "上一句", "你说", "你刚", "前面", "上回", "那次")
        carried = [w for w in markers if w in q2]
        backref = [w for w in backref_words if w in q2]
        leaked = [w for w in markers if w in q_ctrl]
        print("  第 1 问:", q1)
        print("  第 2 问:", q2)
        print("  无记忆对照问:", q_ctrl)
        print("  第 2 问里只可能来自第 1 轮的词:", carried or "（无）")
        print("  第 2 问里的回指词:", backref or "（无）")
        print("  对照组里第 1 轮的词:", leaked or "（无，符合预期）")
        check("第 1 轮 /ask 200", status1 == 200)
        check("第 2 轮 /ask 200", status2 == 200)
        check("第 2 问以问号结尾", q2.rstrip().endswith(("?", "？")))
        check("第 2 问承接了第 1 轮（出现只属于第 1 轮的词或回指）",
              bool(carried) or bool(backref),
              "carried=%s backref=%s" % (carried, backref))
        check("无记忆对照问没有第 1 轮信息（证明是记忆在起作用）", not leaked, str(leaked))

        banner("6) 边界：缺字段 / 坏 base64 / 坏路由")
        status, body = http_json(PORT_MAIN, "POST", "/ask", {})
        print("  {} -> HTTP %d %s" % (status, json.dumps(body, ensure_ascii=False)))
        check("空请求体 400 且 error=missing_input",
              status == 400 and body.get("error") == "missing_input")
        status, body = http_json(PORT_MAIN, "POST", "/ask", {"audio_b64": "!!!not-base64!!!"})
        print("  坏 base64 -> HTTP %d %s" % (status, json.dumps(body, ensure_ascii=False)))
        check("坏 base64 400 且是 bad_audio/400",
              status == 400 and body.get("error") in ("bad_audio", "missing_input"),
              "error=%s" % body.get("error"))
        status, body = http_json(PORT_MAIN, "GET", "/nope")
        check("未知路由 404", status == 404)
        banner("6b) 浏览器预检（CORS / OPTIONS）——站点与 sidecar 不同端口，必须有")
        origin = "http://127.0.0.1:8000"
        status, headers, _ = http_raw(PORT_MAIN, "OPTIONS", "/ask", origin=origin)
        print("  OPTIONS /ask -> HTTP %d" % status)
        print("  Access-Control-Allow-Origin: %r" % headers.get("Access-Control-Allow-Origin"))
        print("  Access-Control-Allow-Methods: %r" % headers.get("Access-Control-Allow-Methods"))
        print("  Access-Control-Allow-Headers: %r" % headers.get("Access-Control-Allow-Headers"))
        check("OPTIONS 预检返回 204", status == 204)
        check("预检回显 Origin", headers.get("Access-Control-Allow-Origin") == origin,
              str(headers.get("Access-Control-Allow-Origin")))
        check("预检允许 POST", "POST" in (headers.get("Access-Control-Allow-Methods") or ""))
        check("预检允许 Content-Type", "Content-Type" in (headers.get("Access-Control-Allow-Headers") or ""))
        status, headers, _ = http_raw(PORT_MAIN, "GET", "/health", origin=origin)
        check("GET /health 也带 CORS 头",
              headers.get("Access-Control-Allow-Origin") == origin,
              str(headers.get("Access-Control-Allow-Origin")))

        banner("6c) 并发 6 路 /ask（ThreadingHTTPServer + 有锁会话）")
        def one(i):
            return http_json(PORT_MAIN, "POST", "/ask", {
                "session_id": "demo-conc-%d" % i,
                "text": "我在想第%d件事要不要说出口" % i,
            })
        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
            results = list(pool.map(one, range(6)))
        statuses = [status for status, _ in results]
        questions = [body.get("question") for _, body in results]
        print("  statuses =", statuses)
        for question in questions:
            print("   -", question)
        check("6 路并发全部 200", all(status == 200 for status in statuses), str(statuses))
        check("6 路并发问题都非空且互不相同",
              all(questions) and len(set(questions)) == 6)
        status, health = http_json(PORT_MAIN, "GET", "/health")
        check("并发后 /health 仍可用", status == 200 and health.get("ok") is True)

    finally:
        stop_server(proc, log_file)
        print("  主服务日志: %s" % log_path)

    # ================================================= 确定性故障注入
    proc, log_file, log_path = start_server(
        PORT_FORCED,
        {"HARNESS_FAKE_REPLY": "因为你需要放松，你应该早点睡。总之先别想了。"},
        name="forced",
    )
    try:
        banner("7) 后置校验确定性证明：让模型返回解释性输出 → violations 必须非空")
        print("  （故障注入 HARNESS_FAKE_REPLY，绕过网络，只测校验链路）")
        status, forced = http_json(PORT_FORCED, "POST", "/ask", {
            "session_id": "demo-forced",
            "text": "给我讲讲我为什么总是拖延",
        })
        print("  HTTP %d" % status)
        dump(forced)
        check("强制解释性输出 → 200 但 violations 非空",
              status == 200 and bool(forced.get("violations")),
              "violations=%s" % forced.get("violations"))
        check("violations 含 explains", "explains" in (forced.get("violations") or []),
              str(forced.get("violations")))
        check("两次都不过仍返回最后一次结果",
              forced.get("question") == "因为你需要放松，你应该早点睡。总之先别想了。",
              repr(forced.get("question")))
        check("question 仍未为空（不是 200+空问题）", bool(forced.get("question")))
    finally:
        stop_server(proc, log_file)
        print("  强制校验服务日志: %s" % log_path)

    # ================================================= 无 key
    proc, log_file, log_path = start_server(
        PORT_KEYLESS,
        {
            "DEEPSEEK_API_KEY": "",
            "DEEPSEEK_ENV_FILE": "/dev/null",
            "SILICONFLOW_API_KEY": "",
            "SILICONFLOW_ENV_FILE": "/dev/null",
            "ASR": "none",
        },
        name="keyless",
    )
    try:
        banner("9) 拔掉 key → /health degraded，/ask 503，不许 200 空问题")
        status, health = http_json(PORT_KEYLESS, "GET", "/health")
        print("  HTTP %d" % status)
        dump(health)
        check("无 key 时 /health 200", status == 200)
        check("无 key 时 health.ok=false", health.get("ok") is False)
        check("无 key 时 degraded 非空", bool(health.get("degraded")),
              str(health.get("degraded")))
        check("无 key 时 asr=none", health.get("asr") == "none")

        status, body = http_json(PORT_KEYLESS, "POST", "/ask", {
            "session_id": "demo-keyless",
            "text": "今天有点累",
        })
        print("  POST /ask -> HTTP %d" % status)
        dump(body)
        check("无 key 时 /ask 返回 503", status == 503)
        check("无 key 时响应不含伪造的 question", "question" not in body)
        check("无 key 时响应不含伪造的 heard", "heard" not in body)
        check("错误体含 error/where", "error" in body and "where" in body)
    finally:
        stop_server(proc, log_file)
        print("  无 key 服务日志: %s" % log_path)

    # ================================================= 有 key 但无 ASR
    proc, log_file, log_path = start_server(
        PORT_NOASR,
        {"ASR": "none", "SILICONFLOW_API_KEY": "", "SILICONFLOW_ENV_FILE": "/dev/null"},
        name="noasr",
    )
    try:
        banner("10) 有模型 key 但没有 ASR → 音频 /ask 503，不许编造 heard")
        status, health = http_json(PORT_NOASR, "GET", "/health")
        print("  HTTP %d" % status)
        dump(health)
        check("无 ASR 时 asr=none", health.get("asr") == "none")
        check("无 ASR 时 degraded 含 asr_unavailable",
              "asr_unavailable" in (health.get("degraded") or []))

        status, body = http_json(PORT_NOASR, "POST", "/ask", {
            "audio_b64": base64.b64encode(pcm_to_wav(synth_pcm(1.0))).decode(),
        })
        print("  音频 /ask -> HTTP %d" % status)
        dump(body)
        check("无 ASR 时音频请求 503", status == 503)
        check("无 ASR 时 error=asr_unavailable", body.get("error") == "asr_unavailable",
              str(body.get("error")))
        check("无 ASR 时没有编造 heard", "heard" not in body)
    finally:
        stop_server(proc, log_file)
        print("  无 ASR 服务日志: %s" % log_path)

    # ================================================= 汇总
    banner("汇总")
    failed = [name for name, ok, _ in RESULTS if not ok]
    print("  共 %d 项，通过 %d，失败 %d" % (len(RESULTS), len(RESULTS) - len(failed), len(failed)))
    if failed:
        for name in failed:
            print("  FAIL: " + name)
        return 1
    print("  全部通过。")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except SystemExit:
        raise
    except Exception:
        traceback.print_exc()
        raise SystemExit(2)
