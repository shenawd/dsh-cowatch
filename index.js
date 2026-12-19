// DSH Host-only 工具插件：陪看打包器（cowatch_pack）+ 实时陪看（cowatch_live_start / latest / stop / status）
// 离线打包：本地视频 → 120P全彩 6fps WebP80 帧包 + manifest + tk。
// 实时陪看：主屏（正常可见 Edge/播放器正在播的页面）边播边抓 → 同样的 120P全彩 6fps WebP80，每帧落盘，随时取最新一帧。
// 全程屏幕右上角一行「大肥鱼正在陪看中」（透明/无边框/置顶/鼠标穿透/不抢焦点）；结束或出错自动收起；不弹视频窗、不上传。
import { packVideo, stopHud, DEFAULT_CONFIG } from './lib/core.js'
import { startLive, latestLive, statusLive, stopLive, disposeLive } from './lib/live.js'
import { toLossless } from './lib/json-safe.js'

export const name = 'dsh-cowatch'
export const inject = ['tools']

const TOOL_DESCRIPTION = [
  '陪看打包器（离线）：给一个本地视频路径（可带起止秒），在后台无窗口把画面打成「120P 全彩 160×120、4:3 补边不裁、每3秒均匀18帧(6fps)、WebP 质量80」的帧包：包目录/frames/*.webp + manifest.json（每帧秒数/帧路径/字节）+ tk 估算（25.6 tk/张、153.6 tk/秒、9,216 tk/分）。',
  '打包开始到结束，屏幕右上角会显示一行「大肥鱼正在陪看中」（透明、无边框、置顶、鼠标穿透、不抢焦点）；结束/出错自动收起。不弹视频窗、不上传、不改原视频。',
  '返回：包目录、帧数、总字节、平均字节、tk、起止时间、HUD 状态。',
].join('\n')

const LIVE_START_DESC = [
  '实时陪看 v0.3.2 · 开始采集：对所选显示器（默认主屏，可传 monitorIndex 选副屏；比如正常可见的 Edge 正在播放网页视频）边播边抓，6fps、WebP 质量 80；每帧落盘 <runDir>/frames/frame_%05d.webp，并持续更新 latest.json / status.json / manifest.jsonl。',
  '画幅自适应：**高置信全屏竖屏**（居中、占屏高≥72%、宽高比0.40–0.90、左右边界清晰；连续3帧确认）→ 裁竖框、保持比例按高缩到 **240**，直接输出真实竖图（9:16≈135–144×240，不补画布；token≈w*h/750，约43.2–46.1/张）；其余（横屏/窗内嵌/半屏/拿不准/边界不锐）→ 整屏 160×120 画布（160×90+上下15黑边，与旧版一致，25.6tk/张）；黑场 hold 上一状态；确认非竖屏连续3帧才切回整屏。',
  '采集期间所选屏幕右上角一行「大肥鱼正在陪看中」（透明、无边框、置顶、鼠标穿透、不抢焦点；HUD 跟随 monitorIndex 落在同一块屏，不占主屏），不弹视频/预览窗、不点键鼠、不上传；停止/异常/超时会收 HUD 并清掉抓屏进程。',
  '参数（都可省）：label（run 目录后缀，便于认场次）、maxSeconds（最长采集秒数，默认 1800，到点自动停）、monitorIndex（默认 0=主屏；1、2…按左→右枚举副屏，已实测混合 DPI 的双屏）。已经在采时沿用原 runDir，不会另开一路。',
  '返回 runDir、最新帧路径、帧数、fps、HUD 状态等。之后每约 3 秒调 cowatch_live_latest 取最新帧；结束务必调 cowatch_live_stop。',
].join('\n')

const LIVE_LATEST_DESC = [
  '实时陪看 · 取最新帧：默认取正在进行的这次采集（也可传 runDir 看某次采集）。返回最新一帧的绝对路径 framePath、frameIndex、capturedIso（源帧被抓到的本地时间）、frameAgeMs、bytes、已采帧数 framesTotal、running 等。',
  '接着用 read_image 打开 framePath 看画面。建议每约 3 秒调一次；同一 frameIndex 说明还没有新帧。不读帧、不发图、不上传。',
].join('\n')

const LIVE_STOP_DESC = '实时陪看 · 停止：收 HUD、停抓屏（ffmpeg 与 worker）、清定时器；返回这次采集的 runDir、帧数、总字节、时长、最新帧、HUD 状态。幂等（没在采集会直接说明）。结束采集一定要调它，别让 HUD/抓屏挂着。'
const LIVE_STATUS_DESC = '实时陪看 · 状态：看当前（或指定 runDir）是否正在采集、帧数、最近一帧时间/距现在多久、runDir、HUD、抓屏进程等。'

