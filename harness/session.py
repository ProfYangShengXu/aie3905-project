"""会话记忆：同一 session_id 保留最近 6 轮（一问一答算一轮）。

两个上限一起管，防止长期运行把内存吃光：
- 每条会话最多 6 轮；
- 全进程最多 256 条会话，按最近使用淘汰（LRU）；
- 另有空闲过期（默认 1 小时）。
"""

from __future__ import annotations

import threading
import time
from collections import OrderedDict

MAX_TURNS = 6
MAX_SESSIONS = 256
IDLE_TTL_SECONDS = 3600.0


class SessionStore:
    def __init__(self, max_turns: int = MAX_TURNS, max_sessions: int = MAX_SESSIONS,
                 ttl: float = IDLE_TTL_SECONDS):
        self._max_turns = max_turns
        self._max_sessions = max_sessions
        self._ttl = ttl
        self._lock = threading.Lock()
        # session_id -> [last_seen, [(user_text, question), ...]]
        self._data = OrderedDict()

    def history(self, session_id: str) -> list:
        if not session_id:
            return []
        now = time.monotonic()
        with self._lock:
            entry = self._data.get(session_id)
            if entry is None:
                return []
            last_seen, turns = entry
            if now - last_seen > self._ttl:
                self._data.pop(session_id, None)
                return []
            self._data.move_to_end(session_id)
            return list(turns)

    def record(self, session_id: str, user_text: str, question: str) -> None:
        if not session_id:
            return
        now = time.monotonic()
        with self._lock:
            self._prune(now)
            last_seen, turns = self._data.get(session_id, (now, []))
            turns = turns + [(user_text, question)]
            if len(turns) > self._max_turns:
                turns = turns[-self._max_turns:]
            self._data[session_id] = (now, turns)
            self._data.move_to_end(session_id)
            while len(self._data) > self._max_sessions:
                self._data.popitem(last=False)

    def _prune(self, now: float) -> None:
        stale = [key for key, (seen, _turns) in self._data.items() if now - seen > self._ttl]
        for key in stale:
            self._data.pop(key, None)

    def size(self) -> int:
        with self._lock:
            return len(self._data)

    def clear(self) -> None:
        with self._lock:
            self._data.clear()
