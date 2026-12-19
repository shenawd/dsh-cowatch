// 陪看打包器 · 核心（不依赖 DSH，可单独测试）
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = path.resolve(HERE, '..')

export const SPEC = {
  width: 160,
  height: 120,
  aspect: '4:3（补边不裁）',
  fps: 6,
  sampling: '每3秒均匀18帧（每1/6秒1帧）',
  format: 'webp',
  quality: 80,
  color: '全彩 RGB，不量化',
  tokenPerImage: 25.6,
  tokensPerSec: 153.6,
  tokensPerMin: 9216,
}

export const DEFAULT_CONFIG = {
  // 默认走 PATH；需要指定绝对路径时在插件 config 或用 COWATCH_* 环境变量覆盖
  ffmpegPath: process.env.COWATCH_FFMPEG || 'ffmpeg',
  ffprobePath: process.env.COWATCH_FFPROBE || 'ffprobe',
  pythonPath: process.env.COWATCH_PYTHON || 'python',
  outRoot: process.env.COWATCH_OUT || path.join(os.tmpdir(), 'cowatch-packages'),
  hudEnabled: true,
  powershellPath: process.env.COWATCH_POWERSHELL || 'powershell.exe',
  hudScript: path.join(PKG_ROOT, 'hud.ps1'),
  workerScript: path.join(PKG_ROOT, 'worker.py'),
  // 实时陪看（cowatch_live_*）默认：
  liveOutRoot: process.env.COWATCH_LIVE_DIR || path.join(os.tmpdir(), 'cowatch-live'),
  liveWorkerScript: path.join(PKG_ROOT, 'live_worker.py'),
  liveFps: 6,
  liveMaxSeconds: 1800,
  liveSampleEverySec: 3,
}

function pickTool(preferred, fallbackName) {
  try { if (preferred && existsSync(preferred)) return preferred } catch { /* ignore */ }
  return fallbackName
}

function stampNow() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function safeStem(p) {
  return path.basename(p, path.extname(p)).replace(/[^\w\u4e00-\u9fa5.-]+/g, '_').slice(0, 48) || 'video'
}

// ---------------- HUD ----------------
class HudController {
  constructor(cfg) {
    this.cfg = cfg
    this.proc = null
    this.buf = ''
    this.waiters = []
    this.visible = false
    this.alive = false
    this.ready = false
    this.lastError = ''
    this.monitorIndex = 0
  }

  _spawn() {
    if (this.proc && this.alive) return
    const args = ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
      '-File', this.cfg.hudScript, '-ParentPid', String(process.pid), '-MonitorIndex', String(this.monitorIndex || 0)]
    const proc = spawn(this.cfg.powershellPath || 'powershell.exe', args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    this.proc = proc
    this.alive = true
    this.ready = false
    this.buf = ''
    proc.stdout.setEncoding('utf8')
    proc.stdout.on('data', (chunk) => { if (this.proc === proc) this._onData(chunk) })
    proc.stderr.setEncoding('utf8')
    proc.stderr.on('data', (chunk) => { if (this.proc === proc) this.lastError = String(chunk).slice(-400) })
    proc.on('exit', () => {
      if (this.proc !== proc) return // 旧进程退出，不影响已重启的新 HUD
      this.alive = false; this.visible = false; this.ready = false
      this._rejectAll(new Error('HUD 进程已退出' + (this.lastError ? '：' + this.lastError : '')))
    })
    proc.on('error', (e) => { if (this.proc !== proc) return; this.alive = false; this._rejectAll(e) })
  }

