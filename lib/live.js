// 实时陪看 · 核心（不依赖 DSH；Node 只做 HUD + 生命周期，抓屏/存帧由 live_worker.py 做）
// v0.3.1：主屏 gdigrab 6fps -> 640×360 RGB 分析帧 -> 高置信全屏竖屏自动裁切 → 真实竖图高 240（WebP q80）
//   · 竖屏：裁竖框按高缩到 240（≈133–143×240，不补画布）；横屏/不确定/拿不准：整屏 contain 160×120（旧行为）
// 每帧落 frames/frame_%05d.webp；latest.json 指向最新帧（带 mode/content/crop_rect）；status.json 记运行状态；manifest.jsonl 逐帧追加。
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { DEFAULT_CONFIG, getHud, stopHud } from './core.js'

const LIVE_SPEC = {
  name: 'cowatch-live/3', version: '0.3.1',
  portrait: '高置信全屏竖屏 → 裁竖框，保持比例按高缩到 240，直接输出真实竖图（不补画布；9:16≈135–144×240）；token≈w*h/750（≈43.2–46.1/张）',
  full: '横屏/窗内嵌/拿不准/边界不锐 → 整屏 contain 160×120 画布（160×90 + 上下15黑边），与 v0.2.1 一致；25.6tk/张',
  analyze: '640x360', autocrop: 'portrait-only（居中、占高≥72%、宽高比0.40–0.90、边界清晰竖缝；连续3帧确认；黑场 hold；确认非竖屏才切回整屏）',
  fps: 6, format: 'webp', quality: 80, color: '全彩 RGB，不量化',
  tokenRule: 'round(output_w*output_h/750, 2)',
  sampleEverySec: 3,
}

let session = null // { runDir, worker, running, startedMs, maxSeconds, timer, hudShown, exitCode, stderrTail, stdoutTail, stopPromise }

function pickTool(preferred, fallbackName) {
  try { if (preferred && existsSync(preferred)) return preferred } catch { /* ignore */ }
  return fallbackName
}
function stampNow() {
  const d = new Date(); const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }
function readJson(p) { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null } }
function isoNow() { return new Date().toISOString() }
function clampNum(v, lo, hi) { const n = Number(v); if (!Number.isFinite(n)) return null; return Math.min(hi, Math.max(lo, n)) }
function sanitizeLabel(s) { return String(s || '').replace(/[^\w\u4e00-\u9fa5-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 32) }

function killTree(pid) {
  try { spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }) } catch { /* ignore */ }
}

function livePaths(runDir) {
  return { runDir, framesDir: path.join(runDir, 'frames'), latest: path.join(runDir, 'latest.json'), status: path.join(runDir, 'status.json'), manifest: path.join(runDir, 'manifest.jsonl') }
}

function sendWorkerStop(worker) {
  // worker 可能已经退出：它的 stdin 此时 write 会异步发 EPIPE 的 'error' 事件（不是同步 throw）。
  // 调用方都给 child.stdin 挂了 error 监听；这里再检查流状态，避免往已关闭的流写。
  try {
    const stdin = worker && worker.stdin
    if (stdin && !stdin.destroyed && stdin.writable) stdin.write('stop\\n')
  } catch { /* ignore */ }
}

function buildStartResult(s, latest, status) {
  const paths = livePaths(s.runDir)
  return {
    ok: true, runDir: s.runDir, framesDir: paths.framesDir, latestFrame: latest.frame_file, frameIndex: latest.frame_index,
    capturedIso: latest.captured_iso, frames: status ? status.frames : undefined, bytes: latest.bytes,
    mode: latest.mode == null ? null : latest.mode, orientation: latest.orientation == null ? null : latest.orientation,
    outputW: latest.output_w == null ? null : latest.output_w, outputH: latest.output_h == null ? null : latest.output_h,
    tokenEst: latest.token_est == null ? null : latest.token_est, content: latest.content == null ? null : latest.content,
    screen: status ? status.screen : undefined, fps: LIVE_SPEC.fps, maxSeconds: s.maxSeconds, startedIso: status ? status.started_iso : undefined,
    spec: LIVE_SPEC, hud: s.hudShown ? 'shown' : (s.hudError ? ('HUD 失败：' + s.hudError) : 'off'),
    usage: '接着每约 3 秒调 cowatch_live_latest 拿最新帧路径（read_image 读它）；结束一定调 cowatch_live_stop。',
  }
}

