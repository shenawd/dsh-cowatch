// 测试入口：不装 DSH 也能单跑核心打包器（含 HUD）。
// 用法：node test/run-test.mjs <video> [start] [end]
// 环境变量：COWATCH_HUD=0 可关 HUD（默认开）；COWATCH_OUT 可换输出根目录。
import { packVideo, stopHud } from '../lib/core.js'

const [video, s, e] = process.argv.slice(2)
if (!video) { console.error('usage: node test/run-test.mjs <video> [start] [end]'); process.exit(2) }
const opts = { video }
if (s !== undefined && s !== '') opts.start = Number(s)
if (e !== undefined && e !== '') opts.end = Number(e)
const cfg = {}
if (process.env.COWATCH_OUT) cfg.outRoot = process.env.COWATCH_OUT
if (process.env.COWATCH_HUD === '0') cfg.hudEnabled = false

const r = await packVideo(opts, cfg)
console.log(JSON.stringify(r, null, 2))
stopHud()
process.exit(r.ok ? 0 : 1)