  _onData(chunk) {
    this.buf += chunk
    let i
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim()
      this.buf = this.buf.slice(i + 1)
      if (line) this._onLine(line)
    }
  }

  _onLine(line) {
    if (line.startsWith('READY')) this.ready = true
    const idx = this.waiters.findIndex((w) => line.startsWith(w.prefix))
    if (idx >= 0) {
      const w = this.waiters[idx]
      this.waiters.splice(idx, 1)
      clearTimeout(w.timer)
      if (line.startsWith('HUD_ERROR')) w.reject(new Error(line)); else w.resolve(line)
    }
  }

  _rejectAll(err) {
    for (const w of this.waiters) { clearTimeout(w.timer); w.reject(err) }
    this.waiters = []
  }

  _wait(prefix, ms) {
    return new Promise((resolve, reject) => {
      const w = { prefix, resolve, reject, timer: null }
      w.timer = setTimeout(() => {
        const i = this.waiters.indexOf(w)
        if (i >= 0) this.waiters.splice(i, 1)
        reject(new Error(`等待 HUD「${prefix}」超时（${ms}ms）`))
      }, ms)
      this.waiters.push(w)
    })
  }

  async show(monitorIndex = 0) {
    this.monitorIndex = Math.max(0, Math.min(8, Math.round(Number(monitorIndex) || 0)))
    if (this.visible) return
    this._spawn()
    if (!this.ready) {
      await this._wait('READY', 12000)
      this.ready = true
    }
    if (!this.alive) throw new Error('HUD 进程未启动' + (this.lastError ? '：' + this.lastError : ''))
    const p = this._wait('HUD_SHOWN', 5000)
    this.proc.stdin.write('show\n')
    await p
    this.visible = true
  }

  async hide() {
    this.visible = false
    if (!this.proc || !this.alive) return
    const proc = this.proc
    try {
      if (this.ready) {
        const p = this._wait('HUD_HIDDEN', 4000)
        proc.stdin.write('hide\n')
        await p
      }
    } catch { /* ignore */ }
    // 收起后让 HUD 进程直接退出：窗口销毁，不留一个隐藏的置顶窗句柄；下次 show 再重新起（~0.6s）
    try { proc.stdin.write('exit\n') } catch { /* ignore */ }
    this.visible = false
    this.ready = false
    this.proc = null
    this.alive = false
  }

  async dispose() {
    try { if (this.proc && this.alive) this.proc.stdin.write('exit\n') } catch { /* ignore */ }
    this.visible = false
  }
}

let hudSingleton = null
export function getHud(cfg) {
  if (!hudSingleton) hudSingleton = new HudController(cfg)
  return hudSingleton
}
export function stopHud() {
  if (hudSingleton) { try { hudSingleton.dispose() } catch { /* ignore */ } }
}

// ---------------- ffprobe / worker ----------------
function runCapture(cmd, args, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { windowsHide: true })
    let out = '', err = ''
    const t = setTimeout(() => { try { p.kill() } catch { /* ignore */ } ; reject(new Error('命令超时: ' + cmd)) }, timeoutMs)
    p.stdout.setEncoding('utf8'); p.stderr.setEncoding('utf8')
    p.stdout.on('data', (c) => { out += c }); p.stderr.on('data', (c) => { err += c })
    p.on('error', (e) => { clearTimeout(t); reject(e) })
    p.on('exit', (code) => {
      clearTimeout(t)
      if (code === 0) resolve(out); else reject(new Error((err || out || ('exit ' + code)).trim().slice(0, 800)))
    })
  })
}

