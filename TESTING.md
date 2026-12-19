# 测试说明（v0.3.2；含 v0.3.1b 回归）

自用初版，没有 CI、没有单元测试框架；以下是 2026-12-19 在本机 Windows 上的实测记录与可复现的通用自测。**内部回归用到的真实网页截图/采集帧含平台内容，未随仓库发布**；公开包只带不依赖私有素材的通用脚本。

## 一、公开自测脚本（随包）

```powershell
# 离线打包：需要自备 mp4；COWATCH_HUD=0 可关 HUD；COWATCH_OUT 可改输出目录
node test/run-test.mjs .\your_video.mp4
node test/verify-package.mjs <packageDir>       # manifest/文件/字节/tk/时间轴/WebP 头校验

# 实时采集：约 10 秒，抓当前主屏并弹 HUD（先确认桌面允许录屏；会写到临时目录）
node test/live-selftest.mjs                     # 检查 lossless JSON + start/latest/status/stop
node test/live-selftest2.mjs                    # 同类第二版自检（可选）
```

> `test/run-test.mjs` 需要 PATH 里有 ffmpeg/ffprobe/python+Pillow，或先用环境变量 `COWATCH_FFMPEG`/`COWATCH_FFPROBE`/`COWATCH_PYTHON` 指定路径。脚本会按 `DEFAULT_CONFIG` 走；若你的 DSH 宿主只从 cordis config 传配置，可自行在脚本里传入 cfg。

## 二、内部回归（不随包发布；结果记录）

### 1. 合成场景状态机（43 帧序列，640×360 分析帧）

序列覆盖：纯黑两侧 9:16 竖屏、模糊背景竖屏、整屏横屏、横屏窗内嵌、桌面负例、黑场。

结果：
- 7 次切换全部正确（V_BLACK↔V_BLUR↔H_FULL↔H_WINDOW↔…），切换延迟 2 帧 ≈ 0.33s；
- V_BLACK（纯黑侧）→ 136×240；V_BLUR（模糊底）→ 143×240（v0.3.1b 实测 43.76–45.76tk 区间）；H_FULL 竖屏/横屏整屏 → 160×120 且与旧版逐字节一致；H_WINDOW 稳定后整屏；DARK 黑场 hold、无误切；
- 桌面负例（壁纸+应用窗口）12 帧：候选被贯穿度门槛挡住，全程 full、0 切换；
- 注：v0.3.1b 因缝外扩/阈值为 18/0.60，合成样输出宽度有小幅变化（136–143×240），均按实际输出 w×h/750 计 token。

### 2. 真实整屏截图回归（v0.3.1b；截图未随包）

**重要更正**：早期一张 3072×1728「B站截图」实际是 DPI-unaware 的物理屏左上裁切块（屏 3840×2160，右 768/下 432 被切），不是整屏缩放。基于它的 GT/IoU（0.967、rect≈[264,0,528,360]、输出 177×240、aspect 0.703、56.64tk）全部作废。

| 样本（真实整屏，等比缩 640×360 分析） | 结果 |
|---|---|
| B站网页全屏动画页（DPI-aware 3840×2160；亮区列 1313..2527，宽 1215=31.6%，aspect≈0.5625=9:16，居中） | detect → portrait `[213,0,427,360]`，path `column-band+seam-pair`；左右缝 x=219/421，均值 193.5/166.2、贯穿 1.0/1.0；与 GT `[218.8,0,421.3,360]` **IoU 0.946**；tracker 3 帧后 portrait；输出 **143×240、45.76tk** |
| B站网页全屏奶油色片尾页（cua 整屏缩略 1708×961；几乎无纹理） | 原 v0.3.1 的列带+缝对 no_run → v0.3.1b 亮带兜底 → portrait `[216,0,424,360]`（path `bright-band+seam`），GT `[219,0,421,360]`，**IoU 0.971**；输出 **139×240、44.48tk** |
| 旧 3072×1728 裁切 PNG（仅记录，不作 GT） | 仍会命中 `[268,0,533,360]`→177×240，但输入本身缺底部 20%，结论作废 |
| 抖音 Hindsight 旧 160×120 帧放大到 640×360（仅形态近似，不是真实 640 截图） | portrait `[214,0,426,360]` → 141×240、45.12tk（真实抖音页面实测见下） |
| 抖音像素小魔女形态（旧 160×120 帧放大近似：紫蓝模糊底+中央像素画） | 仍判 landscape/row-full，**不切**（放大后边界缝均值约 7–12<18）；真实 640 该形态未实测，不能保证 |
| 当前桌面 640×360 | 候选被贯穿度挡住，全程 full 160×120，0 切换 |

### 3. 桌面实时自采（v0.3.1b）

当前桌面（壁纸+DSH 窗口，非网页）：37 帧 / 6.0s span / 6.61s / 6.01fps，全 full 160×120、25.6tk，lossless JSON 0 错，HUD shown→hidden，stop 后 HUD 窗口/worker/ffmpeg 无残留。

### 4. 真实网页实测（v0.3.1b 已装后）

