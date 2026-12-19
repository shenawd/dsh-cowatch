// 实时陪看自检 2：a) 重复 start 沿用同一路 + maxSeconds 自动停/收 HUD；b) worker 被强杀（异常）后 HUD 自动收、无残留
import { startLive, statusLive, stopLive } from '../lib/live.js'
import { spawnSync } from 'node:child_process'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const fs = await import('node:fs')

// --- a) maxSeconds 自动停 + 重复 start ---
const a = await startLive({ label: 'auto', maxSeconds: 6 })
console.log('A_START', JSON.stringify({ ok: a.ok, runDir: a.runDir, hud: a.hud, maxSeconds: a.maxSeconds }))
await sleep(1200)
const a2 = await startLive({ label: 'auto2', maxSeconds: 20 })
console.log('A_START_AGAIN', JSON.stringify({ ok: a2.ok, alreadyRunning: a2.alreadyRunning, sameDir: a2.runDir === a.runDir, note: a2.note }))
let st = null
for (let i = 0; i < 30; i++) { await sleep(400); st = statusLive({}); if (st.running === false) break }
console.log('A_AFTER_MAX', JSON.stringify({ running: st.running, state: st.state, frames: st.frames, stopReason: st.stopReason, hud: st.hud, endedIso: st.endedIso }))
const stopA = await stopLive({})
console.log('A_STOP', JSON.stringify({ ok: stopA.ok, frames: stopA.frames, durationS: stopA.durationS, hud: stopA.hud, stopReason: stopA.stopReason }))

// --- b) worker 被强杀：HUD 应收起、session 标 not running，无残留 ---
const b = await startLive({ label: 'crash', maxSeconds: 40 })
console.log('B_START', JSON.stringify({ ok: b.ok, runDir: b.runDir, hud: b.hud }))
await sleep(1500)
const stB = statusLive({})
console.log('B_RUNNING', JSON.stringify({ running: stB.running, frames: stB.frames, workerPid: stB.workerPid, ffmpegPid: stB.ffmpegPid, hud: stB.hud }))
if (stB.workerPid) spawnSync('taskkill', ['/PID', String(stB.workerPid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
await sleep(1800)
const stB2 = statusLive({})
console.log('B_AFTER_KILL', JSON.stringify({ running: stB2.running, state: stB2.state, frames: stB2.frames, hud: stB2.hud, lastCaptureAgeMs: stB2.lastCaptureAgeMs, stopReason: stB2.stopReason }))
const stopB = await stopLive({})
console.log('B_STOP', JSON.stringify({ ok: stopB.ok, note: stopB.note || undefined, frames: stopB.frames, hud: stopB.hud }))
console.log('A_FILES', fs.readdirSync(a.runDir).join(','), 'B_FILES', fs.readdirSync(b.runDir).join(','))
