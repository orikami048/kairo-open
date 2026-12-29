import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { uptime } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { resolveAppDir, resolveAppRoot, resolveDataDir } from './paths.ts'
import { createPreUpgradeDbBackup, pruneOldReleases, pruneOldUpgradeBackups, readSlotState, releaseDirFor, verifySqliteIntegrity, writeSlotState } from './updater.ts'

export const RESTART_EXIT_CODE = 75

export interface InstanceLockInfo {
  pid: number
  mode: 'web' | 'cli' | 'supervisor'
  port?: number
  startedAt: string
}

export interface InstanceLock {
  path: string
  setPort: (port: number) => void
  release: () => void
}

export class InstanceAlreadyRunningError extends Error {
  readonly holder: Partial<InstanceLockInfo>
  constructor(lockPath: string, holder: Partial<InstanceLockInfo>) {
    const portInfo = holder.port ? `，端口 ${holder.port}` : ''
    const pidInfo = holder.pid ? `（PID ${holder.pid}${portInfo}）` : ''
    super(`Kairo 实例已在运行${pidInfo}，请勿重复启动（锁文件：${lockPath}）`)
    this.name = 'InstanceAlreadyRunningError'
    this.holder = holder
  }
}

export function isProcessAlive(pid: number, startedAt?: string): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  const lockedAt = Date.parse(startedAt ?? '')
  // 锁早于本次开机，或当前 PID 的创建时间晚于锁，都表明进程号已复用。
  // 给系统时钟与运行时间的精度差留出余量。
  const cutoff = lockedAt + 2_000
  if (cutoff < Date.now() - uptime() * 1000) return false
  if (pid === process.pid) return !(cutoff < Date.now() - process.uptime() * 1000)
  try {
    process.kill(pid, 0)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') return false
  }
  // 同一次开机也可能复用 PID。仅在争用现存锁时查询，查询失败时保留锁。
  if (process.platform === 'win32' && Number.isFinite(lockedAt)) {
    try {
      const shell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      const start = execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command',
        `[DateTimeOffset]::new((Get-Process -Id ${pid} -ErrorAction Stop).StartTime).ToUnixTimeMilliseconds()`],
      { windowsHide: true, timeout: 3000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      if (Number(start) > cutoff) return false
    } catch { /* 无权读取创建时间时，不抢占存活进程的锁 */ }
  }
  return true
}

// 数据库路径级单实例锁：避免 Web 实例与 CLI 实例（或双击重复启动）同时连接飞书造成随机分流与写锁争抢
export function acquireInstanceLock(
  lockPath: string,
  info: Omit<InstanceLockInfo, 'pid' | 'startedAt'>,
  checkAlive: (pid: number, startedAt?: string) => boolean = isProcessAlive,
): InstanceLock {
  const abs = resolve(lockPath)
  mkdirSync(dirname(abs), { recursive: true })
  const payload: InstanceLockInfo = {
    pid: process.pid,
    mode: info.mode,
    port: info.port,
    startedAt: new Date().toISOString(),
  }

  const temp = abs + '.' + randomUUID() + '.tmp'
  const writeTemp = () => writeFileSync(temp, JSON.stringify(payload, null, 2) + '\n', { flag: 'wx' })
  const ownsLock = () => {
    const current = JSON.parse(readFileSync(abs, 'utf8')) as Partial<InstanceLockInfo>
    return current.pid === payload.pid && current.startedAt === payload.startedAt
  }
  // 使用 SQLite 内核文件锁（Windows LockFileEx / POSIX fcntl）保护陈旧锁回收临界区，彻底消除多进程回收 TOCTOU。
  // 注意：遵循 flock/fcntl 约定，release() 绝不 unlink mutexPath，避免 POSIX 删除已打开锁文件后新建同路径 inode 破坏互斥。
  const mutexPath = abs + '.mutex.db'
  const withReclaimMutex = <T>(fn: () => T): T => {
    const db = new DatabaseSync(mutexPath)
    try {
      db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS _kairo_lock_mutex (id INTEGER PRIMARY KEY);')
      try {
        const result = fn()
        db.exec('COMMIT;')
        return result
      } catch (err) {
        try { if (db.isTransaction) db.exec('ROLLBACK;') } catch {}
        throw err
      }
    } finally {
      try { db.close() } catch {}
    }
  }
  try {
    writeTemp()
    try {
      linkSync(temp, abs)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      withReclaimMutex(() => {
        try {
          linkSync(temp, abs)
          return
        } catch (retryErr) {
          if ((retryErr as NodeJS.ErrnoException).code !== 'EEXIST') throw retryErr
        }
        let prior: string
        try {
          prior = readFileSync(abs, 'utf8')
        } catch (readErr) {
          if ((readErr as NodeJS.ErrnoException).code === 'ENOENT') {
            linkSync(temp, abs)
            return
          }
          throw readErr
        }
        let holder: Partial<InstanceLockInfo> = {}
        try { holder = JSON.parse(prior) ?? {} } catch {}
        if (holder.pid && checkAlive(holder.pid, holder.startedAt)) throw new InstanceAlreadyRunningError(abs, holder)
        try { unlinkSync(abs) } catch (unlinkErr) {
          if ((unlinkErr as NodeJS.ErrnoException).code !== 'ENOENT') throw unlinkErr
        }
        linkSync(temp, abs)
      })
    }
  } finally { rmSync(temp, { force: true }) }
  return {
    path: abs,
    setPort(port) {
      if (port === payload.port) return
      if (!ownsLock()) throw new InstanceAlreadyRunningError(abs, {})
      payload.port = port
      try { writeTemp(); renameSync(temp, abs) } finally { rmSync(temp, { force: true }) }
    },
    release() {
      try { if (ownsLock()) unlinkSync(abs) } catch {}
    },
  }
}