function renderPack(value) {
  const v = value || {}
  if (!v.ok) {
    return [`陪看打包失败：${v.error || '未知错误'}`, v.packageDir ? `包目录（半成品）：${v.packageDir}` : '', v.hud ? `HUD：${v.hud}` : ''].filter(Boolean).join('\n')
  }
  return [
    `陪看打包完成：${v.frames} 帧`,
    `包目录：${v.packageDir}`,
    `总字节：${v.totalBytes} B（平均 ${v.avgBytes} B/张）`,
    `时间：${v.clip.startSec}s → ${v.clip.endSec}s（${v.clip.durationSec}s）；帧 t=${v.firstT}s…${v.lastT}s`,
    `tk 估算：${v.tokenTotal} tk（25.6/张 × ${v.frames}；153.6 tk/秒；9,216 tk/分）`,
    `画布：160×120，内容 ${v.canvas.width}×${v.canvas.height}，左右各 ${v.canvas.pad_x}、上下各 ${v.canvas.pad_y} 黑边（上 ${v.canvas.pad_y} / 下 ${120 - v.canvas.height - v.canvas.pad_y}）`,
    `规格：120P全彩·不量化 · 6fps · WebP q80 · 每3秒18帧`,
    `HUD：${v.hud}`,
    `耗时：${v.elapsedSec}s`,
  ].join('\n')
}

function renderLiveStart(v) {
  const x = v || {}
  if (!x.ok) return [`实时陪看没起来：${x.error || '未知错误'}`, x.runDir ? `runDir：${x.runDir}` : '', x.hud ? `HUD：${x.hud}` : '', x.stderr ? `stderr：${String(x.stderr).slice(-300)}` : ''].filter(Boolean).join('\n')
  return [
    `实时陪看已开始（${x.alreadyRunning ? '已在跑，沿用这一路' : '新开一路'}）`,
    `runDir：${x.runDir}`,
    `最新帧：${x.latestFrame}（#${x.frameIndex}，${x.capturedIso}，${x.bytes} B；已有 ${x.frames} 帧）`,
    `当前画幅：${x.mode || 'full'}（${x.orientation || '?'}）${x.outputW && x.outputH ? ' · ' + x.outputW + '×' + x.outputH : ''}${x.tokenEst != null ? ' · token≈' + x.tokenEst + '/张' : ''} · 6fps · WebP q80；屏幕 ${x.screen || '?'}，最长 ${x.maxSeconds}s`,
    `规则：高置信全屏竖屏→裁竖框按高240输出真实竖图；横屏/窗内嵌/拿不准→整屏160×120画布（160×90+上下15）不变。`,
    `HUD：${x.hud}`,
    `下一步：每约 3 秒调 cowatch_live_latest 拿最新帧（read_image 打开它）；结束调 cowatch_live_stop。`,
  ].join('\n')
}

function renderLiveLatest(v) {
  const x = v || {}
  if (!x.ok) return [`取最新帧失败：${x.error || '未知错误'}`, x.runDir ? `runDir：${x.runDir}` : ''].filter(Boolean).join('\n')
  return [
    `最新帧 #${x.frameIndex}：${x.framePath}`,
    `当前画幅：${x.mode || '?'}（${x.orientation || '?'}）${x.outputW && x.outputH ? ' · ' + x.outputW + '×' + x.outputH : ''}${x.tokenEst != null ? ' · token≈' + x.tokenEst + '/张' : ''}${x.content ? ' · 内容 ' + x.content.join('×') : ''}`,
    `捕获时间：${x.capturedIso}（距今 ${x.frameAgeMs} ms）；${x.bytes} B；本次已采 ${x.framesTotal} 帧；${x.running ? '采集进行中' : '采集未运行（读的是已结束的 runDir）'}`,
    `用 read_image 打开上面这个 framePath 看画面。约 3 秒后再取一次；frameIndex 没变就是还没新帧。`,
  ].join('\n')
}

function renderLiveStop(v) {
  const x = v || {}
  if (!x.ok) return `停止实时陪看失败：${x.error || '未知错误'}`
  if (x.running === false && x.note) return x.note
  return [
    `实时陪看已停止：${x.frames} 帧 / ${x.bytes} B（均 ${x.avgBytes} B/帧）/ 时长 ${x.durationS}s`,
    `画幅统计：竖屏裁切 ${x.framesPortraitCrop ?? '?'} 帧 / 整屏 ${x.framesFull ?? '?'} 帧；末帧 ${x.mode || '?'}（${x.orientation || '?'}）${x.outputW && x.outputH ? ' ' + x.outputW + '×' + x.outputH : ''}${x.tokenEst != null ? ' token≈' + x.tokenEst + '/张' : ''}；累计 token 估算≈${x.tokensEstTotal ?? '?'}`,
    `runDir：${x.runDir}`,
    `最新帧：${x.latestFrame || '（无）'}（#${x.latestFrameIndex == null ? '?' : x.latestFrameIndex}，${x.lastCaptureIso || '?'}）`,
    `HUD：${x.hud}；停止原因：${x.stopReason || '?'}`,
    x.error ? `错误：${x.error}` : '',
  ].filter(Boolean).join('\n')
}

