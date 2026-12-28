#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

if command -v python3 >/dev/null 2>&1; then
  exec python3 "./install_userscript.py" "$@"
elif command -v python >/dev/null 2>&1; then
  exec python "./install_userscript.py" "$@"
else
  echo "[学习通评教安装器] 未检测到 Python 3，正在尝试打开系统命令行工具安装提示..."
  xcode-select --install >/dev/null 2>&1 || true
  echo "请先安装 Python 3（或通过 brew install python3 安装）后重新双击运行本文件。"
  read -r -p "按回车键退出..." _
  exit 1
fi