export function matchesShutdownToken(expected: string, candidate: unknown): boolean {
  if (!expected.trim() || typeof candidate !== 'string') return false
  const token = Buffer.from(expected)
  const actual = Buffer.from(candidate)
  return token.length === actual.length && timingSafeEqual(token, actual)
}

// 写入异常日志与读取两类日志时共用。先屏蔽完整凭据，再处理没有字段名的已知密钥。
export function redactLog(text: string, secrets: (string | undefined)[] = []): string {
  let clean = text
    .replace(/\b(?:Bearer|KAIRO_SHUTDOWN)[ \t]+["']?[^\s"',;}\]]+/gi, '***')
    .replace(/(?:KAIRO_(?:SHUTDOWN_TOKEN|ADMIN_TOKEN|MCP_SECRET|PROMOTE_SECRET)|(?:FEISHU_)?app[_-]?secret|client[_-]?secret|api[_-]?key|(?:tenant_|user_)?access[_-]?token|refresh[_-]?token|\btoken|password)\\?["']?[ \t]*[:=][ \t]*(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s,;&}\]]+)/gi, '***')
    .replace(/\b(?:cli_|sk-|t-)[\w.+/=-]+/gi, '***')
  for (const secret of [
    process.env.KAIRO_SHUTDOWN_TOKEN, process.env.KAIRO_PROMOTE_SECRET, process.env.KAIRO_MCP_SECRET,
    process.env.KAIRO_ADMIN_TOKEN, process.env.FEISHU_APP_SECRET, ...secrets,
  ]) {
    if (secret) clean = clean.replaceAll(secret, '***')
  }
  return clean
}

const CRASH_LOG_LIMIT = 5 * 1024 * 1024

export function appendCrashLog(baseDir: string, label: string, error: unknown) {
  try {
    const logDir = join(resolve(baseDir), 'data')
    mkdirSync(logDir, { recursive: true })
    const msg = error instanceof Error ? (error.stack || error.message) : String(error)
    const file = join(logDir, 'crash.log')
    const entry = redactLog(`[${new Date().toISOString()}] ${label}\n${msg}\n\n`)
    try {
      const size = statSync(file, { throwIfNoEntry: false })?.size ?? 0
      if (size > 0 && size + Buffer.byteLength(entry) > CRASH_LOG_LIMIT) {
        for (let i = 4; i >= 1; i--) {
          const previous = i === 1 ? file : file + '.' + (i - 1)
          if (existsSync(previous)) renameSync(previous, file + '.' + i)
        }
      }
    } catch { /* 轮转时文件可能正被占用，仍尽量记录本次异常 */ }
    appendFileSync(file, entry, 'utf8')
  } catch {}
}

export function readConfiguredPort(baseDir: string, fallback = 3188): number {
  const envPort = Number(process.env.PORT)
  if (Number.isInteger(envPort) && envPort > 0 && envPort <= 65535) return envPort
  const envFile = join(resolve(baseDir), '.env')
  if (existsSync(envFile)) {
    const match = readFileSync(envFile, 'utf8').match(/^\s*(?:export\s+)?PORT\s*=\s*['"]?(\d+)['"]?/m)
    const parsed = Number(match?.[1])
    if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) return parsed
  }
  return fallback
}

export async function probeHealth(url: string, timeoutMs = 3_000): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
    return res.ok
  } catch {
    return false
  }
}

export async function waitForHealthy(url: string, timeoutMs = 15_000, intervalMs = 300): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await probeHealth(url, Math.min(2_000, Math.max(500, deadline - Date.now())))) return true
    await delay(intervalMs)
  }
  return false
}