function renderLiveStatus(v) {
  const x = v || {}
  if (!x.ok) return `查状态失败：${x.error || '未知错误'}`
  if (x.note) return x.note
  return [
    `实时陪看状态：${x.running ? '采集中' : '未在采集'}（${x.state || '?'}）`,
    `runDir：${x.runDir}`,
    `帧数：${x.frames ?? 0}；总字节：${x.bytes ?? 0}；目标 ${x.targetFps || 6}fps；最近一帧：${x.latestFrameIndex == null ? '（还没有）' : '#' + x.latestFrameIndex} ${x.lastCaptureIso || ''}（距今 ${x.lastCaptureAgeMs ?? '?'} ms）`,
    `画幅：当前 ${x.mode || '?'}（${x.orientation || '?'}）${x.outputW && x.outputH ? ' ' + x.outputW + '×' + x.outputH : ''}${x.tokenEst != null ? ' token≈' + x.tokenEst + '/张' : ''}；竖屏 ${x.framesPortraitCrop ?? '?'} 帧 / 整屏 ${x.framesFull ?? '?'} 帧；累计 token 估算≈${x.tokensEstTotal ?? '?'}`,
    `HUD：${x.hud || '?'}；worker ${x.workerAlive ? '在' : '不在'}；started ${x.startedIso || '?'}；ended ${x.endedIso || '-'}`,
    x.error ? `错误：${x.error}` : '',
  ].filter(Boolean).join('\n')
}

const OK_OUTPUT = {
  schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean' } }, required: ['ok'] },
}

export function apply(ctx, config) {
  const cfg = { ...DEFAULT_CONFIG, ...(config || {}) }
  const disposers = []
  try {
    disposers.push(ctx.tools.register({
      name: 'cowatch_pack',
      description: TOOL_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          video: { type: 'string', description: '本地视频文件绝对路径（ffmpeg 能读的格式，如 mp4）。只读，不改原文件。' },
          start: { type: 'number', description: '起始秒（从片头算），默认 0。' },
          end: { type: 'number', description: '结束秒（从片头算），默认到片尾；传了超出时长的会压到片尾。' },
        },
        required: ['video'],
        additionalProperties: false,
      },
      output: { ...OK_OUTPUT, render: (_args, value) => [{ type: 'text', text: renderPack(value) }] },
      execute: async (args) => toLossless(await packVideo(args || {}, cfg)),
    }))
  } catch (e) {
    console.warn('[dsh-cowatch] register cowatch_pack failed: ' + (e && e.message))
  }

  // ---- 实时陪看四件套 ----
  try {
    disposers.push(ctx.tools.register({
      name: 'cowatch_live_start',
      description: LIVE_START_DESC,
      parameters: {
        type: 'object',
        properties: {
          label: { type: 'string', description: '可选：run 目录后缀标签（如 bilibili、douyin、test），只留字母数字汉字短横线，最多 32 字。' },
          maxSeconds: { type: 'number', description: '可选：最长采集秒数（5–7200），默认 1800；到点自动停止并收 HUD。' },
          monitorIndex: { type: 'number', description: '可选：显示器序号，默认 0=主屏；1、2…按左→右枚举副屏（已实测双屏；HUD 跟随所选屏）。' },
        },
        additionalProperties: false,
      },
      output: { ...OK_OUTPUT, render: (_args, value) => [{ type: 'text', text: renderLiveStart(value) }] },
      execute: async (args) => toLossless(await startLive(args || {}, cfg)),
    }))
    disposers.push(ctx.tools.register({
      name: 'cowatch_live_latest',
      description: LIVE_LATEST_DESC,
      parameters: {
        type: 'object',
        properties: { runDir: { type: 'string', description: '可选：指定某次采集的 runDir；省略＝当前正在进行的这次。' } },
        additionalProperties: false,
      },
      output: { ...OK_OUTPUT, render: (_args, value) => [{ type: 'text', text: renderLiveLatest(value) }] },
      execute: async (args) => toLossless(await latestLive(args || {}, cfg)),
    }))
    disposers.push(ctx.tools.register({
      name: 'cowatch_live_stop',
      description: LIVE_STOP_DESC,
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: { ...OK_OUTPUT, render: (_args, value) => [{ type: 'text', text: renderLiveStop(value) }] },
      execute: async () => toLossless(await stopLive({}, cfg)),
    }))
    disposers.push(ctx.tools.register({
      name: 'cowatch_live_status',
      description: LIVE_STATUS_DESC,
      parameters: {
        type: 'object',
        properties: { runDir: { type: 'string', description: '可选：指定某次采集的 runDir；省略＝当前这次（或没有采集时直接说没有）。' } },
        additionalProperties: false,
      },
      output: { ...OK_OUTPUT, render: (_args, value) => [{ type: 'text', text: renderLiveStatus(value) }] },
      execute: async (args) => toLossless(await statusLive(args || {}, cfg)),
    }))
  } catch (e) {
    console.warn('[dsh-cowatch] register live tools failed: ' + (e && e.message))
  }

  ctx.effect(() => () => {
    try { disposeLive() } catch { /* ignore */ }
    for (const d of disposers) { try { if (typeof d === 'function') d() } catch { /* ignore */ } }
    try { stopHud() } catch { /* ignore */ }
  })
}
