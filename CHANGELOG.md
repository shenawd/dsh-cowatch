# Changelog

## v0.3.2（2026-12-19，本次发布）

副屏实测支持与稳定性修复（`package.json` 版本 `0.3.2`）。

### 修复与新增
- **副屏 `monitorIndex` 实测可用**：`live_worker.monitor_rect()` 原在枚举前调用 `SetProcessDPIAware()`；混合缩放（主屏 125% + 副屏 100%）下把副屏报成 4800×2700 @(4800,0)，超出 gdigrab 的桌面区域 (0,0)-(7680,2160)，`-video_size/-offset_x` 越界 → ffmpeg I/O error。改为保持 DPI-unaware，与 gdigrab 坐标一致：`monitor_rect(0)=(3072,1728,0,0)`、`monitor_rect(1)=(3840,2160,3840,0)`，副屏实测抓到 24 帧/4.5s、stop-command 干净退出。主屏路径不变。
- **抓屏失败不再拖崩 DSH 宿主**：`lib/live.js` 给 `child.stdin/stdout/stderr` 都加 `error` 监听，所有写 worker stdin 的地方改走 `sendWorkerStop()`（先查 destroyed/writable）；修复 worker 提前退出时写 `stop\n` 触发异步 EPIPE 未捕获异常、把宿主带崩的问题。
- **HUD 跟随所选屏幕**：`hud.ps1` 新增 `-MonitorIndex`（默认 0）；`Screen.AllScreens` 按左→右、上→下排序后选屏，副屏采集时 HUD 落在副屏右上角、不占主屏（`-MonitorIndex 1` 单测窗口 rect=(7536,8)-(7667,30)）；`lib/core.js` 的 `HudController.show(monitorIndex)` 传参，`lib/live.js` 传入当前 `monitorIndex`；离线 `cowatch_pack` 仍默认主屏。`hud.ps1` 保持 UTF-8 with BOM（Windows PowerShell 5.1 才能正确读中文注释）。
- 工具说明与 `package.json` 版本号更新到 0.3.2；行为/输出/返回字段不变。

### 保持不变
- 离线 `cowatch_pack` 规格不变；竖屏 240 判定/裁切、整屏 160×120、lossless JSON、单路采集限制不变。
- 默认 `monitorIndex=0` 的主屏行为与 v0.3.1b 一致。

## v0.3.1b（2026-12-19，本次发布）

v0.3.1 的修正构建（`package.json` 版本号保持 `0.3.1`；文档/标签称 v0.3.1b）。

### 修复
- **真实网页竖屏完全不裁（误判 landscape / no candidate）**：旧检测让行投影决定方向/高度；面对浅色平涂动画（天空/浅色底），行投影被切成碎段，best_run 只抓到下方角色带，高不足 72% → 误判 landscape。改为：
  - 竖屏优先走**列投影竖带**，不再依赖行投影；
  - 在竖带内/带边 ±2 块范围搜「最佳左右竖缝对」，命中则返回 full-height portrait 框（缝外扩半块，不内缩）；
  - 备用**仅梯度 E** 列带（应对模糊背景：背景梯度低、内容高）；
  - 门限 `edge_mean_min 50→18`、`edge_frac_min 0.50→0.60`（桌面壁纸+窗口 31/35 但贯穿 0.48/0.59，被贯穿度挡住）。
- **黑底奶油色片尾/平涂页 no_run**：新增「亮带+接缝」兜底（列均亮度连续竖带 + 左右黑→亮接缝校验；该路径不要求 fill）。真整屏片尾帧输出 139×240（44.48tk）。
- 回归 GT 更正：早先一张 3072×1728 截图是 DPI-unaware 的物理屏左上裁切块（非整屏缩放），基于它的 177×240 / IoU 0.967 / 56.64tk 结论已作废；改用真正的整屏截图回归（真实 3840×2160 动画页 → 143×240，IoU 0.946；cua 全屏缩略片尾页 → 139×240，IoU 0.971）。

### 保持不变
- 离线 `cowatch_pack` 规格/输出不变（160×120、6fps、WebP q80、25.6tk/张）。
- 横屏/窗内嵌/不确定 → 整屏 160×120（160×90+上下15）逐字节不变。
- `toLossless`、lossless JSON 修复、HUD 生命周期、单路采集、`framePath`/`latest.json` 等接口与 v0.2.x 兼容。

## v0.3.0（2026-12-19）

- 新增竖屏 240 档：高置信全屏竖屏 → 裁竖框、保持比例按高缩到 240，直接输出真实竖图（不补画布）；约 133–144×240、43.2–46.1tk/张（`round(w*h/750,2)` 按实际输出尺寸）。
- 新增 `autocrop_core.py`（检测 + `PortraitTracker` + `render_output` + `token_est`）。
- `live_worker.py` 以 640×360 分析帧为主；manifest/status 记 `mode/orientation/output_w/h/token_est/content/crop_rect`、portrait/full 计数与 switches。
- 黑场 hold；连续 3 帧确认才切 portrait；确认非竖屏连续 3 帧再切回 full。
- `monitorIndex` 参数预留（默认 0 主屏；>0 按 EnumDisplayMonitors 左→右枚举传 offset，v0.3.0 时未实测；v0.3.2 修复后实测）。
- 已知：v0.3.0 真实 B站网页复核（行投影版本）329 帧全 full——没切进竖屏（根因见 v0.3.1b）。**v0.3.0 的检测不要用于真实网页。**

## v0.2.1（2026-12-19）

- 新增 `toLossless` 统一清理五个工具返回对象（去 undefined、非有限数转 null），修复 DSH「invalid output: value is not lossless JSON」。
- `latestLive` 运行中字段补兜底。
- 真实网页两场旧试点（B站/抖音，整屏 160×120）机制跑通；竖屏内容仅约 51×90px，小字读不出 → 之后主人定档 240。

## v0.2.0（2026-12-19）

- 在离线 `cowatch_pack` 基础上新增实时陪看：`cowatch_live_start / latest / stop / status`。
- 主屏 gdigrab 6fps → 160×120 画布（160×90 + 上下15）→ WebP q80；每帧落盘、写 `latest.json`/`status.json`/`manifest.jsonl`。
- HUD「大肥鱼正在陪看中」：透明、无边框、置顶、鼠标穿透、不抢焦点；停止/异常/超时自动收起。
- 插件 dispose 兜底；只读截屏、不点键鼠、不上传。

## v0.1.x（自用雏形）

- `cowatch_pack` 离线打包器：本地视频 → 160×120 全彩、4:3 补边不裁、每 3 秒 18 帧（6fps）、WebP q80 → `frames/` + `manifest.json`/`manifest.csv` + tk 估算。
- HUD 守护（父进程消失/中断自动退出）、无窗口后台 worker、错误路径与清理。