#### B站 · 竖屏视频（网页全屏，动画+片尾循环）
- 339 帧 / 2,190,754 B / 56.98s / 6.02fps；**framesPortraitCrop=337、framesFull=2**；switches 只有一次：第 2 帧确认后 full→portrait；末帧 #338 为 143×240/45.76tk；总 tokens 估 15,376.32、均 45.36。
- 尺寸：139×240（44.48tk）75 帧（多为奶油片尾页）；143×240（45.76tk）262 帧（动画页）。
- 读图：大标题「我们接力击掌吧」清楚；五只鲸鱼/衣服色/动作清楚；底部大字清楚；彩色名字标签胶囊明显但小字发虚；小副标题、底部第二行说明小字读不全。片尾 139×240：大标题「片尾演出表」、角色主字、粉红「屏幕前的你」与底部「下一棒，轮到你啦」可读；幕后小字发虚。
- 裁切边界：内容完整（五鲸全身连脚、底部字都在）；无两侧页面/按钮/广告混入；左右各约 3–4px 窄黑边（裁框块余量），上下无黑边。HUD shown→hidden、收尾窗/进程/Edge 全 0。帧间隔 min129/median168/max216ms。

#### 抖音 · Hindsight 文档视频（真实网页，模糊底+右侧互动栏）
- 341 帧 / 2,158,798 B / 57.32s / 6.00fps；**framesPortraitCrop=339、framesFull=2**；唯一一次切换 [2, portrait]；#0–1 为起抓暂停时 full，之后一直 portrait 到末帧 #340。输出为主 139×240（44.48tk）335 帧，另 3 帧 133×240、1 帧 136×240（同一段内动态宽度）；均 44.35tk，总估 15,123.2tk。
- 读图：大标题「最强长期记忆系统」最清楚；「内存性能与准确性」「内存类型」「三种操作」等小标题、蓝色 Hindsight 横幅、底部账号、四根对比条清楚；部分烧录字幕 4× 能辨、原生偏糊；正文小字、图表模型名/百分比数字、徽章/链接/页脚读不全。
- 边界：内容上下完整，无互动栏/弹幕控制条混入；左右各约 3–4px 为全屏页模糊背景窄条（外扩半块所致），与 B站场同级。HUD/前台探针独立核验通过（可见 HUD 全程恰 1 窗、前台始终浏览器 0 次切换、收尾无回弹）；worker/ffmpeg/Edge 最终 0。

#### 直播页（额外确认，非原计划；页面原布局不保证）
- **抖音竖屏直播（保留直播页原布局）**：279 帧 / 2,007,036 B / 47.04s / 5.994fps；framesPortraitCrop=274、framesFull=5；switches [[2,portrait],[93,full:uncertain-no-candidate],[96,portrait]]。输出以 137×240（43.84tk）为主，tokens 总估 12,140.16、均 43.51。内容主体（牦牛群、石墙、雪山）清楚可辨。**已知问题**：①底部混入直播间礼物/功能条约 8–9px（全高裁切，未做纵向 UI 裁切）；②#93–95 约 0.5s/3 帧短暂回退（剧烈运动模糊/暗帧连续 3 帧无候选 → full；再连续 3 帧确认 → portrait）。
- **B站竖屏直播（保留直播页原布局）**：259 帧 / 747,350 B / 43.64s；**全 full 160×120、0 切换**。检测到候选 `[180,0,384,360]`，但右边界接暗色模糊底，右缝均值 2.9 / 贯穿 0.03；左缝 48.8 / 贯穿 0.53；不满足门槛 → candidate-not-vertical → 安全回退。**未通过。**
- **抖音横屏直播**：按设计走 full 160×120；本轮实测记录以群聊/内部报告为准。

### 5. 副屏实测（v0.3.2，2026-12-19 21:00–21:10）

