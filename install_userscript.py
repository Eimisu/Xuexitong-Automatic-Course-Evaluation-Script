#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
学习通自动评教脚本 —— 跨平台一键安装与自动启动程序 (macOS / Linux / Windows)
默认浏览器：Google Chrome
默认脚本管理器：Tampermonkey (油猴)

流程：
1. 检测 Google Chrome，如未安装则尝试通过系统包管理器自动安装（失败时打开官方下载指南）；
2. 检测 Tampermonkey（油猴）扩展，如未安装则自动打开 Chrome 应用商店油猴页面并轮询等待安装完成；
3. 启动本地 HTTP 服务，在 Chrome 中打开 `.user.js` 触发油猴一键安装页面；
4. 安装完成后自动打开学习通评教入口：
   - 若未登录：脚本显示提示并等待登录，登录成功后自动进入评价页并开始评教；
   - 若已登录：自动点击「评价」并直接开始自动评教与自动翻页。
"""

from __future__ import annotations

import argparse
import html
import http.server
import json
import os
import platform
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.parse
import webbrowser
from pathlib import Path
from typing import Dict, List, Optional, Tuple

SCRIPT_FILENAME = "学习通评教优化版.user.js"
SCRIPT_ASCII_ALIAS = "chaoxing-eval.user.js"
CHAOXING_AUTOSTART_URL = urllib.parse.urlunsplit(
    ("https", "i.chaoxing.com", "/base", "cq_autostart=1", "")
)

TAMPERMONKEY_ID = "dhdgffkkebhmkfjojejmpbldmpobfkfo"
TAMPERMONKEY_BETA_ID = "gcalenpjmijncebpfijmoaglllgpjagf"
VIOLENTMONKEY_ID = "iikmkjmpaadaobahmlepeloendndfphd"
SUPPORTED_MANAGER_IDS = [TAMPERMONKEY_ID, TAMPERMONKEY_BETA_ID, VIOLENTMONKEY_ID]

CHROME_WEBSTORE_TM_URL = (
    "https://chrome.google.com/webstore/detail/tampermonkey/dhdgffkkebhmkfjojejmpbldmpobfkfo"
)
CHROME_DOWNLOAD_HELP_URL = (
    "https://support.google.com/chrome/answer/95346?hl=en&co=GENIE.Platform%3DDesktop"
)


def log(msg: str) -> None:
    print(f"[学习通评教安装器] {msg}", flush=True)


def get_os() -> str:
    sys_name = platform.system().lower()
    if sys_name == "darwin":
        return "macos"
    if sys_name == "windows":
        return "windows"
    return "linux"


def find_script_path(custom_path: Optional[str] = None) -> Path:
    if custom_path:
        p = Path(custom_path).expanduser().resolve()
        if p.is_file():
            return p
        raise FileNotFoundError(f"找不到指定脚本文件：{p}")
    here = Path(__file__).resolve().parent
    candidate = here / SCRIPT_FILENAME
    if candidate.is_file():
        return candidate
    for item in here.glob("*.user.js"):
        return item
    raise FileNotFoundError(f"在目录 {here} 下未找到 {SCRIPT_FILENAME}")


# ==================== 1. Chrome 检测与自动安装 ====================


def find_chrome(os_name: str) -> Optional[str]:
    if os_name == "macos":
        candidates = [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            os.path.expanduser(
                "~/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
            ),
        ]
        for path in candidates:
            if os.path.isfile(path) and os.access(path, os.X_OK):
                return path
        return shutil.which("google-chrome")

    if os_name == "windows":
        env_dirs = [
            os.environ.get("PROGRAMFILES", ""),
            os.environ.get("PROGRAMFILES(X86)", ""),
            os.environ.get("LOCALAPPDATA", ""),
        ]
        for base in env_dirs:
            if not base:
                continue
            path = os.path.join(base, "Google", "Chrome", "Application", "chrome.exe")
            if os.path.isfile(path):
                return path
        try:
            import winreg  # type: ignore

            for root in (winreg.HKEY_CURRENT_USER, winreg.HKEY_LOCAL_MACHINE):
                try:
                    with winreg.OpenKey(
                        root,
                        r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe",
                    ) as key:
                        val, _ = winreg.QueryValueEx(key, None)
                        if val and os.path.isfile(val):
                            return val
                except OSError:
                    pass
        except ImportError:
            pass
        return shutil.which("chrome") or shutil.which("chrome.exe")

    # Linux
    for cmd in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser"):
        found = shutil.which(cmd)
        if found:
            return found
    for path in ("/usr/bin/google-chrome", "/opt/google/chrome/chrome"):
        if os.path.isfile(path) and os.access(path, os.X_OK):
            return path
    return None


def install_chrome(os_name: str) -> Optional[str]:
    log("未检测到 Google Chrome，开始尝试自动安装...")
    if os_name == "macos":
        if shutil.which("brew"):
            log("检测到 Homebrew，正在执行: brew install --cask google-chrome")
            res = subprocess.run(["brew", "install", "--cask", "google-chrome"])
            if res.returncode == 0:
                chrome = find_chrome(os_name)
                if chrome:
                    return chrome
        log("未检测到 Homebrew 或自动安装失败，将打开 Google Chrome 官方下载指南页。")
        webbrowser.open(CHROME_DOWNLOAD_HELP_URL)
        return None

    if os_name == "windows":
        if shutil.which("winget"):
            log("检测到 winget，正在自动安装 Google Chrome...")
            res = subprocess.run(
                [
                    "winget",
                    "install",
                    "-e",
                    "--id",
                    "Google.Chrome",
                    "--accept-package-agreements",
                    "--accept-source-agreements",
                ]
            )
            if res.returncode == 0:
                chrome = find_chrome(os_name)
                if chrome:
                    return chrome
        if shutil.which("choco"):
            log("检测到 Chocolatey，正在自动安装 Google Chrome...")
            res = subprocess.run(["choco", "install", "googlechrome", "-y"])
            if res.returncode == 0:
                chrome = find_chrome(os_name)
                if chrome:
                    return chrome
        log("未能通过 winget/choco 自动安装，将打开 Google Chrome 官方下载指南页。")
        webbrowser.open(CHROME_DOWNLOAD_HELP_URL)
        return None

    # Linux
    prefix = (
        ["sudo"]
        if hasattr(os, "geteuid") and os.geteuid() != 0 and shutil.which("sudo")
        else []
    )
    try:
        if shutil.which("flatpak"):
            log("检测到 Flatpak，尝试安装 com.google.Chrome...")
            res = subprocess.run(
                ["flatpak", "install", "-y", "flathub", "com.google.Chrome"]
            )
            if res.returncode == 0:
                chrome = find_chrome(os_name)
                if chrome:
                    return chrome
        if shutil.which("apt-get"):
            log("检测到 apt，尝试安装 Google Chrome / Chromium...")
            subprocess.run(prefix + ["apt-get", "update"], check=False)
            for pkg in ("google-chrome-stable", "chromium", "chromium-browser"):
                res = subprocess.run(prefix + ["apt-get", "install", "-y", pkg])
                if res.returncode == 0:
                    chrome = find_chrome(os_name)
                    if chrome:
                        return chrome
        elif shutil.which("dnf") or shutil.which("yum"):
            pkg_mgr = "dnf" if shutil.which("dnf") else "yum"
            for pkg in ("google-chrome-stable", "chromium"):
                res = subprocess.run(prefix + [pkg_mgr, "install", "-y", pkg])
                if res.returncode == 0:
                    chrome = find_chrome(os_name)
                    if chrome:
                        return chrome
        elif shutil.which("pacman"):
            res = subprocess.run(prefix + ["pacman", "-S", "--noconfirm", "chromium"])
            if res.returncode == 0:
                chrome = find_chrome(os_name)
                if chrome:
                    return chrome
    except Exception as exc:
        log(f"自动安装 Chrome/Chromium 失败：{exc}")

    log("自动安装未成功，将打开 Google Chrome 官方下载指南页。")
    webbrowser.open(CHROME_DOWNLOAD_HELP_URL)
    return None


def open_url_in_chrome(chrome_path: str, url: str, os_name: str) -> None:
    if os_name == "macos":
        app_bundle = "/Applications/Google Chrome.app"
        if chrome_path.startswith(os.path.expanduser("~/Applications")):
            app_bundle = os.path.expanduser("~/Applications/Google Chrome.app")
        if os.path.isdir(app_bundle):
            subprocess.Popen(["open", "-a", app_bundle, url])
            return
    creationflags = 0
    if os_name == "windows":
        creationflags = getattr(subprocess, "DETACHED_PROCESS", 0) | getattr(
            subprocess, "CREATE_NEW_PROCESS_GROUP", 0
        )
    subprocess.Popen(
        [chrome_path, url],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=creationflags,
    )


# ==================== 2. 油猴 (Tampermonkey) 检测与自动安装 ====================


def chrome_user_data_dirs(os_name: str) -> List[Path]:
    if os_name == "macos":
        return [Path.home() / "Library/Application Support/Google/Chrome"]
    if os_name == "windows":
        local = os.environ.get("LOCALAPPDATA", "")
        return [Path(local) / "Google/Chrome/User Data"] if local else []
    return [
        Path.home() / ".config/google-chrome",
        Path.home() / ".config/chromium",
    ]


def find_installed_userscript_managers(os_name: str) -> List[Tuple[str, Path]]:
    found: List[Tuple[str, Path]] = []
    for base in chrome_user_data_dirs(os_name):
        if not base.is_dir():
            continue
        profiles = [base / "Default"] + sorted(base.glob("Profile *"))
        for prof in profiles:
            ext_root = prof / "Extensions"
            if not ext_root.is_dir():
                continue
            for ext_id in SUPPORTED_MANAGER_IDS:
                ext_dir = ext_root / ext_id
                if ext_dir.is_dir() and any(ext_dir.iterdir()):
                    found.append((ext_id, prof))
    return found


def ensure_tampermonkey(chrome_path: str, os_name: str, wait_timeout: int = 180) -> bool:
    managers = find_installed_userscript_managers(os_name)
    if managers:
        ext_id, prof = managers[0]
        name = (
            "Tampermonkey"
            if ext_id in (TAMPERMONKEY_ID, TAMPERMONKEY_BETA_ID)
            else "Violentmonkey"
        )
        log(f"已检测到脚本管理器 {name}（配置目录：{prof.name}）")
        return True

    log("未检测到油猴 (Tampermonkey)，正在为您打开 Chrome 应用商店安装页...")
    open_url_in_chrome(chrome_path, CHROME_WEBSTORE_TM_URL, os_name)

    log("请在弹出的 Chrome 页面中点击「添加至 Chrome」完成油猴安装。")
    log(
        "重要提示（Chrome MV3）：安装后请在扩展详情页开启「允许运行用户脚本」(Allow User Scripts)。"
    )
    log(f"正在自动检测油猴安装状态（最多等待 {wait_timeout} 秒）...")

    deadline = time.time() + wait_timeout
    while time.time() < deadline:
        if find_installed_userscript_managers(os_name):
            log("检测到油猴 (Tampermonkey) 已安装成功！")
            time.sleep(2)
            return True
        time.sleep(2)

    log("等待超时，仍将继续打开本地脚本安装页（若您已安装油猴或使用其他配置目录，可直接继续）。")
    return False


# ==================== 3. 本地 HTTP 服务一键安装脚本 ====================


def pick_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def start_script_server(
    script_path: Path,
) -> Tuple[http.server.ThreadingHTTPServer, int, threading.Event]:
    script_bytes = script_path.read_bytes()
    script_text = script_bytes.decode("utf-8", errors="replace")
    fetched_event = threading.Event()
    port = pick_free_port()

    landing_html = f"""<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>学习通自动评教脚本 - 一键安装与启动</title>
  <style>
    body {{ font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; max-width: 720px; margin: 40px auto; padding: 0 20px; color: #1f2937; line-height: 1.6; }}
    .card {{ border: 1px solid #e5e7eb; border-radius: 12px; padding: 24px; background: #fff; box-shadow: 0 4px 16px rgba(0,0,0,.05); }}
    h1 {{ margin-top: 0; font-size: 22px; }}
    .btn {{ display: inline-block; padding: 10px 18px; border-radius: 8px; text-decoration: none; font-weight: 600; margin-right: 10px; margin-top: 10px; cursor: pointer; border: none; font-size: 14px; }}
    .primary {{ background: #2563eb; color: #fff; }}
    .success {{ background: #059669; color: #fff; }}
    .ghost {{ background: #f3f4f6; color: #111827; }}
    .tip {{ background: #eff6ff; border-left: 4px solid #2563eb; padding: 12px 14px; border-radius: 6px; margin: 16px 0; font-size: 14px; }}
    textarea {{ width: 100%; height: 140px; margin-top: 12px; font-family: monospace; font-size: 12px; display: none; }}
  </style>
</head>
<body>
  <div class="card">
    <h1>学习通自动评教脚本 v4.1.0 —— 一键安装向导</h1>
    <p>已就绪脚本文件：<code>{html.escape(script_path.name)}</code></p>
    <div>
      <a class="btn primary" href="/{SCRIPT_ASCII_ALIAS}">1. 点击触发油猴一键安装 / 更新</a>
      <a class="btn success" href="{html.escape(CHAOXING_AUTOSTART_URL)}">2. 打开学习通并自动评教</a>
      <button class="btn ghost" onclick="copyCode()">复制脚本源码（备用）</button>
    </div>
    <div class="tip">
      <strong>Chrome 提示：</strong>如油猴提示需要权限，请在 Chrome 扩展管理页打开 Tampermonkey 的「详情」，开启<strong>「允许运行用户脚本 / Allow User Scripts」</strong>与<strong>「允许访问文件网址」</strong>。
    </div>
    <textarea id="src">{html.escape(script_text)}</textarea>
  </div>
  <script>
    function copyCode() {{
      const el = document.getElementById('src');
      el.style.display = 'block';
      el.select();
      navigator.clipboard?.writeText(el.value).then(() => alert('已复制脚本源码，可在油猴「添加新脚本」中粘贴保存。'));
    }}
  </script>
</body>
</html>
""".encode("utf-8")

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            return

        def do_GET(self) -> None:
            path = urllib.parse.unquote(urllib.parse.urlsplit(self.path).path)
            if path.endswith(".user.js"):
                fetched_event.set()
                self.send_response(200)
                self.send_header("Content-Type", "text/javascript; charset=utf-8")
                self.send_header("Content-Length", str(len(script_bytes)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(script_bytes)
            else:
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(landing_html)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(landing_html)

    server = http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, port, fetched_event


# ==================== 主流程 ====================


def main() -> int:
    parser = argparse.ArgumentParser(
        description="学习通自动评教脚本 —— 跨平台一键安装与自动启动工具 (macOS / Linux / Windows)"
    )
    parser.add_argument("--script", help="自定义 .user.js 脚本路径")
    parser.add_argument(
        "--check",
        action="store_true",
        help="仅检测本机环境（操作系统、Chrome、油猴、脚本文件），不执行安装或打开浏览器",
    )
    parser.add_argument(
        "--skip-install",
        action="store_true",
        help="跳过脚本安装步骤，直接打开学习通并自动检测登录开始评教",
    )
    parser.add_argument(
        "--no-launch",
        action="store_true",
        help="仅完成脚本安装，不自动打开学习通",
    )
    parser.add_argument(
        "--auto-open-delay",
        type=int,
        default=0,
        help="触发油猴安装页后自动等待指定秒数再打开学习通（默认 0 表示按回车立即打开，非交互终端自动等待 12 秒）",
    )
    args = parser.parse_args()

    os_name = get_os()
    script_path = find_script_path(args.script)
    chrome_path = find_chrome(os_name)
    managers = find_installed_userscript_managers(os_name)

    if args.check:
        report: Dict[str, object] = {
            "os": os_name,
            "script_path": str(script_path),
            "chrome_found": bool(chrome_path),
            "chrome_path": chrome_path,
            "userscript_manager_found": bool(managers),
            "userscript_managers": [
                {"extension_id": eid, "profile": prof.name} for eid, prof in managers
            ],
            "autostart_url": CHAOXING_AUTOSTART_URL,
        }
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return 0

    log(f"当前系统：{os_name} | 目标脚本：{script_path.name}")

    # 1. 确保已安装 Google Chrome
    if not chrome_path:
        chrome_path = install_chrome(os_name)
    if not chrome_path:
        log("未能找到或自动安装 Google Chrome，请完成安装后重新运行本程序。")
        return 1
    log(f"已检测到 Google Chrome：{chrome_path}")

    # 2. 确保已安装油猴 (Tampermonkey)
    ensure_tampermonkey(chrome_path, os_name)

    # 3. 启动本地服务并打开油猴一键安装页
    server = None
    if not args.skip_install:
        server, port, fetched_event = start_script_server(script_path)
        install_url = urllib.parse.urlunsplit(
            ("http", f"127.0.0.1:{port}", f"/{SCRIPT_ASCII_ALIAS}", "", "")
        )
        guide_url = urllib.parse.urlunsplit(("http", f"127.0.0.1:{port}", "/", "", ""))
        log(f"本地安装服务已启动：{guide_url}")
        log(f"正在 Chrome 中打开脚本安装页：{install_url}")
        open_url_in_chrome(chrome_path, install_url, os_name)

        log("请在弹出的油猴页面中点击「安装」或「重新安装」。")
        log(
            "（如果浏览器直接显示了脚本源码而非油猴安装页，请先确认油猴已启用并开启「允许运行用户脚本」，然后刷新该页面或访问安装向导页。）"
        )

        if not args.no_launch:
            if args.auto_open_delay > 0:
                log(f"将在 {args.auto_open_delay} 秒后自动打开学习通...")
                time.sleep(args.auto_open_delay)
            elif sys.stdin.isatty():
                try:
                    input("完成油猴安装后，请按【回车键】立即打开学习通并开始自动评教...")
                except EOFError:
                    time.sleep(10)
            else:
                log("非交互模式：等待 12 秒后自动打开学习通...")
                time.sleep(12)
        else:
            log("已指定 --no-launch，服务保持运行 60 秒供浏览器读取脚本...")
            fetched_event.wait(timeout=60)
            time.sleep(3)

    # 4. 自动打开学习通（带自动评教启动标记）
    if not args.no_launch:
        log(f"正在打开学习通：{CHAOXING_AUTOSTART_URL}")
        log(
            "若未登录，请在浏览器中登录学习通，登录成功后脚本将自动进入评价页并开始评教；若已登录，将直接开始评教。"
        )
        open_url_in_chrome(chrome_path, CHAOXING_AUTOSTART_URL, os_name)
        time.sleep(2)

    if server:
        server.shutdown()
    log("全部启动步骤已完成！")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
