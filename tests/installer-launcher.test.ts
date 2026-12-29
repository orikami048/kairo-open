import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

async function loadBuildInstaller(): Promise<{
  compileKairoHostExe: (opts: { sourcePath: string, outExePath: string, icoPath?: string, arch?: string }) => string
}> {
  const modPath = '../scripts/build-installer.mjs'
  return await import(modPath)
}

test('Windows 原生托盘宿主 Kairo.exe：编译为 WinGUI 子系统、单实例互斥、隐藏托管、日志脱敏与 --quit 优雅停机', {
  skip: process.platform !== 'win32',
}, async t => {
  const { compileKairoHostExe } = await loadBuildInstaller()
  const work = mkdtempSync(join(tmpdir(), 'kairo-host-test-'))
  const appRoot = join(work, 'app')
  const dataDir = join(work, 'data-root')
  mkdirSync(join(appRoot, 'runtime'), { recursive: true })
  mkdirSync(join(appRoot, 'launcher'), { recursive: true })
  mkdirSync(join(dataDir, 'data'), { recursive: true })

  t.after(() => {
    try { rmSync(work, { recursive: true, force: true }) } catch {}
  })

  const exePath = join(appRoot, 'Kairo.exe')
  compileKairoHostExe({
    sourcePath: 'installer/Kairo.cs',
    outExePath: exePath,
    icoPath: 'installer/kairo.ico',
    arch: 'win-x64',
  })

  // 1) 验证 PE 头：x64 + IMAGE_SUBSYSTEM_WINDOWS_GUI (2)，从操作系统层面保证绝无黑框控制台
  const peBuf = readFileSync(exePath)
  const peOff = peBuf.readUInt32LE(0x3c)
  assert.equal(peBuf.readUInt16LE(peOff + 4), 0x8664, '应为 win-x64 可执行文件')
  assert.equal(peBuf.readUInt16LE(peOff + 24 + 68), 2, 'Subsystem 必须为 WINDOWS_GUI (2)，禁止控制台窗口')

  // 2) 构建最小 mock runtime/node.exe + launcher/supervisor.mjs 验证真实跨进程契约
  copyFileSync(process.execPath, join(appRoot, 'runtime', 'node.exe'))
  const mockSupervisor = `
import { createServer } from 'node:http'
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const dataDir = process.env.KAIRO_DATA_DIR
const lockPath = join(dataDir, 'data', 'boss-agent.db.lock')
const shutdownFile = join(dataDir, 'data', 'shutdown-ack.json')

async function readLivePort() {
  try {
    if (!existsSync(lockPath)) return 0
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
    const res = await fetch('http://127.0.0.1:' + lock.port + '/api/health/live')
    return res.ok ? lock.port : 0
  } catch { return 0 }
}

if (process.argv.includes('--check-live')) {
  const p = await readLivePort()
  process.exit(p ? 0 : 1)
}

if (process.argv.includes('--wait-ready')) {
  for (let i = 0; i < 60; i++) {
    const p = await readLivePort()
    if (p) { console.log(p); process.exit(0) }
    await new Promise(r => setTimeout(r, 100))
  }
  process.exit(1)
}

mkdirSync(join(dataDir, 'data'), { recursive: true })
const token = process.env.KAIRO_SHUTDOWN_TOKEN || ''
const hostMode = process.env.KAIRO_HOST_MODE || ''

const server = createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify({ ok: true, pid: process.pid }))
})

server.listen(0, '127.0.0.1', () => {
  const addr = server.address()
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, mode: 'web', port: addr.port, startedAt: new Date().toISOString() }))
  console.log('[MockSupervisor] started port=' + addr.port + ' hostMode=' + hostMode)
  console.log('[MockSupervisor] leak-probe app_secret=super_secret_999 {"app_secret":"json_secret_777","client_secret":"json_client_888"} Bearer secret_tok_abc token=' + token)
  console.error('[MockSupervisor] stderr-probe sk-1234567890abcdef1234')
})

process.stdin.setEncoding('utf8')
let buf = ''
process.stdin.on('data', chunk => {
  buf += chunk
  for (const line of buf.split(/\\r?\\n/)) {
    if (line.trim() === 'KAIRO_SHUTDOWN ' + token && token.length >= 16) {
      writeFileSync(shutdownFile, JSON.stringify({ graceful: true, hostMode, pid: process.pid }))
      try { unlinkSync(lockPath) } catch {}
      server.close(() => process.exit(0))
      return
    }
  }
})
`
  writeFileSync(join(appRoot, 'launcher', 'supervisor.mjs'), mockSupervisor, 'utf8')

  const env = {
    ...process.env,
    KAIRO_APP_ROOT: appRoot,
    KAIRO_DATA_DIR: dataDir,
    KAIRO_NO_BROWSER: '1',
  }

  // 3) 空闲时 --quit 直接返回 0
  execFileSync(exePath, ['--quit'], { env, windowsHide: true, timeout: 10_000 })

  // 4) 启动无窗口托盘宿主
  const hostProc = spawn(exePath, ['--background', '--no-browser'], { env, windowsHide: true, stdio: 'ignore' })
  t.after(() => {
    try { execFileSync(exePath, ['--quit'], { env, windowsHide: true, timeout: 10_000 }) } catch {}
    try { hostProc.kill() } catch {}
  })

  const lockPath = join(dataDir, 'data', 'boss-agent.db.lock')
  const serverLogPath = join(dataDir, 'data', 'server.log')
  let mockPid = 0
  for (let i = 0; i < 80; i++) {
    if (existsSync(lockPath) && existsSync(serverLogPath)) {
      const logNow = readFileSync(serverLogPath, 'utf8')
      if (logNow.includes('stderr-probe')) {
        mockPid = JSON.parse(readFileSync(lockPath, 'utf8')).pid
        break
      }
    }
    await delay(150)
  }
  assert.ok(mockPid > 0, 'Kairo.exe 应成功在后台无窗口拉起 supervisor 并写入 server.log')

  // 5) 检查日志落盘与敏感信息脱敏
  const logText = readFileSync(serverLogPath, 'utf8')
  assert.match(logText, /\[MockSupervisor\] started port=\d+ hostMode=tray/)
  assert.doesNotMatch(logText, /super_secret_999|json_secret_777|json_client_888|secret_tok_abc|sk-1234567890abcdef1234/)

  // 6) 再次双击启动第二个 Kairo.exe -> 单实例互斥，通过命名管道唤醒并立刻退出码 0
  const t0 = Date.now()
  execFileSync(exePath, ['--no-browser'], { env, windowsHide: true, timeout: 8_000 })
  assert.ok(Date.now() - t0 < 5_000, '重复启动 Kairo.exe 应立即转发给已运行实例并退出')
  assert.equal(hostProc.exitCode, null, '主托盘实例必须保持存活')

  // 7) 执行 Kairo.exe --quit -> 通过 stdin 私有停机协议优雅关停 supervisor 与 Kairo.exe，零孤儿进程
  execFileSync(exePath, ['--quit'], { env, windowsHide: true, timeout: 15_000 })
  const hostExited = await Promise.race([
    new Promise<number | null>(r => hostProc.exitCode !== null ? r(hostProc.exitCode) : hostProc.once('exit', c => r(c))),
    delay(5000).then(() => 'timeout' as const),
  ])
  assert.equal(hostExited, 0, '主托盘实例收到 --quit 后应以 0 优雅退出')

  const ackPath = join(dataDir, 'data', 'shutdown-ack.json')
  assert.equal(existsSync(ackPath), true, 'supervisor 必须收到带 token 的 KAIRO_SHUTDOWN 优雅停机指令')
  const ack = JSON.parse(readFileSync(ackPath, 'utf8'))
  assert.equal(ack.graceful, true)
  assert.equal(ack.hostMode, 'tray')

  // 确认原 mock supervisor 进程已彻底退出（无孤儿 node.exe）
  let stillAlive = false
  try { process.kill(mockPid, 0); stillAlive = true } catch {}
  assert.equal(stillAlive, false, '退出后不得遗留孤儿 node.exe 进程')
})
