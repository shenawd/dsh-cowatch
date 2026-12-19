// 校验一个陪看帧包：manifest 自洽 + 文件真实存在 + 字节合计 + tk + 6fps 时间戳 + WebP 头
// 用法：node test/verify-package.mjs <packageDir>
import { readFileSync, existsSync, statSync } from 'node:fs'
import path from 'node:path'
const dir = process.argv[2]
if (!dir) { console.error('usage: node test/verify-package.mjs <packageDir>'); process.exit(2) }
const fails = []
const ok = (cond, msg) => { if (!cond) fails.push(msg) }
const m = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'))
ok(m.schema === 'cowatch-manifest/1', 'schema')
ok(m.spec.canvas[0] === 160 && m.spec.canvas[1] === 120, 'canvas 160x120')
ok(m.spec.fps === 6, 'fps 6')
ok(m.spec.format === 'webp' && m.spec.quality === 80, 'webp q80')
ok(m.spec.token_per_image === 25.6, 'token_per_image 25.6')
ok(m.frames.length === m.counts.frames, 'frames length == counts.frames')
let sum = 0; let lastT = -1
for (let i = 0; i < m.frames.length; i++) {
  const f = m.frames[i]
  ok(f.index === i, `index ${i}`)
  ok(Math.abs(f.t - i / 6) < 0.002, `t spacing at ${i}: ${f.t}`)
  ok(f.t > lastT, `t increasing at ${i}`); lastT = f.t
  const fp = path.join(dir, f.file)
  ok(existsSync(fp), `file exists ${f.file}`)
  if (existsSync(fp)) {
    const sz = statSync(fp).size
    ok(sz === f.bytes, `size ${f.file}: ${sz} != ${f.bytes}`)
    sum += sz
    if (i === 0 || i === m.frames.length - 1) {
      const b = readFileSync(fp).subarray(0, 12)
      ok(b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP', `WEBP magic ${f.file}`)
    }
  }
}
ok(sum === m.counts.bytes, `sum bytes ${sum} != counts.bytes ${m.counts.bytes}`)
ok(Math.abs(m.counts.frames * 25.6 - m.token.total) < 1e-6, `token total ${m.counts.frames * 25.6} != ${m.token.total}`)
const res = {
  packageDir: dir,
  pass: fails.length === 0,
  frames: m.counts.frames,
  totalBytes: m.counts.bytes,
  avgBytes: m.counts.avg_bytes,
  firstT: m.frames[0]?.t, lastT: m.frames[m.frames.length - 1]?.t,
  expectedLastT: (m.counts.frames - 1) / 6,
  tokenTotal: m.token.total,
  content: m.spec.content,
  timingMode: m.timing?.mode,
  failures: fails,
}
console.log(JSON.stringify(res, null, 2))
process.exit(fails.length ? 1 : 0)