- **环境**：Windows 11，RTX 5070 Ti。主屏 DISPLAY1 = 3072×1728（125% 缩放，物理 3840×2160）；新接便携屏 DISPLAY2 = 3840×2160 @100%，位于主屏右侧（物理起点 x=3840）。gdigrab 报的桌面窗口区域为 (0,0)-(7680,2160)；在 Python 中直接 `SetProcessDPIAware()` 后 EnumDisplayMonitors 会报主屏 3840×2160、副屏 4800×2700 @(4800,0)（后者超出 gdigrab 桌面窗口，故 v0.3.1b 的副屏抓屏失败：`Capture area (4800,0),(9600,2700) extends outside window area (0,0),(7680,2160)`）。
- **稳定性回归**：上条失败时 worker 已退出，`failStart()` 再写 `stop\n` 触发异步 EPIPE；旧代码未监听子进程管道 error，DSH 宿主被带崩（已向主人说明并修复）。修复：`lib/live.js` 三管道 `error` 监听 + `sendWorkerStop()`（仅 destroyed=false && writable 才写）。
- **monitor_rect 单测**：修复后 `monitor_rect(0)=(3072,1728,0,0)`、`monitor_rect(1)=(3840,2160,3840,0)`（DPI-unaware，与 gdigrab 一致）。
- **live_worker.py 单跑（保持 stdin 打开 4.5s，再发 stop）**：`--monitor-index 1` → 24 帧 / 3288B / frames_full=24 / 6fps；`screen=[3840,2160]`、`monitor_offset=[3840,0]`、`monitor_index=1`、error=None、stop_reason=stop-command。副屏此时是黑桌面（仅底部居中的小任务栏图标），所以全部按设计回退 full 160×120。
- **hud.ps1 单跑 `-ParentPid <测试壳> -MonitorIndex 1`**：READY（456ms）→ 发 `show` → HUD_SHOWN（466ms）→ 查到 `CowatchHud` 窗口 `hwnd=790298 visible=True rect=(7536,8,7667,30) w=131 h=22`（落在副屏右上角，远在主屏右边界 3072/3840 之外；主屏无 HUD）→ `hide` HUD_HIDDEN → `exit` HUD_EXIT，退出码 0、stderr 空。
- **端到端（直接用 Node 调 `lib/live.js` 的 startLive→statusLive→latestLive→stopLive`，绕过 DSH 工具层，避免再次崩宿主）**：runDir `live_20261219-211010_m1_e2e_harness`（本机留档，未随包）；START ok、screen=[3840,2160]、hud=shown、首批 sample 2 帧；运行约 2.6s 查询到 HUD 窗口可见 `rect=(7536,8,7667,30)`；STOP：frames=24、bytes=3600、mode=full、160×120、stop_reason=stop-command、hud=shown→hidden；收尾无 worker/ffmpeg/HUD 残留。
- **DSH 工具层复测（主人 21:15:48 重启加载 v0.3.2 后）**：`cowatch_live_start({label:"m1_dsh_ok", monitorIndex:1, maxSeconds:20})` 返回「实时陪看已开始（新开一路）」、屏幕 3840×2160、HUD shown；运行中（status frames=35、21:16:56）查到 CowatchHud 窗口 rect=(7536,8,7667,30) 在副屏右上角；`cowatch_live_latest` 返回 #49；`cowatch_live_stop`：**72 帧 / 10,800 B / 12.45s / 全 72 帧 full 160×120 / tokens≈1843.2 / stop-command / HUD shown→hidden**（runDir `live_20261219-211649_m1_dsh_ok`）。停止后复查：worker/ffmpeg 进程 0、可见 CowatchHud=0、DSH 宿主保持运行（未崩）。
- **结论**：副屏（monitorIndex=1）抓屏、HUD 跟随副屏、正常停止/无残留通过；失败路径已加固；DSH 工具层复测通过。**副屏真实竖屏 240 实测（21:20:21–21:20:33）**：在 DISPLAY2 播自有竖屏视频 `bili_highfive_BV1pumZzuEo1.mp4`（480×852，20.4s；ffplay 无边框窗口 1216×2160 居中，窗口 rect 5152,0–6368,2160，非独占全屏）；`cowatch_live_start({label:"m1_portrait", monitorIndex:1, maxSeconds:12})` → runDir `live_20261219-212021_m1_portrait`：**65 帧 / 11.28s / 347,250B / frames_portrait_crop=63、frames_full=2**；switches 为 #[2,portrait,portrait-candidate]（#0–1 full、#2 起 portrait）；末帧 **143×240**（portrait-crop，crop_rect=[213,0,427,360] on 640×360，token≈45.76/帧，tokens_est_total=2888.0）；stop-command、HUD shown→hidden、无残留。看帧 #64：大标题「我们接力击掌吧」、五只鲸鱼、色条清楚；#16 片尾大标题可辨、小字发虚（源视频本身仅 480×852，比真实网页 4K 源软）。**测试伪影**：窗口播放时副屏底部任务栏小图标被一起抓进画面最底一小条（独占全屏/隐藏任务栏就不会有，不是算法裁错）；没有把主屏/别的窗口裁进去。**未单独测**：副屏上真实网页（B站/抖音）全屏竖屏；3 块及以上显示器、副屏位于左/上、副屏竖放、HDR/其他 DPI 组合未测。

## 三、为什么没有把所有回归脚本放进仓库

- 内部 `validate_autocrop.py` 依赖私有真实截图、旧采集帧、Windows 字体与绝对路径；公开后无法直接运行，且有隐私风险 → 不随包发布，只保留结论。
- 公开包内的 `test/` 只保留通用自测；如要复现内部回归，需要自备对应形态的整屏截图并按 `README` 的规则自写断言。

## 四、已知未测 / 待办

- ~~`monitorIndex>0` 副屏采集、HUD 跟随副屏未实测~~ ✅ v0.3.2 已测（见第 5 节：桌面/整屏、DSH 工具层、副屏真实竖屏 240 本地视频）；真实网页在副屏上的竖屏 240 仍未单独测。
- 三块及以上显示器、副屏在左/上、不同 DPI/缩放组合、Windows 版本矩阵未测。
- 长时（>2 分钟/多小时）稳定性、多路并发、异常杀进程极端场景未充分压测。
- 抖音像素小魔女「紫蓝模糊底+中央像素画」真实 640×360 未测（旧帧放大不切）。
- 直播页底部 UI 裁切、回退 hold 策略未实现（需另做 v0.3.2 并补真实整屏截图回归）。