async function probeDuration(ffprobe, video) {
  const out = await runCapture(ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', video])
  const d = Number(String(out).trim().split(/\s+/)[0])
  if (!Number.isFinite(d) || d <= 0) throw new Error('读不到视频时长：' + out)
  return d
}

function runWorker({ python, workerScript, ffmpeg, ffprobe, video, start, end, out }) {
  return new Promise((resolve, reject) => {
    const args = [workerScript, '--video', video, '--start', String(start), '--end', String(end), '--out', out,
      '--ffmpeg', ffmpeg, '--ffprobe', ffprobe]
    const p = spawn(python, args, { windowsHide: true })
    let so = '', se = ''
    p.stdout.setEncoding('utf8'); p.stderr.setEncoding('utf8')
    p.stdout.on('data', (c) => { so += c }); p.stderr.on('data', (c) => { se += c })
    p.on('error', reject)
    p.on('exit', (code) => {
      if (code === 0) resolve(so)
      else reject(new Error((se || so || ('worker exit ' + code)).trim().slice(0, 1200)))
    })
  })
}

// ---------------- packVideo ----------------
/**
 * 把本地视频（可带起止秒）打包成 120P 全彩 6fps WebP80 帧包 + manifest + tk 估算。
 * 返回 { ok, packageDir, frames, totalBytes, avgBytes, tokenTotal, tokensPerSec, tokensPerMin, clip, canvas, hud, elapsedSec, error? }
 */
export async function packVideo(opts = {}, cfgInput = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...cfgInput }
  const t0 = Date.now()
  const raw = String(opts.video || '').trim().replace(/^["']|["']$/g, '')
  if (!raw) return { ok: false, error: '没有给视频路径（video 是空的）。' }
  const video = path.resolve(raw)
  if (!existsSync(video)) return { ok: false, error: '找不到视频文件：' + video }

  const ffmpeg = pickTool(cfg.ffmpegPath, 'ffmpeg')
  const ffprobe = pickTool(cfg.ffprobePath, 'ffprobe')
  const python = pickTool(cfg.pythonPath, 'python')
  const workerScript = cfg.workerScript

  let duration
  try { duration = await probeDuration(ffprobe, video) } catch (e) { return { ok: false, error: '读视频信息失败：' + e.message } }

  const start = opts.start == null || opts.start === '' ? 0 : Number(opts.start)
  if (!Number.isFinite(start) || start < 0) return { ok: false, error: 'start 必须是不小于 0 的秒数。' }
  if (start >= duration) return { ok: false, error: `start(${start}s) 超过视频时长(${duration.toFixed(2)}s)。` }
  let end = opts.end == null || opts.end === '' ? duration : Number(opts.end)
  if (!Number.isFinite(end) || end <= start) return { ok: false, error: 'end 必须是大于 start 的秒数。' }
  if (end > duration) end = duration
  const clipDur = end - start

  const packageDir = path.join(cfg.outRoot, `${safeStem(video)}_${start.toFixed(2)}-${end.toFixed(2)}s_${stampNow()}`)
  try { mkdirSync(packageDir, { recursive: true }) } catch (e) { return { ok: false, error: '建包目录失败：' + e.message } }

  let hud = null
  let hudStatus = 'off（config.hudEnabled=false）'
  if (cfg.hudEnabled) {
    try {
      hud = getHud(cfg)
      await hud.show()
      hudStatus = 'shown→hidden'
    } catch (e) {
      hudStatus = 'HUD 失败：' + String(e.message || e)
      hud = null
    }
  }

  let result
  try {
    await runWorker({ python, workerScript, ffmpeg, ffprobe, video, start, end, out: packageDir })
    const manifest = JSON.parse(readFileSync(path.join(packageDir, 'manifest.json'), 'utf8'))
    const last = manifest.frames[manifest.frames.length - 1]
    result = {
      ok: true,
      packageDir,
      frames: manifest.counts.frames,
      totalBytes: manifest.counts.bytes,
      avgBytes: manifest.counts.avg_bytes,
      tokenTotal: manifest.token.total,
      tokensPerSec: manifest.token.per_sec,
      tokensPerMin: manifest.token.per_min,
      clip: { startSec: Number(start.toFixed(3)), endSec: Number(end.toFixed(3)), durationSec: Number(clipDur.toFixed(3)) },
      canvas: manifest.spec.content,
      firstT: manifest.frames[0].t,
      lastT: last.t,
      hud: hudStatus,
      elapsedSec: Number(((Date.now() - t0) / 1000).toFixed(2)),
    }
  } catch (e) {
    result = { ok: false, packageDir, error: String(e.message || e), hud: hudStatus, elapsedSec: Number(((Date.now() - t0) / 1000).toFixed(2)) }
  } finally {
    if (hud) { try { await hud.hide() } catch { /* ignore */ } }
  }
  return result
}
