#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""ask-test.py — pure-logic checks for /api/ask (no network).

The endpoint's contract with the page is: one line, CJK, <= 18 display chars,
ends in a question mark, never empty on success.  That contract is enforced by
``clean_question`` before anything touches the API, so it can be swept here with
adversarial model replies -- including the exact shapes the model actually
returns when it misbehaves (prefixes, numbering, quotes, explanations, two
paragraphs).

Run:  python3 scripts/ask-test.py
"""

from __future__ import annotations

import importlib.util
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("narrate_server", os.path.join(HERE, "narrate_server.py"))
ns = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ns)

fails: list[str] = []


def check(name: str, cond: bool, detail: str = "") -> None:
    if cond:
        print(f"PASS {name}")
    else:
        fails.append(f"{name} {detail}".strip())
        print(f"FAIL {name} {detail}")


# --- clean_question: the exact contract ------------------------------
cases = [
    # (raw, expected, why)
    ("你身后那扇窗，通向哪里？", "你身后那扇窗，通向哪里？", "already clean"),
    ("问：你今天为什么站在这里？", "你今天为什么站在这里？", "prefix 问："),
    ("AI: 你刚才笑了？", "你刚才笑了？", "prefix AI:"),
    ("「你在想什么？」", "你在想什么？", "quotes stripped"),
    ("1. 你手里拿的是什么？", "你手里拿的是什么？", "numbering stripped"),
    ("你怕黑吗。", "你怕黑吗？", "period -> question mark"),
    ("今天天气如何", "今天天气如何？", "adds question mark"),
    ("你\n第二行不该出现", "你？", "first line only"),
]
for raw, want, why in cases:
    got = ns.clean_question(raw)
    check(f"clean[{why}]", got == want, f"got={got!r} want={want!r}")

# Over-length replies are cut at a clause boundary, never mid-word.
long_reply = "你在看镜头还是在看屏幕后面的我？这是一段很长的解释，应该被截断。"
got = ns.clean_question(long_reply)
check("clean[long <= 18]", len(got) <= ns.ASK_MAX_CHARS, f"len={len(got)} got={got!r}")
check("clean[long keeps first clause]", got == "你在看镜头还是在看屏幕后面的我？", f"got={got!r}")

# Every non-empty result must be <= the cap and end in a question mark.
for raw in [long_reply, "x" * 40, "这是一个非常非常非常非常非常非常非常长的问题", "嗯", "啊啊啊啊啊啊啊啊啊啊啊啊啊啊啊啊啊啊"]:
    got = ns.clean_question(raw)
    if got:
        check("clean[cap]", len(got) <= ns.ASK_MAX_CHARS, f"len={len(got)} {got!r}")
        check("clean[ends ?]", got[-1] in "？?", got)

check("clean[empty]", ns.clean_question("   ") == "")
check("clean[only quotes]", ns.clean_question("「」") == "")
# "只问一句": everything after the first question mark is dropped.
check("clean[one question only]", ns.clean_question("你吃了吗？睡了吗？") == "你吃了吗？",
      repr(ns.clean_question("你吃了吗？睡了吗？")))
check("clean[one question ascii]", ns.clean_question("Areyouok?Why?") == "Areyouok?",
      repr(ns.clean_question("Areyouok?Why?")))

# --- ask(): failure paths must return ok=false and never a broken question --
_orig_post = ns._post_chat
_orig_key = ns.KEY

ns.KEY = ""
r = ns.ask("AAAA")
check("ask[no key]", r["ok"] is False and r["question"] == "", str(r))

ns.KEY = "dummy"


def _boom(payload, timeout=30):
    return None, 12, "URLError: timeout"


ns._post_chat = _boom
r = ns.ask("AAAA")
check("ask[network error]", r["ok"] is False and r["question"] == "", str(r))


def _reply(msg):
    def _fake(payload, timeout=30):
        return {"choices": [{"message": msg}], "usage": {"prompt_tokens": 9}}, 8, ""

    return _fake


ns._post_chat = _reply({"content": "你身后那扇窗，通向哪里？"})
r = ns.ask("AAAA", avoid="上一个问题？")
check("ask[ok]", r["ok"] is True and r["question"].endswith("？"), str(r))

ns._post_chat = _reply({"content": "", "reasoning_content": "thinking..."})
r = ns.ask("AAAA")
check("ask[thinking not disabled]", r["ok"] is False, str(r))

ns._post_chat = _reply({"content": "hello world"})
r = ns.ask("AAAA")
check("ask[non-CJK rejected]", r["ok"] is False, str(r))

# --- progressive history: the model must receive the session so far --------
seen: dict = {}


def _capture(payload, timeout=30):
    seen["payload"] = payload
    return {"choices": [{"message": {"content": "那你现在想去哪儿？"}}], "usage": {"prompt_tokens": 42}}, 8, ""


hist = [{"q": "你从哪来？", "a": "从家来"}, {"q": "你手里拿的是什么？", "a": "一本书"}]
ns._post_chat = _capture
r = ns.ask("AAAA", history=hist)
prompt = seen["payload"]["messages"][0]["content"][1]["text"]
check("ask[history q in prompt]", "你从哪来？" in prompt and "你手里拿的是什么？" in prompt, prompt[:120])
check("ask[history a in prompt]", "从家来" in prompt and "一本书" in prompt, prompt[:120])
check("ask[continues last round]", "接着上一轮" in prompt and "这是第 3 轮" in prompt, prompt[:120])
check("ask[history_rounds echoed]", r.get("history_rounds") == 2, str(r.get("history_rounds")))
check("ask[history stays data, not a second image]", len(seen["payload"]["messages"][0]["content"]) == 2, str(len(seen["payload"]["messages"][0]["content"])))

# Sanitiser: untrusted answers are one line, control-free, and capped.
h = ns.clean_history([{"q": "问\n句？", "a": "答\x00案\n第二行"}, {"q": "  "}, "junk", 7])
check("clean_history[drops junk]", h == [{"q": "问 句？", "a": "答 案 第二行"}], repr(h))
many = [{"q": f"第{i}个问题？", "a": f"答{i}"} for i in range(10)]
h = ns.clean_history(many)
check("clean_history[keeps last N]", len(h) == ns.HISTORY_MAX_ROUNDS and h[-1]["q"] == "第9个问题？", repr(h))
check("clean_history[non-list]", ns.clean_history(None) == [] and ns.clean_history({"q": "x"}) == [], "non-list")
h = ns.clean_history([{"q": "问" * 100, "a": "答" * 500}])
check("clean_history[caps fields]", len(h[0]["q"]) <= ns.ASK_MAX_CHARS and len(h[0]["a"]) <= ns.HISTORY_ANSWER_MAX,
      f"q={len(h[0]['q'])} a={len(h[0]['a'])}")

# ask() with a hostile/absent history must still return a valid question.
ns._post_chat = _reply({"content": "你现在在想什么？"})
r = ns.ask("AAAA", history="not-a-list")
check("ask[bad history tolerated]", r["ok"] is True and r.get("history_rounds") == 0, str(r))

# --- Handler-side image parsing: bad bodies return a reason, never IndexError ---
b64, err = ns.parse_image({"image": "data:image/jpeg"})
check("parse_image[data url without comma]", b64 == "" and err == "no image", f"{b64!r} {err!r}")
b64, err = ns.parse_image({"image": "data:image/jpeg;base64,!!!!"})
check("parse_image[invalid base64]", b64 == "" and err == "image is not base64", f"{b64!r} {err!r}")
b64, err = ns.parse_image({"image": 123})
check("parse_image[non-string image]", b64 == "" and err == "no image", f"{b64!r} {err!r}")
b64, err = ns.parse_image({"image": "data:image/jpeg;base64,AAAA"})
check("parse_image[valid]", b64 == "AAAA" and err == "", f"{b64!r} {err!r}")
b64, err = ns.parse_image([1, 2])
check("parse_image[non-object body]", b64 == "" and err == "body must be an object", f"{b64!r} {err!r}")

ns._post_chat = _orig_post
ns.KEY = _orig_key

print()
if fails:
    print(f"FAILED {len(fails)} check(s)")
    sys.exit(1)
print("PASS all /api/ask contract checks")
