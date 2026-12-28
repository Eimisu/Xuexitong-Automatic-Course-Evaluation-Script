# 学习通自动评教脚本 (v4.1.0)

> 本项目 Fork 自原仓库 `Eimisu/Xuexitong-Automatic-Course-Evaluation-Script`，在此基础上完成了高延迟适配、重复行识别、表头自动筛选、自动翻页、登录监测自动启动以及跨平台一键安装器增强。

面向超星学习通教学评价系统的 Tampermonkey（油猴）自动评教脚本，配套 macOS / Linux / Windows 跨平台一键安装与自动启动工具（默认浏览器：Google Chrome）。

## 核心特性

- **高延迟网络耐受**：适配评教高峰期单次跳转/提交耗时 5~30 秒的场景，支持状态恢复与防重复跳转碰撞（不与提交完成后的网站自动返回冲突）。
- **重复教师/课程行精确识别**：针对每周评学问卷中同一教师、同一课程多次出现以及返回后表格列数变化（如「发放时间」列消失）的情况，不再误跳过未评行。
- **自动筛选「未评」与自动翻页**：自动操作表头「评价状态 → 未评」下拉筛选；评教完当前页后自动翻到下一页继续评教，自动避开「追加下一页」等干扰按钮。
- **自动检测登录并开始评教**：配合一键启动器打开学习通后，若未登录会等待并提示完成登录，登录成功后自动进入评价页开始评教；若已登录则直接开始评教。

## 一键安装与自动启动（推荐）

程序会自动完成：**检测/安装 Google Chrome → 检测/安装 Tampermonkey（油猴） → 触发脚本一键安装 → 自动打开学习通并开始评教**。

- **macOS**：双击 `一键安装_macOS.command`，或在终端运行：
  ```bash
  python3 install_userscript.py
  ```
- **Windows**：双击 `一键安装_Windows.bat`，或在命令行运行：
  ```bat
  py -3 install_userscript.py
  ```
- **Linux**：在终端运行：
  ```bash
  ./一键安装_Linux.sh
  ```

### 常用命令行参数

- `python3 install_userscript.py --check`：仅检测本机系统、Chrome 与油猴安装状态，不改动环境。
- `python3 install_userscript.py --skip-install`：已安装脚本时直接打开学习通并自动启动评教。
- `python3 install_userscript.py --no-launch`：仅安装/更新脚本，不自动打开学习通。

> **Chrome 首次使用提示**：在 Chrome 扩展管理页打开 Tampermonkey 的「详情」，确保开启 **「允许运行用户脚本」(Allow User Scripts)**，以便脚本正常注入与自动运行。

## 手动安装方式

1. 在 Google Chrome 中安装 Tampermonkey（油猴）扩展。
2. 新建脚本，将 `学习通评教优化版.user.js` 完整内容复制进去并保存。
3. 打开学习通进入「评价」页面，点击右下角悬浮面板的「开始自动评教」即可。
