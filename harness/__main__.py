"""`python -m harness` 的入口，等价于 `python -m harness.server`。"""

from __future__ import annotations

import sys

if __package__ in (None, ""):
    import os

    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from harness.server import main

if __name__ == "__main__":
    raise SystemExit(main())
