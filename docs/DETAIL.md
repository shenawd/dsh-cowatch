# 实现细节（dsh-cowatch v0.3.1b）

## 文件结构

```
dsh-cowatch/
├─ package.json            # ESM 包 + DSH bundle 声明（cordis.patch.yml）
├─ index.js                # DSH Host 工具注册与返回文本
├─ cordis.patch.yml        # 插入 dsh-cowatch 插件（Host-only，无 UI 页面）
├─ lib/
│  ├─ core.js              # 离线打包核心 + HUD 控制器 + DEFAULT_CONFIG
│  ├─ live.js              # 实时采集生命周期：start/latest/status/stop
│  └─ json-safe.js         # toLossless：去 undefined / 非有限数 → null，保证 lossless JSON
├─ worker.py               # 离线打包 worker：ffmpeg 抽帧 → Pillow WebP → manifest
├─ live_worker.py          # 实时抓屏 worker：gdigrab → 640×360 分析帧 → 裁切/回退 → WebP
├─ autocrop_core.py        # 竖屏检测、PortraitTracker 状态机、输出渲染、token 估算
├─ hud.ps1                 # PowerShell WinForms 透明置顶 HUD「大肥鱼正在陪看中」
├─ locale/*.json, icon.svg
├─ test/                   # 通用自测脚本（需自备视频/桌面）
├─ docs/DETAIL.md, README.md, CHANGELOG.md, TESTING.md, LICENSE
```

## 数据流

### 离线 `cowatch_pack`
1. `lib/core.js` 取 `DEFAULT_CONFIG`（可被 DSH config 覆盖），起 `worker.py`（`CREATE_NO_WINDOW`）。
2. `worker.py` 调 `ffprobe` 取源尺寸/时长 → `ffmpeg fps=6` 输出 RGB24 rawvideo → Pillow 逐帧缩到 160×120 画布（4:3 补黑边不裁）→ WebP q80 写入 `frames/frame_%05d.webp`。
3. 写 `manifest.json` / `manifest.csv`（每帧 index/t/src_t/file/bytes、规格、合计、timing）。
4. HUD 在开始/结束/出错/中断时由 `HudController` 与看门狗管理。

### 实时 `cowatch_live_*`
1. `lib/live.js` 建 `runDir`（默认系统临时目录 `cowatch-live/live_<stamp>[_label]`），起 `live_worker.py`，stdin 传控制命令。
2. `live_worker.py` 用 `ffmpeg -f gdigrab -framerate 6 -i desktop`（Windows）抓主屏 → 缩到 640×360 RGB24 分析帧（rawvideo pipe）→ `autocrop_core.detect_content` + `PortraitTracker` → `render_output` → WebP q80。
3. 每帧落 `frames/frame_%05d.webp`，同时写 `manifest.jsonl`、`latest.json`（最新帧路径/索引/捕获时间/帧龄）、`status.json`（运行状态/帧数/字节/模式计数/switches/屏幕信息）。
4. `lib/live.js` 负责 HUD、超时（`maxSeconds`）、停止清理（stdin `stop` → worker 收尾 → 杀树兜底）；Node 管道断开/worker 退出时 worker 会结束后台 ffmpeg。

## 竖屏检测（`autocrop_core.py`）

- 分析帧 640×360；12px 块（53×30 网格，实际只用 53 列 × 30 行）。
- 每块：
  - `E`：块内平均梯度幅值（`|gx|+|gy|`），`S`：块内灰度标准差；
  - `thr = min(max(0.6, 0.18*p99(E)), 6.0)`；`active = (E>thr) | (S>7)`；
  - `col = active.mean(axis=0)` 列投影；`row = active.mean(axis=1)` 行投影。