async function failStart(error, s, cfg) {
  if (s && s.worker && s.running) sendWorkerStop(s.worker)
  await sleep(300)
  try { if (s && s.worker && s.running) { try { killTree(s.worker.pid) } catch { /* ignore */ } } } catch { /* ignore */ }
  if (s && s.timer) { clearTimeout(s.timer); s.timer = null }
  if (s && s.hudShown) {
    s.hudShown = false
    try { await getHud(cfg).hide() } catch { /* ignore */ }
  }
  if (session === s) session = null
  return { ok: false, error, runDir: s ? s.runDir : undefined, hud: s ? (s.hudShown ? 'shown' : 'shown→hidden') : 'off', stderr: s ? String(s.stderrTail || '').slice(-600) : undefined }
}

/** 开始实时陪看采集（主屏 → 120P 全彩 6fps WebP80，边抓边存）。 */
export async function startLive(opts = {}, cfgInput = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...(cfgInput || {}) }
  if (session && session.running) {
    const lp = livePaths(session.runDir)
    const latest = readJson(lp.latest); const status = readJson(lp.status)
    if (latest) return { ...buildStartResult(session, latest, status), alreadyRunning: true, note: '已经在采集中，沿用当前 runDir（没有另开一路）。' }
    return { ok: false, running: true, runDir: session.runDir, error: '已经在采集中，但还没写出第一帧；请稍后重试 cowatch_live_latest 或先 stop。' }
  }
  const fps = LIVE_SPEC.fps
  const maxSeconds = clampNum(opts.maxSeconds == null ? cfg.liveMaxSeconds : opts.maxSeconds, 5, 7200)
  const label = sanitizeLabel(opts.label)
  const monitorIndex = Math.max(0, Math.min(8, Math.round(Number(opts.monitorIndex) || 0)))  // 0=主屏（默认）；1、2…按左→右枚举副屏（v0.3.2 实测）
  const outRoot = cfg.liveOutRoot
  const runDir = path.join(outRoot, `live_${stampNow()}${label ? '_' + label : ''}`)
  try { mkdirSync(path.join(runDir, 'frames'), { recursive: true }) } catch (e) { return { ok: false, error: '建 run 目录失败：' + e.message } }
  const s = { runDir, worker: null, running: false, startedMs: Date.now(), maxSeconds, monitorIndex, timer: null, hudShown: false, hudError: '', exitCode: null, stderrTail: '', stdoutTail: '', stopPromise: null }

  // 1) HUD（照旧：右上角一行、不抢焦点、鼠标穿透；失败不拦采集，只记下来）
  if (cfg.hudEnabled) {
    try { await getHud(cfg).show(monitorIndex); s.hudShown = true } catch (e) { s.hudError = String(e && e.message || e); s.hudShown = false }
  }

  // 2) 起 worker（python）：它自己起 ffmpeg gdigrab 6fps 抓主屏并写帧
  const ffmpeg = pickTool(cfg.ffmpegPath, 'ffmpeg')
  const python = pickTool(cfg.pythonPath, 'python')
  const args = ['-u', cfg.liveWorkerScript, '--out', runDir, '--ffmpeg', ffmpeg, '--fps', String(fps), '--max-seconds', String(maxSeconds), '--monitor-index', String(monitorIndex)]
  let child
  try {
    child = spawn(python, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, PYTHONIOENCODING: 'utf-8' } })
  } catch (e) {
    return await failStart('启动实时抓屏 worker 失败：' + e.message, s, cfg)
  }
  s.worker = child; s.running = true
  // 子进程提前退出时，往 stdin 写 stop 会异步触发 EPIPE；不监听的话这是未捕获的 'error'，
  // 会把 DSH 宿主进程一起带崩（2026-12-19 副屏实测踩到过）。三个管道都兜底。
  child.stdin.on('error', () => { /* worker already gone; stop command is best-effort */ })
  child.stdout.on('error', () => { /* ignore */ })
  child.stderr.on('error', () => { /* ignore */ })
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8')
  child.stdout.on('data', (c) => { s.stdoutTail = (s.stdoutTail + c).slice(-1500) })
  child.stderr.on('data', (c) => { s.stderrTail = (s.stderrTail + c).slice(-1500) })
  child.on('error', (e) => { s.stderrTail = (s.stderrTail + '\n' + String(e && e.message || e)).slice(-1500); if (session === s) { s.running = false } })
  child.on('exit', (code) => {
    if (session !== s) return
    s.exitCode = code; s.running = false
    if (s.timer) { clearTimeout(s.timer); s.timer = null }
    if (s.hudShown) { s.hudShown = false; try { getHud(cfg).hide().catch(() => {}) } catch { /* ignore */ } }
  })
  session = s

  // 3) 等第一帧（latest.json）出现；启动期 gdigrab 约 1–2s
  const lp = livePaths(runDir)
  const deadline = Date.now() + 15000
  let latest = null
  while (Date.now() < deadline) {
    await sleep(120)
    latest = readJson(lp.latest)
    const status = readJson(lp.status)
    if (latest && latest.frame_file && existsSync(latest.frame_file) && latest.frame_index >= 0) {
      const st = readJson(lp.status) || status
      // 4) 兜底定时器：忘了 stop 也不会一直抓/HUD 常驻
      s.timer = setTimeout(() => { if (session === s && s.running) { stopLive({}, cfg).catch(() => {}) } }, (maxSeconds + 2) * 1000)
      try { if (s.timer.unref) s.timer.unref() } catch { /* ignore */ }
      return buildStartResult(s, latest, st)
    }
    if (status && status.state === 'error') {
      return await failStart('实时抓屏起不来：' + String(status.error || 'worker error').slice(0, 900), s, cfg)
    }
    if (s.exitCode !== null) {
      const tail = (s.stderrTail || s.stdoutTail || '').trim().slice(-800)
      return await failStart('实时抓屏 worker 提前退出（code ' + s.exitCode + '）' + (tail ? '：' + tail : ''), s, cfg)
    }
  }
  const st = readJson(lp.status)
  return await failStart('等第一帧超时（15s）' + (st && st.error ? '：' + String(st.error).slice(0, 600) : ''), s, cfg)
}

