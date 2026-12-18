#!/bin/sh
# 一键启动《倒影》提问模型 sidecar。
#
# 为什么不用 `python`：这台机器的 WSL 里只有 python3（3.12.3），
# PATH 中没有 `python` 这个名字。契约里的 `python -m ...` 在别处能用，
# 在本机请用本脚本或 `python3 -m harness.server --port 8790`。
set -e
cd "$(dirname "$0")/.."
exec python3 -m harness.server "$@"
