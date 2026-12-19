// 实时陪看自检（不涉及真实网页/不改主屏内容）：start → 等 ~3s 取最新帧两次 → status → stop → 复查
// 关键：所有工具返回值都要经 toLossless 后能 JSON round-trip（修 DSH「invalid output: value is not lossless JSON」）。
import { startLive, latestLive, statusLive, stopLive } from '../lib/live.js'
import { toLossless, checkLossless } from '../lib/json-safe.js'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function hasUndef(v, p = '$') {
  if (v === undefined) return [p]
  if (Array.isArray(v)) return v.flatMap((x, i) => hasUndef(x, p + '[' + i + ']'))
  if (v && typeof v === 'object') return Object.keys(v).flatMap((k) => hasUndef(v[k], p + '.' + k))
  if (typeof v === 'number' && !Number.isFinite(v)) return [p + ' (non-finite)']
  return []
}
let bad = 0
function S(name, raw) {
  const undefBefore = hasUndef(raw)
  const clean = toLossless(raw)
  const chk = checkLossless(clean)
  const undefAfter = hasUndef(clean)
  console.log(name + '_LOSSLESS', JSON.stringify({ ok: chk.ok, undefBefore, undefAfter, error: chk.error }))
  if (!chk.ok || undefAfter.length) { bad++; return clean }
  return clean
}
const t0 = Date.now()
const r = S('START', await startLive({ label: 'selftest', maxSeconds: 40 }))
console.log('START', JSON.stringify(r))
if (!r.ok) process.exit(1)
await sleep(2600)
const l1raw = latestLive({}); const l1 = S('LATEST1_RUNNING', l1raw)
console.log('LATEST1', JSON.stringify(l1))
await sleep(3100)
const l2 = S('LATEST2_RUNNING', latestLive({}))
console.log('LATEST2', JSON.stringify(l2))
const st = S('STATUS_RUNNING', statusLive({}))
console.log('STATUS', JSON.stringify(st))
const s = S('STOP', await stopLive({}))
console.log('STOP', JSON.stringify(s))
await sleep(500)
const st2 = S('STATUS_AFTER', statusLive({ runDir: r.runDir }))
console.log('STATUS_AFTER', JSON.stringify(st2))
const l3 = S('LATEST_AFTER', latestLive({ runDir: r.runDir }))
console.log('LATEST_AFTER', JSON.stringify({ ok: l3.ok, frameIndex: l3.frameIndex, running: l3.running, framePath: l3.framePath }))
const idle = S('STOP_AGAIN', await stopLive({}))
console.log('STOP_AGAIN', JSON.stringify(idle))
console.log('LOSSLESS_SUMMARY', JSON.stringify({ checked: 8, bad }))
console.log('elapsed_s', Math.round((Date.now() - t0) / 1000))
if (bad > 0) process.exit(2)