// 只有当前数据库对应的 Web 进程才能作为桌面窗口的目标。
export async function webPort(
  baseDir: string,
  ready = false,
  childPid?: number,
  expected?: { version?: string, nonce?: string, requirePromoted?: boolean },
): Promise<number | undefined> {
  try {
    const { mode, pid, port } = JSON.parse(readFileSync(join(baseDir, 'data', 'boss-agent.db.lock'), 'utf8')) as InstanceLockInfo
    if (mode !== 'web' || !Number.isInteger(pid) || pid <= 0 || (childPid !== undefined && childPid !== pid)) return
    if (!port || !Number.isInteger(port) || port < 1 || port > 65535) return
    const url = `http://127.0.0.1:${port}/api/health/${ready ? 'ready' : 'live'}`
    const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(childPid ? 3_000 : 1_500) })
    if (!res.ok) return
    const data = await res.json() as {
      ok?: boolean
      pid?: number
      promoted?: boolean
      process?: { pid?: number }
      sqlite?: { ok?: boolean }
      server?: { version?: string }
      readyNonce?: string
    }
    const baseOk = data?.ok === true && (ready ? data.process?.pid === pid && data.sqlite?.ok === true : data.pid === pid)
    if (!baseOk) return
    if (ready && expected?.requirePromoted && data.promoted === false) return
    if (ready && expected?.version && data.server?.version !== expected.version) return
    if (ready && expected?.nonce && data.readyNonce !== expected.nonce) return
    return port
  } catch { /* 启动过程中锁或监听地址可能还没就绪 */ }
}

async function checkLaunch(baseDir: string): Promise<number> {
  if (await webPort(baseDir)) return 0
  // 保留旧版无锁实例的保护，同时避免把其它服务的 200 页面当作 Kairo。
  try {
    const url = `http://127.0.0.1:${readConfiguredPort(baseDir)}/api/state`
    const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(1_500) })
    if (res.ok) {
      const state = await res.json()
      if (state?.config && state.feishu && Array.isArray(state.cards) && Array.isArray(state.tasks)) return 2
    }
  } catch { /* 无旧实例 */ }
  return 1
}

export class CrashBudget {
  private readonly timestamps: number[] = []
  private readonly maxCrashes: number
  private readonly windowMs: number
  private readonly now: () => number

  constructor(opts: { maxCrashes?: number, windowMs?: number, now?: () => number } = {}) {
    this.maxCrashes = opts.maxCrashes ?? 6
    this.windowMs = opts.windowMs ?? 2 * 60_000
    this.now = opts.now ?? Date.now
  }

  recordCrash(): { allowed: boolean, count: number, backoffMs: number } {
    const ts = this.now()
    while (this.timestamps.length && ts - this.timestamps[0] > this.windowMs) {
      this.timestamps.shift()
    }
    this.timestamps.push(ts)
    const count = this.timestamps.length
    const allowed = count <= this.maxCrashes
    const backoffs = [2_000, 5_000, 10_000, 20_000, 30_000, 30_000]
    const backoffMs = backoffs[Math.min(backoffs.length - 1, count - 1)]
    return { allowed, count, backoffMs }
  }
}

export function resolveReleaseEntryScript(releaseDir: string): string | null {
  const candidates = [
    join(releaseDir, 'app', 'web.mjs'),
    join(releaseDir, 'src', 'web.ts'),
  ]
  return candidates.find(p => existsSync(p)) ?? null
}

/**
 * 原子、可崩溃恢复地将失败的 pending 升级回滚到上一已知良好版本，并按需恢复升级前即时拍摄的 SQLite 备份。
 * 任何恢复步骤失败时绝不清除回滚元数据，返回 ok: false 阻止覆盖生产数据库。
 */