/** 取最新一帧（默认取当前这次采集；也可以传 runDir 看已结束的采集目录）。 */
export function latestLive(opts = {}, cfgInput = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...(cfgInput || {}) }
  const runDir = opts.runDir ? path.resolve(String(opts.runDir)) : (session ? session.runDir : null)
  if (!runDir) return { ok: false, error: '现在没有正在进行的实时采集，也没给 runDir。先调 cowatch_live_start，或传 runDir。' }
  const lp = livePaths(runDir)
  const latest = readJson(lp.latest)
  if (!latest || !latest.frame_file) return { ok: false, error: '还没有帧（采集刚启动，或这个 runDir 里没有 latest.json）。', runDir, running: !!(session && session.running && session.runDir === runDir) }
  const st = readJson(lp.status) || {}
  let size = null
  try { size = statSync(latest.frame_file).size } catch { /* ignore */ }
  const wallAge = latest.frame_at_wall_ms ? Date.now() - latest.frame_at_wall_ms : null
  const capAge = Date.now() - latest.t_capture_ms
  return {
    ok: true, runDir, running: !!(session && session.running && session.runDir === runDir),
    frameIndex: latest.frame_index, framePath: latest.frame_file, frameRel: latest.frame_rel,
    capturedIso: latest.captured_iso, capturedAtMs: latest.t_capture_ms, frameAgeMs: Math.max(0, capAge),
    wallAgeMs: wallAge == null ? null : Math.max(0, wallAge), bytes: size == null ? null : size, framesTotal: st.frames == null ? null : st.frames, avgBytes: st.avg_bytes == null ? (st.frames ? Math.round((st.bytes / st.frames) * 10) / 10 : null) : st.avg_bytes,
    state: st.state == null ? null : st.state, lastCaptureIso: st.last_capture_ms ? new Date(st.last_capture_ms).toISOString() : null,
    mode: latest.mode == null ? null : latest.mode, orientation: latest.orientation == null ? null : latest.orientation,
    outputW: latest.output_w == null ? null : latest.output_w, outputH: latest.output_h == null ? null : latest.output_h,
    tokenEst: latest.token_est == null ? null : latest.token_est, content: latest.content == null ? null : latest.content,
    cropRect: latest.crop_rect == null ? null : latest.crop_rect,
    tokenPerFrame: LIVE_SPEC.tokenPerImage, hud: session && session.runDir === runDir ? (session.hudShown ? 'shown' : 'hidden') : 'n/a',
    usage: '用 read_image 打开 framePath。每约 3 秒取一次（最新帧会持续更新，同一索引=还没新帧）。',
  }
}