- **竖屏优先路径**（v0.3.1b）：
  1. 用列投影 `best_run(col)` 得竖带（允许≤3 列间隙），得 xA..xB；同时算仅梯度 E 的活动列 `E > max(1.0, 0.25*p99(E))` 的竖带作为第二个候选带。
  2. 对每个候选带，在 `[xA-2块, xB+2块]` 内枚举所有列对 (xl, xr)：要求宽 `0.16W..0.62W`、宽/高 `0.40..0.90`、中心在 `W/2±0.14W`；按 `(meanL+meanR)*(min(fracL,1)+min(fracR,1))` 选最佳接缝对（`mean` 为相邻列平均灰度差；`frac` 为 |差|>10 的行占比）。
  3. 最佳对满足 `mean≥18` 且 `frac≥0.60` → 返回 `rect=[xl-半块, 0, xr+半块, H]`、`orientation='portrait'`、`path='column-band+seam-pair'`。
  4. **亮带兜底**：若以上无命中，计算每列平均亮度 `gcol`；把 `gcol > max(12, 0.15*max(gcol))` 的连续列（间隙≤2）作为亮带；宽/比例/居中同上，再在带两端 ±1 块内找最强列缝，满足 mean≥18、frac≥0.60 → `rect=[xa-2, 0, xb+1+2, H]`、`path='bright-band+seam'`（该路径跳过 fill 门槛）。
  5. 都未命中 → 走原有行/列投影横屏/整屏逻辑：整屏（内容填充≥75%）→ full；横屏候选 → landscape；窗口内嵌等 → row-run 框；否则 `ok:false`。
- **`PortraitTracker` 状态机**：
  - 对候选再做完整校验：高度≥72%H、宽/高 0.40–0.90、宽 0.16–0.62W、居中±14%W、`fill≥0.45`（bright-band 除外）、左右接缝 mean≥18、frac≥0.60；
  - full→portrait 需连续 3 帧同模式候选（IoU≥0.75）；
  - portrait→full 需连续 3 帧非竖屏/不确定（`pending.count >= confirm_frames`）；切换发生在第 3 帧；
  - `low_energy` 候选：保持当前状态；`no candidate`：按非竖屏处理（会累计）。
- **输出**：
  - portrait：裁 `rect`，按高缩到 240（LANCZOS），不补画布；`output_w = round(crop_w * 240/crop_h)`；token=`round(w*h/750,2)`；
  - full：整屏按比例缩到 160×90 内容区，贴到 160×120 画布（上下各 15 黑边），token=25.6；
  - 实测 portrait 宽度：9:16 内容约 133–143×240（因半块外扩、动态缝位置）；B站真实动画页 143×240；奶油片尾页 139×240；抖音文档页多为 139×240，个别 133/136×240。

## 配置与默认值

- `lib/core.js` 的 `DEFAULT_CONFIG`：`ffmpegPath`/`ffprobePath`/`pythonPath`/`powershellPath` 默认走 PATH（`ffmpeg`/`ffprobe`/`python`/`powershell.exe`），也可用 `COWATCH_FFMPEG`、`COWATCH_FFPROBE`、`COWATCH_PYTHON`、`COWATCH_POWERSHELL` 环境变量指定。
- `outRoot` 默认 `<系统临时目录>/cowatch-packages`（`COWATCH_OUT` 可覆盖）；`liveOutRoot` 默认 `<系统临时目录>/cowatch-live`（`COWATCH_LIVE_DIR` 可覆盖）。
- 插件 `config` 中同名键覆盖默认值；`cordis.patch.yml` 只负责插入插件。

## 产物格式

离线帧包：
```
<outRoot>/<stem>_<start>-<end>s_<stamp>/
  manifest.json   # schema cowatch-manifest/1：spec/counts/token/frames/timing
  manifest.csv    # index,t_sec,src_t_sec,file,bytes
  frames/frame_00000.webp ...
```
实时 `runDir`：
```
<liveOutRoot>/live_<stamp>[_<label>]/
  frames/frame_%05d.webp
  latest.json     # frame_index/frame_file/captured_iso/mode/orientation/output_w/h/token_est/content/crop_rect/candidate_*/edge_*
  status.json     # running/state/frames/bytes/tokens_est_total/frames_portrait_crop/frames_full/switches/...
  manifest.jsonl  # 每帧一条
```

## 延伸与注意

- `monitorIndex` 默认 0=主屏，1、2…按左→右枚举副屏（v0.3.2 起双屏实测；抓屏坐标保持 DPI-unaware，与 gdigrab 对齐；HUD 跟随所选屏右上角）。
- 全屏竖屏假设 y=0..H；未实现纵向底边 UI 裁切（直播页底部礼物条等会保留）。
- HUD 是屏幕像素的一部分：HUD 跟随所选屏、落在该屏右上角（在副屏看时不占主屏）；在 full 模式下如果 HUD 落在抓屏区域内可能出现在画面右上；在 portrait 模式下若 HUD 落在裁框之外则不会。
- 采集/打包均不联网、不调外部接口；所有帧只落本机。