export function rollbackPendingUpgrade(
  appRoot: string,
  dataDir: string,
  reason: string,
): { ok: boolean, rolledBackFrom?: string, activeVersion: string, dbRestored: boolean, error?: string } {
  const slot = readSlotState(appRoot)
  const failedVer = slot.pendingVersion
  let dbRestored = false
  if (slot.pendingBackupPath) {
    if (!existsSync(slot.pendingBackupPath)) {
      const errMsg = `升级前数据库备份丢失：${slot.pendingBackupPath}`
      appendCrashLog(dataDir, '自动回滚终止（保留回滚元数据）', errMsg)
      return { ok: false, rolledBackFrom: failedVer, activeVersion: slot.activeVersion, dbRestored: false, error: errMsg }
    }
    const dbLockPath = join(resolve(dataDir), 'data', 'boss-agent.db.lock')
    let dbLock: InstanceLock | undefined
    try {
      // 独占数据库锁，确认没有残留 Web 进程仍在写库
      dbLock = acquireInstanceLock(dbLockPath, { mode: 'supervisor' })
      const expectedMeta = slot.pendingBackupSize && slot.pendingBackupSha256
        ? { size: slot.pendingBackupSize, sha256: slot.pendingBackupSha256 }
        : undefined
      if (!verifySqliteIntegrity(slot.pendingBackupPath, expectedMeta)) {
        throw new Error('备份文件魔数/SHA-256/PRAGMA quick_check 核验未通过')
      }
      const dbPath = join(resolve(dataDir), 'data', 'boss-agent.db')
      const tempRestore = `${dbPath}.restore.${randomUUID()}.tmp`
      copyFileSync(slot.pendingBackupPath, tempRestore)
      if (!verifySqliteIntegrity(tempRestore, expectedMeta)) {
        try { rmSync(tempRestore, { force: true }) } catch {}
        throw new Error('临时恢复副本完整性校验失败')
      }
      // 先将失败版本可能改动过的现网库及其 WAL/SHM 整组移至可恢复归档目录，再原子替换
      const archiveDir = join(resolve(dataDir), 'data', 'backups', `failed-upgrade-${Date.now()}`)
      mkdirSync(archiveDir, { recursive: true })
      const movedOriginals: Array<{ from: string, to: string }> = []
      try {
        for (const suffix of ['', '-wal', '-shm']) {
          const src = dbPath + suffix
          if (existsSync(src)) {
            const dst = join(archiveDir, `boss-agent.db${suffix}`)
            renameSync(src, dst)
            movedOriginals.push({ from: src, to: dst })
          }
        }
        renameSync(tempRestore, dbPath)
        dbRestored = true
      } catch (swapErr) {
        try { rmSync(tempRestore, { force: true }) } catch {}
        // 若替换失败则尽量把原文件组迁回原位
        for (const item of movedOriginals.reverse()) {
          try { if (!existsSync(item.from) && existsSync(item.to)) renameSync(item.to, item.from) } catch {}
        }
        throw swapErr
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err)
      appendCrashLog(dataDir, '自动回滚恢复升级前数据库失败（保留回滚元数据并中止）', err)
      return { ok: false, rolledBackFrom: failedVer, activeVersion: slot.activeVersion, dbRestored: false, error: errMsg }
    } finally {
      try { dbLock?.release() } catch {}
    }
  } else if (slot.databasePreviouslyExisted === false) {
    // 若升级前本来不存在数据库，但失败的新版本新建了可能不兼容的库，则把新建库归档移走
    const dbLockPath = join(resolve(dataDir), 'data', 'boss-agent.db.lock')
    let dbLock: InstanceLock | undefined
    try {
      dbLock = acquireInstanceLock(dbLockPath, { mode: 'supervisor' })
      const dbPath = join(resolve(dataDir), 'data', 'boss-agent.db')
      if (existsSync(dbPath)) {
        const archiveDir = join(resolve(dataDir), 'data', 'backups', `failed-fresh-db-${Date.now()}`)
        mkdirSync(archiveDir, { recursive: true })
        for (const suffix of ['', '-wal', '-shm']) {
          const src = dbPath + suffix
          if (existsSync(src)) renameSync(src, join(archiveDir, `boss-agent.db${suffix}`))
        }
      }
    } catch (err) {
      appendCrashLog(dataDir, '归档失败新版本创建的数据库异常', err)
    } finally {
      try { dbLock?.release() } catch {}
    }
  }
  if (failedVer) {
    slot.failedVersions[failedVer] = { reason, failedAt: Date.now() }
  }
  delete slot.pendingVersion
  delete slot.pendingSeq
  delete slot.pendingSha256
  delete slot.pendingAttempts
  delete slot.pendingBackupPath
  delete slot.pendingBackupSha256
  delete slot.pendingBackupSize
  delete slot.databasePreviouslyExisted
  writeSlotState(appRoot, slot)
  appendCrashLog(dataDir, `自动更新版本 v${failedVer || '?'} 启动核验失败，已回滚至 v${slot.activeVersion} (dbRestored=${dbRestored})`, reason)
  return { ok: true, rolledBackFrom: failedVer, activeVersion: slot.activeVersion, dbRestored }
}

