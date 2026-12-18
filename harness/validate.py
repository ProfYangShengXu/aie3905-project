"""后置校验（模块 B 的硬约束执行点）。

契约原文：
  含「你应该」「建议你」「因为」「总之」「希望能帮到你」 ⇒ 判为解释性输出
  不以「?」或「？」结尾                                   ⇒ 判为不是提问
  命中任一条 ⇒ 带纠错提示重写一次；两次都不过 ⇒ violations 非空，但仍返回最后一次结果
"""

from __future__ import annotations

EXPLAIN_MARKERS = ("你应该", "建议你", "因为", "总之", "希望能帮到你")

VIOLATION_EXPLAINS = "explains"
VIOLATION_NOT_QUESTION = "not_a_question"

# 结尾判定前要剥掉的东西：空白、句末引号、括号。否则 "……？" 会被误判。
_TRAILING = " \t\r\n\u3000\"'”’」』）)】》"


def normalize(text: str) -> str:
    return (text or "").strip().strip(_TRAILING).strip()


def is_question(text: str) -> bool:
    cleaned = normalize(text)
    return cleaned.endswith("?") or cleaned.endswith("？")


def explains(text: str) -> bool:
    return any(marker in (text or "") for marker in EXPLAIN_MARKERS)


def validate(text: str) -> list:
    """返回违规类型数组，空数组 = 通过。"""
    violations = []
    if explains(text):
        violations.append(VIOLATION_EXPLAINS)
    if not is_question(text):
        violations.append(VIOLATION_NOT_QUESTION)
    return violations


def reasons_for(violations) -> str:
    parts = []
    if VIOLATION_EXPLAINS in violations:
        parts.append("出现了解释/建议/因果性说法（如「因为」「你应该」「建议你」「总之」）")
    if VIOLATION_NOT_QUESTION in violations:
        parts.append("没有以问号结尾，或不是一句问题")
    return "；".join(parts) if parts else "不符合只提问的约束"
