#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

if command -v python3 >/dev/null 2>&1; then
  exec python3 "./install_userscript.py" "$@"
elif command -v python >/dev/null 2>&1; then
  exec python "./install_userscript.py" "$@"
else
  echo "[学习通评教安装器] 未检测到 Python 3，请先使用系统包管理器安装 python3（例如 sudo apt install python3）。"
  exit 1
fi