export function promotePendingUpgrade(appRoot: string, version: string, dataDir?: string): { activeVersion: string, previousVersion?: string } {
  const slot = readSlotState(appRoot, version)
  if (slot.pendingVersion !== version) {
    return { activeVersion: slot.activeVersion, previousVersion: slot.previousVersion }
  }
  const prev = slot.activeVersion
  slot.previousVersion = prev
  slot.previousSeq = slot.activeSeq
  slot.activeVersion = version
  if (slot.pendingSeq && slot.pendingSeq > slot.activeSeq) {
    slot.activeSeq = slot.pendingSeq
  }
  delete slot.pendingVersion
  delete slot.pendingSeq
  delete slot.pendingSha256
  delete slot.pendingAttempts
  delete slot.pendingBackupPath
  delete slot.pendingBackupSha256
  delete slot.pendingBackupSize
  delete slot.databasePreviouslyExisted
  writeSlotState(appRoot, slot)
  pruneOldReleases(appRoot, [slot.activeVersion, ...(slot.previousVersion ? [slot.previousVersion] : [])])
  if (dataDir) pruneOldUpgradeBackups(dataDir, 3)
  return { activeVersion: slot.activeVersion, previousVersion: slot.previousVersion }
}

async function notifyPromote(port: number, promoteSecret: string): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/system/promote`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: promoteSecret }),
        signal: AbortSignal.timeout(5_000),
      })
      if (res.ok) {
        const data = await res.json().catch(() => null) as { ok?: boolean, promoted?: boolean } | null
        if (data?.ok === true && data?.promoted === true) return true
      }
    } catch {}
    await delay(300)
  }
  return false
}

async function requestWebShutdown(baseDir: string, child: ReturnType<typeof spawn>, token: string) {
  // 启动时首选端口可能被别的程序占用。等当前子进程发布实际端口并核对 PID，避免把令牌发给其他服务。
  while (child.pid && child.exitCode === null && child.signalCode === null) {
    const actual = await webPort(baseDir, false, child.pid)
    if (!actual) {
      await delay(100)
      continue
    }
    if (child.exitCode !== null || child.signalCode !== null) return
    const origin = 'http://127.0.0.1:' + actual
    const res = await fetch(origin + '/api/system/shutdown', {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ token }),
      signal: AbortSignal.timeout(3_000),
    })
    await res.body?.cancel()
    if (!res.ok) throw new Error('HTTP ' + res.status)
    return
  }
}

// 当前 Windows 用户态轻量守护进程（保留 CurrentUser DPAPI 微信凭据与 CLI 登录态，绝不使用 SYSTEM 服务）
async function runSupervisor() {
  const baseDir = resolveDataDir()
  const appRoot = resolveAppRoot()
  const devAppDir = resolveAppDir()
  const shutdownToken = process.env.KAIRO_SHUTDOWN_TOKEN ?? ''
  const tray = process.env.KAIRO_HOST_MODE === 'tray'
  let child: ReturnType<typeof spawn> | undefined
  // 托盘宿主意外退出时输出管道可能先于 stdin 关闭。继续排空子进程输出，避免 EPIPE 或写阻塞。
  process.stdout.on('error', () => child?.stdout?.resume())
  process.stderr.on('error', () => child?.stderr?.resume())
  let port = readConfiguredPort(baseDir)
  const status = await checkLaunch(baseDir)
  if (status === 0) {
    console.log('Kairo 服务已在运行，无需重复拉起。')
    return
  }
  if (status === 2) {
    console.error(`端口 ${port} 正被旧版 Kairo 占用，请先关闭旧的 Node/Kairo 进程后再启动。`)
    process.exitCode = 2
    return
  }

  let lock: InstanceLock
  try {
    lock = acquireInstanceLock(join(baseDir, 'data', 'supervisor.lock'), { mode: 'supervisor', port })
  } catch (error) {
    console.error(error instanceof Error ? error.message : '守护进程已在运行')
    process.exitCode = 0
    return
  }

  let stopping = false
  const budget = new CrashBudget()

  const finishStop = () => {
    lock.release()
    process.exit(0)
  }
  const stopAll = () => {
    if (stopping) return
    stopping = true
    const active = child
    if (!active?.pid || active.exitCode !== null || active.signalCode !== null) return finishStop()
    active.once('close', finishStop)
    // 端口探测和 HTTP 请求也计入 8 秒，不能让无响应的请求拖住退出。
    setTimeout(() => {
      if (active.exitCode !== null || active.signalCode !== null) return finishStop()
      appendCrashLog(baseDir, '服务停机超时，强制终止子进程', 'pid=' + active.pid)
      active.once('exit', finishStop)
      try { if (!active.kill('SIGKILL')) finishStop() } catch { finishStop() }
    }, 8_000)
    if (shutdownToken) {
      void requestWebShutdown(baseDir, active, shutdownToken).catch(err => appendCrashLog(baseDir, '请求服务停机失败', err))
    }
  }
  process.on('SIGINT', stopAll)
  process.on('SIGTERM', stopAll)
  process.once('exit', () => lock.release())

  const input = shutdownToken || tray
    ? createInterface({ input: process.stdin.setEncoding('utf8'), terminal: false, crlfDelay: Infinity })
    : undefined
  input?.on('line', line => {
    const prefix = 'KAIRO_SHUTDOWN '
    if (line.startsWith(prefix) && matchesShutdownToken(shutdownToken, line.slice(prefix.length))) stopAll()
  })
  input?.on('error', () => { if (tray) stopAll() })
  if (tray) process.stdin.once('end', stopAll)

  while (!stopping) {
    let launchEntry = join(devAppDir, 'src', 'web.ts')
    let launchAppDir = devAppDir
    let pendingTarget: string | undefined
    let launchNonce = ''
    let promoteSecret = ''

    if (appRoot) {
      let slot = readSlotState(appRoot)
      if (slot.pendingVersion) {
        const pendingDir = releaseDirFor(appRoot, slot.pendingVersion)
        const pendingEntry = resolveReleaseEntryScript(pendingDir)
        const attempts = slot.pendingAttempts ?? 0
        if (!pendingEntry || attempts >= 2) {
          const rb = rollbackPendingUpgrade(appRoot, baseDir, !pendingEntry ? 'missing_release_entry' : 'exceeded_pending_attempts')
          if (!rb.ok) {
            console.error('[Kairo Supervisor] 自动回滚恢复数据库失败，为保护本地数据已暂停启动，请检查 data/crash.log')
            process.exitCode = 1
            break
          }
          slot = readSlotState(appRoot)
        } else {
          // 首次切换新版本前，在旧进程完全退出并独占数据库锁的状态下即时拍摄 SQLite 备份！
          if (!slot.pendingBackupPath && attempts === 0) {
            let dbLock: InstanceLock | undefined
            try {
              dbLock = acquireInstanceLock(join(baseDir, 'data', 'boss-agent.db.lock'), { mode: 'supervisor' })
              const bk = createPreUpgradeDbBackup(baseDir, slot.activeVersion, slot.pendingVersion)
              if (bk.status === 'failed') {
                appendCrashLog(baseDir, `升级前数据库备份失败，已中止切换 v${slot.pendingVersion}`, bk.error)
                slot.failedVersions[slot.pendingVersion] = { reason: `pre_upgrade_backup_failed: ${bk.error}`, failedAt: Date.now() }
                delete slot.pendingVersion
                delete slot.pendingSeq
                delete slot.pendingSha256
                delete slot.pendingAttempts
                delete slot.pendingBackupPath
                delete slot.pendingBackupSha256
                delete slot.pendingBackupSize
                delete slot.databasePreviouslyExisted
                writeSlotState(appRoot, slot)
              } else if (bk.status === 'ok') {
                slot.pendingBackupPath = bk.backupPath
                slot.pendingBackupSha256 = bk.sha256
                slot.pendingBackupSize = bk.size
                slot.databasePreviouslyExisted = true
              } else {
                slot.databasePreviouslyExisted = false
              }
            } catch (err) {
              appendCrashLog(baseDir, '升级前独占数据库锁失败，暂缓切换新版本', err)
              delete slot.pendingVersion
              delete slot.pendingSeq
              delete slot.pendingSha256
              delete slot.pendingAttempts
              writeSlotState(appRoot, slot)
            } finally {
              try { dbLock?.release() } catch {}
            }
          }
          if (slot.pendingVersion) {
            pendingTarget = slot.pendingVersion
            launchNonce = randomUUID()
            promoteSecret = randomUUID()
            slot.pendingAttempts = attempts + 1
            writeSlotState(appRoot, slot)
            launchAppDir = pendingDir
            launchEntry = pendingEntry
          }
        }
      }
      if (!pendingTarget) {
        const activeDir = releaseDirFor(appRoot, slot.activeVersion)
        const activeEntry = resolveReleaseEntryScript(activeDir)
        if (!activeEntry) {
          appendCrashLog(baseDir, `未找到版本 v${slot.activeVersion} 入口文件`, activeDir)
          process.exitCode = 1
          break
        }
        launchAppDir = activeDir
        launchEntry = activeEntry
      }
    }

    console.log(
      pendingTarget
        ? `[Kairo Supervisor] 正在灰度试运行新版本 v${pendingTarget}（首选端口 ${port}）...`
        : `[Kairo Supervisor] 启动本地服务（首选端口 ${port}）...`,
    )
    const monitored = spawn(process.execPath, [launchEntry], {
      cwd: baseDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: {
        ...process.env,
        KAIRO_HOST_MODE: process.env.KAIRO_HOST_MODE,
        KAIRO_SHUTDOWN_TOKEN: process.env.KAIRO_SHUTDOWN_TOKEN,
        PORT: String(port),
        KAIRO_DATA_DIR: baseDir,
        KAIRO_APP_DIR: launchAppDir,
        ...(appRoot ? { KAIRO_APP_ROOT: appRoot } : {}),
        KAIRO_SUPERVISED: '1',
        ...(pendingTarget
          ? { KAIRO_PENDING_UPGRADE: '1', KAIRO_READY_NONCE: launchNonce, KAIRO_PROMOTE_SECRET: promoteSecret }
          : { KAIRO_PENDING_UPGRADE: '0', KAIRO_READY_NONCE: '', KAIRO_PROMOTE_SECRET: '' }),
      },
    })

    let probeFailures = 0
    let pendingPromoted = !pendingTarget
    const graceUntil = Date.now() + 20_000
    child = monitored
    monitored.stdout.on('error', () => {}).pipe(process.stdout, { end: false })
    monitored.stderr.on('error', () => {}).pipe(process.stderr, { end: false })

    if (pendingTarget && appRoot) {
      monitored.once('exit', () => {
        // 试运行开始前已持久化计数，正常停机应退回这一次，避免下次启动时误判为连续失败。
        if (!stopping || pendingPromoted) return
        try {
          const slot = readSlotState(appRoot)
          if (slot.pendingVersion !== pendingTarget) return
          slot.pendingAttempts = Math.max(0, (slot.pendingAttempts ?? 0) - 1)
          writeSlotState(appRoot, slot)
        } catch (err) { appendCrashLog(baseDir, '停机时恢复试运行次数失败', err) }
      })
    }

    // 两阶段安全晋升：
    // Phase 1：在子进程零业务副作用状态下核验 PID + 版本 + readyNonce + SQLite 就绪；
    // Phase 2：先持久提交槽位切换（清除回滚元数据，确保一旦开业务流量绝不再覆写生产库），再握手私有 promoteSecret 放行业务流量与后台集成。
    const pendingWatch = pendingTarget && appRoot
      ? (async () => {
          try {
            const deadline = Date.now() + 20_000
            while (!stopping && child === monitored && monitored.exitCode === null && Date.now() < deadline) {
              const actual = await webPort(baseDir, true, monitored.pid, { version: pendingTarget, nonce: launchNonce })
              if (stopping || child !== monitored || monitored.exitCode !== null) return
              if (actual) {
                if (actual !== port) {
                  port = actual
                  try { lock.setPort(port) } catch {}
                }
                promotePendingUpgrade(appRoot, pendingTarget, baseDir)
                pendingPromoted = true
                const acked = await notifyPromote(actual, promoteSecret)
                if (!acked && !stopping && child === monitored && monitored.exitCode === null) {
                  appendCrashLog(baseDir, `新版本 v${pendingTarget} 已晋升但放行握手超时，重启子进程直接以主版本运行`, `pid=${monitored.pid}`)
                  try { monitored.kill('SIGKILL') } catch {}
                  return
                }
                console.log(`[Kairo Supervisor] 新版本 v${pendingTarget} 健康核验与两阶段晋升完成，已切换为主版本！`)
                return
              }
              await delay(400)
            }
            if (!stopping && child === monitored && monitored.exitCode === null && !pendingPromoted) {
              appendCrashLog(baseDir, `新版本 v${pendingTarget} 20 秒健康核验超时，强制终止并准备回滚`, `pid=${monitored.pid}`)
              try { monitored.kill('SIGKILL') } catch {}
            }
          } catch (err) {
            if (stopping) return
            appendCrashLog(baseDir, `新版本 v${pendingTarget} 晋升提交异常，终止试运行并保留回滚元数据`, err)
            try { monitored.kill('SIGKILL') } catch {}
          }
        })()
      : undefined

    const probeTimer = setInterval(async () => {
      if (stopping || monitored.exitCode !== null || Date.now() < graceUntil || !pendingPromoted) return
      const actual = await webPort(baseDir, false, monitored.pid)
      if (stopping || child !== monitored || monitored.exitCode !== null) return
      if (actual) {
        probeFailures = 0
        if (actual !== port) {
          port = actual
          try { lock.setPort(port) } catch (err) { appendCrashLog(baseDir, '记录监听端口失败', err) }
        }
      } else {
        probeFailures++
        if (probeFailures >= 3) {
          appendCrashLog(baseDir, '健康探针连续 3 次无响应，强制重启子进程', `pid=${monitored.pid}`)
          try { monitored.kill('SIGKILL') } catch {}
        }
      }
    }, 15_000)
    probeTimer.unref()

    const exit = await new Promise<{ code: number | null, signal: NodeJS.Signals | null }>(resolveExit => {
      monitored.once('exit', (code, signal) => resolveExit({ code, signal }))
      monitored.once('error', err => {
        appendCrashLog(baseDir, '子进程启动失败', err)
        resolveExit({ code: 1, signal: null })
      })
    })
    clearInterval(probeTimer)
    if (stopping) return
    if (pendingWatch) await pendingWatch

    if (stopping) break

    // 优先处理未晋升新版本的任何退出（含异常返回 0/2），防止损坏的新版本导致服务停摆
    if (pendingTarget && !pendingPromoted && appRoot) {
      const slot = readSlotState(appRoot)
      if ((slot.pendingAttempts ?? 0) >= 2) {
        const rb = rollbackPendingUpgrade(appRoot, baseDir, `exit code=${exit.code} signal=${exit.signal}`)
        if (!rb.ok) {
          console.error('[Kairo Supervisor] 自动回滚恢复数据库失败，为保护本地数据已暂停启动，请检查 data/crash.log')
          process.exitCode = 1
          break
        }
      } else {
        appendCrashLog(baseDir, `新版本 v${pendingTarget} 首次试运行失败 (code=${exit.code})，重试一次`, '')
      }
      await delay(500)
      continue
    }

    if (exit.code === 0 || exit.code === 2) break

    if (exit.code === RESTART_EXIT_CODE) {
      console.log('[Kairo Supervisor] 收到界面重启请求，正在重新拉起最新服务...')
      await delay(300)
      continue
    }

    const crash = budget.recordCrash()
    appendCrashLog(baseDir, `服务异常退出 (code=${exit.code}, signal=${exit.signal}, 第 ${crash.count} 次)`, `backoff=${crash.backoffMs}ms`)
    if (!crash.allowed) {
      console.error(`[Kairo Supervisor] 2 分钟内连续崩溃 ${crash.count} 次，触发熔断停止重启，请检查 data/crash.log`)
      process.exitCode = 1
      break
    }
    console.log(`[Kairo Supervisor] ${crash.backoffMs / 1000}s 后自动拉起服务...`)
    await delay(crash.backoffMs)
  }

  input?.close()
  lock.release()
}

const BUNDLED_ENTRY = (globalThis as Record<string, unknown>).__KAIRO_BUNDLED_ENTRY__
if (import.meta.main && (!BUNDLED_ENTRY || BUNDLED_ENTRY === 'supervisor')) {
  const dataDir = resolveDataDir()
  if (process.argv.includes('--check-live')) {
    process.exitCode = await checkLaunch(dataDir)
  } else if (process.argv.includes('--wait-ready')) {
    const deadline = Date.now() + 45_000
    let port: number | undefined
    do {
      port = await webPort(dataDir, true, undefined, { requirePromoted: true })
      if (port) break
      await delay(300)
    } while (Date.now() < deadline)
    if (port) console.log(port)
    else process.exitCode = 1
  } else {
    void runSupervisor()
  }
}
