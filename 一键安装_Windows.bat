@echo off
chcp 65001 >nul
cd /d "%~dp0"

where py >nul 2>&1
if %errorlevel%==0 (
  py -3 "%~dp0install_userscript.py" %*
  goto :done
)

where python3 >nul 2>&1
if %errorlevel%==0 (
  python3 "%~dp0install_userscript.py" %*
  goto :done
)

where python >nul 2>&1
if %errorlevel%==0 (
  python "%~dp0install_userscript.py" %*
  goto :done
)

echo [学习通评教安装器] 未检测到 Python 3，正在尝试使用 winget 自动安装 Python 3...
where winget >nul 2>&1
if %errorlevel%==0 (
  winget install -e --id Python.Python.3.12 --accept-package-agreements --accept-source-agreements
  if %errorlevel%==0 (
    echo 安装完成后请重新双击本文件运行。
    pause
    exit /b 0
  )
)

echo 请先安装 Python 3 后重新双击运行本文件。
pause
exit /b 1

:done
if %errorlevel% neq 0 (
  echo.
  echo 运行过程中出现提示或错误，请查看上方日志。
  pause
)