/** 看当前 / 指定 runDir 的实时采集状态。 */
export function statusLive(opts = {}, cfgInput = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...(cfgInput || {}) }
  const runDir = opts.runDir ? path.resolve(String(opts.runDir)) : (session ? session.runDir : null)
  if (!runDir) return { ok: true, running: false, note: '现在没有正在进行的实时采集。', sessionFps: LIVE_SPEC.fps }
  const lp = livePaths(runDir)
  const st = readJson(lp.status) || {}
  const latest = readJson(lp.latest)
  const running = !!(session && session.running && session.runDir === runDir)
  const nowMs = Date.now()
  return {
    ok: true, running, runDir, state: st.state, frames: st.frames, bytes: st.bytes, avgBytes: st.avg_bytes,
    mode: st.mode == null ? null : st.mode, orientation: st.orientation == null ? null : st.orientation,
    outputW: st.output_w == null ? null : st.output_w, outputH: st.output_h == null ? null : st.output_h,
    tokenEst: st.token_est == null ? null : st.token_est, tokensEstTotal: st.tokens_est_total == null ? null : st.tokens_est_total,
    framesPortraitCrop: st.frames_portrait_crop == null ? null : st.frames_portrait_crop,
    framesFull: st.frames_full == null ? null : st.frames_full, cropRect: st.crop_rect == null ? null : st.crop_rect,
    targetFps: st.target_fps, screen: st.screen, startedIso: st.started_iso, endedIso: st.ended_iso,
    firstCaptureIso: st.first_capture_ms ? new Date(st.first_capture_ms).toISOString() : undefined,
    lastCaptureIso: st.last_capture_ms ? new Date(st.last_capture_ms).toISOString() : undefined,
    lastCaptureAgeMs: st.last_capture_ms ? Math.max(0, nowMs - st.last_capture_ms) : undefined,
    latestFrame: latest ? latest.frame_file : undefined, latestFrameIndex: latest ? latest.frame_index : undefined,
    hud: running ? ((session && session.hudShown) ? 'shown' : 'hidden') : (st.ended_iso ? '已收起' : undefined),
    workerAlive: running, stopReason: st.stop_reason, error: st.error || undefined,
    ffmpegPid: st.ffmpeg_pid, workerPid: st.worker_pid,
  }
}

/** 停止实时采集：收 HUD、停 ffmpeg/worker、清定时器；返回这次采集的汇总。幂等。 */
export async function stopLive(opts = {}, cfgInput = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...(cfgInput || {}) }
  const s = session
  if (!s) return { ok: true, running: false, note: '现在没有正在进行的实时采集（无需停止）。' }
  if (s.stopPromise) return s.stopPromise
  s.stopPromise = (async () => {
    if (s.worker && s.running) {
      sendWorkerStop(s.worker)
      const t0 = Date.now()
      while (s.running && Date.now() - t0 < 6000) await sleep(100)
      if (s.running) { try { killTree(s.worker.pid) } catch { /* ignore */ } await sleep(200) }
    }
    if (s.timer) { clearTimeout(s.timer); s.timer = null }
    if (s.hudShown) {
      s.hudShown = false
      try { await getHud(cfg).hide() } catch { /* ignore */ }
    }
    // 给 worker 一点时间把最终 status.json 落盘
    await sleep(120)
    const lp = livePaths(s.runDir)
    const st = readJson(lp.status) || {}
    const latest = readJson(lp.latest)
    const result = {
      ok: true, running: false, runDir: s.runDir, frames: st.frames, bytes: st.bytes, avgBytes: st.avg_bytes,
      mode: st.mode == null ? null : st.mode, orientation: st.orientation == null ? null : st.orientation,
      outputW: st.output_w == null ? null : st.output_w, outputH: st.output_h == null ? null : st.output_h,
      tokenEst: st.token_est == null ? null : st.token_est, tokensEstTotal: st.tokens_est_total == null ? null : st.tokens_est_total,
      framesPortraitCrop: st.frames_portrait_crop == null ? null : st.frames_portrait_crop,
      framesFull: st.frames_full == null ? null : st.frames_full,
      durationS: st.duration_s, captureSpanS: st.capture_span_s, startedIso: st.started_iso, endedIso: st.ended_iso,
      lastCaptureIso: st.last_capture_ms ? new Date(st.last_capture_ms).toISOString() : undefined,
      latestFrame: latest ? latest.frame_file : undefined, latestFrameIndex: latest ? latest.frame_index : undefined,
      stopReason: st.stop_reason, state: st.state, hud: s.hudError ? ('HUD 失败：' + s.hudError) : 'shown→hidden（窗口已收，进程退出）',
      error: st.error || undefined,
    }
    if (session === s) session = null
    return result
  })()
  return s.stopPromise
}

/** 清理（插件卸载 / 进程退出前用）：非阻塞地叫停 worker + 收 HUD，尽力而为。 */
export function disposeLive() {
  const s = session
  if (s) {
    if (s.worker && s.running) sendWorkerStop(s.worker)
    if (s.timer) { try { clearTimeout(s.timer) } catch { /* ignore */ } }
    setTimeout(() => { try { if (s.worker && s.running) killTree(s.worker.pid) } catch { /* ignore */ } }, 2500).unref?.()
  }
  try { stopHud() } catch { /* ignore */ }
  session = null
}

export { LIVE_SPEC }
