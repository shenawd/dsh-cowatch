// 调试/取证用：只把 HUD 亮出来 heldMs 毫秒，然后收起退出。不打包。
// 用法：node test/hud-hold.mjs [heldMs]
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const here = path.dirname(fileURLToPath(import.meta.url))
const hudScript = path.resolve(here, '..', 'hud.ps1')
const ms = Number(process.argv[2] || 5000)
const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', hudScript, '-ParentPid', String(process.pid)], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
p.stdout.setEncoding('utf8')
p.stdout.on('data', (d) => {
  process.stdout.write(d)
  if (d.includes('READY')) p.stdin.write('show\n')
  if (d.includes('HUD_SHOWN')) setTimeout(() => { p.stdin.write('hide\n') }, ms)
  if (d.includes('HUD_HIDDEN')) setTimeout(() => { p.stdin.write('exit\n') }, 300)
})
p.stderr.on('data', (d) => process.stderr.write(d))
p.on('exit', (c) => process.exit(c || 0))
