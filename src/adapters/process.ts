import { execFile, spawn } from 'node:child_process'
import { existsSync, openSync, readFileSync, readSync, closeSync, statSync } from 'node:fs'
import { delimiter, dirname, extname, join, resolve, sep } from 'node:path'
import type { Engine, AgentTurnResult } from './types.ts'

export const windows = process.platform === 'win32'
const systemTool = (name: string) => join(process.env.SystemRoot || 'C:\\Windows', 'System32', name + '.exe')

function isNodeShebangFile(filePath: string): boolean {
  let fd: number | undefined
  try {
    fd = openSync(filePath, 'r')
    const buf = Buffer.alloc(128)
    const n = readSync(fd, buf, 0, 128, 0)
    const firstLine = buf.subarray(0, n).toString('utf8').split(/\r?\n/, 1)[0] || ''
    return /^#!.*\bnode\b/i.test(firstLine)
  } catch {
    return false
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch {}
    }
  }
}

function resolveCmdShimTarget(cmdPath: string): string | undefined {
  const dir = dirname(cmdPath)
  const source = readFileSync(cmdPath, 'utf8').replace(/%~dp0|%dp0%/gi, () => dir + '\\')
  const isRuntimeExe = (p: string) => /[\\/](?:node|cmd|powershell|pwsh)\.exe$/i.test(p)
  const validScript = (p: string) =>
    statSync(p, { throwIfNoEntry: false })?.isFile() === true && (/\.[cm]?js$/i.test(p) || isNodeShebangFile(p))
  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || /^(?:rem\b|::)/i.test(line)) continue
    const nodeShim = line.match(/"(?:%_prog%|[^"\r\n]*[\\/]node\.exe|node\.exe)"\s+"([^"\r\n]+)"/i)
    if (nodeShim) {
      const candidate = resolve(dir, nodeShim[1].replaceAll('\\', sep))
      if (!isRuntimeExe(candidate) && validScript(candidate)) return candidate
    }
    const direct = line.match(/^@?"([^"\r\n]+\.(?:[cm]?js|exe))"(?:\s|$)/i)
    if (direct) {
      const candidate = resolve(dir, direct[1].replaceAll('\\', sep))
      if (!isRuntimeExe(candidate) && statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate
    }
  }
  return undefined
}

export function executable(bin: string, nodeExe?: string) {
  const dirs = /[\\/]/.test(bin) ? [''] : (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  const extensions = windows && !extname(bin)
    ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';') : ['']
  let path = dirs.flatMap(dir => extensions.map(ext => resolve(dir.replace(/^"|"$/g, ''), bin + ext)))
    .find(file => statSync(file, { throwIfNoEntry: false })?.isFile())
  if (!path && windows) {
    const npmBin = process.env.APPDATA ? join(process.env.APPDATA, 'npm') : ''
    const fallback = bin === 'agy' ? 'D:/agy-cli/agy.exe'
      : bin === 'codex' && npmBin ? join(npmBin, 'codex.cmd')
      : bin === 'codebuddy' && npmBin ? join(npmBin, 'codebuddy.cmd')
      : bin === 'dsh' && npmBin ? join(npmBin, 'dsh.cmd') : ''
    if (fallback && statSync(fallback, { throwIfNoEntry: false })?.isFile()) path = fallback
  }
  if (!path) throw new Error('找不到 CLI，请检查执行路径或 PATH')
  if (/\.cmd$/i.test(path)) {
    const target = resolveCmdShimTarget(path)
    if (!target) throw new Error('无法解析 CLI .cmd 入口，请指向 JS、EXE 或官方 CLI 路径')
    path = target
  }
  if (/\.[cm]?js$/i.test(path) || isNodeShebangFile(path)) return { command: nodeExe || process.execPath, prefix: [path] }
  if (windows && !/\.exe$/i.test(path)) throw new Error('不支持该 CLI 入口类型')
  return { command: path, prefix: [] }
}

const ALLOWED_BASE_ENV = new Set([
  'PATH',
  'PATHEXT',
  'COMSPEC',
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'WINDIR',
  'OS',
  'USERPROFILE',
  'HOME',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'PROGRAMW6432',
  'COMMONPROGRAMFILES',
  'COMMONPROGRAMFILES(X86)',
  'COMMONPROGRAMW6432',
  'PUBLIC',
  'ALLUSERSPROFILE',
  'USERNAME',
  'USERDOMAIN',
  'COMPUTERNAME',
  'TEMP',
  'TMP',
  'TMPDIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'TZ',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'FORCE_COLOR',
  'CI',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_IDENTIFIER',
  'PROCESSOR_LEVEL',
  'PROCESSOR_REVISION',
  'NODE_EXTRA_CA_CERTS',
  'NODE_USE_SYSTEM_CA',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'REQUESTS_CA_BUNDLE',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'FTP_PROXY',
  'SHELL',
  'SHLVL',
  'PWD',
])

const ALLOWED_CODEX_ENV = new Set([
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
  'CODEX_HOME',
  'OPENAI_BASE_URL',
])

export function childEnv(external: boolean, mcpToken?: string) {
  const env: NodeJS.ProcessEnv = {}
  const allowTestVars = Boolean(process.env.NODE_TEST_CONTEXT)
  for (const [key, value] of Object.entries(process.env)) {
    const upper = key.toUpperCase()
    if (ALLOWED_BASE_ENV.has(upper)) {
      env[key] = value
      continue
    }
    if (!external && ALLOWED_CODEX_ENV.has(upper)) {
      env[key] = value
      continue
    }
    if (allowTestVars && upper.startsWith('KAIRO_TEST_')) {
      env[key] = value
    }
  }
  if (mcpToken) env.KAIRO_MCP_TOKEN = mcpToken
  return env
}

export const MAX_CLI_OUTPUT_BYTES = 2 * 1024 * 1024
export const MAX_WRITE_CLI_OUTPUT_BYTES = 8 * 1024 * 1024

export type StdoutLineActivity = boolean | { activity?: boolean, inLongTool?: boolean } | void

export function invoke(
  parse: (stdout: string, code: number | null, stderr: string) => AgentTurnResult,
  bin: string,
  args: string[],
  cwd: string,
  timeout: number,
  stdinText: string,
  engine: Engine,
  options: {
    mcpToken?: string
    buddyKey?: string
    buddyInternetEnvironment?: string
    dshKey?: string
    dshHome?: string
    nodeExe?: string
    extraEnv?: Record<string, string>
    maxOutputBytes?: number
    idleTimeoutMs?: number
    toolIdleTimeoutMs?: number
    onStdoutLine?: (line: string) => StdoutLineActivity
    onTimeoutResult?: (
      reason: 'idle_timeout' | 'wall_timeout',
      stdout: string,
      stderr: string,
      elapsedMs: number,
      lastActivityAt: number,
    ) => Partial<AgentTurnResult>
    earlySettle?: (stdout: string) => boolean
    signal?: AbortSignal
  } = {},
): Promise<AgentTurnResult> {
  const {
    mcpToken,
    buddyKey,
    buddyInternetEnvironment,
    dshKey,
    dshHome,
    nodeExe,
    extraEnv,
    maxOutputBytes = MAX_CLI_OUTPUT_BYTES,
    idleTimeoutMs,
    toolIdleTimeoutMs,
    onStdoutLine,
    onTimeoutResult,
    earlySettle,
    signal,
  } = options
  const canceled: AgentTurnResult = { ok: false, text: '', error: '已取消', failureKind: 'cancelled' }
  if (signal?.aborted) return Promise.resolve(canceled)
  const { command, prefix } = executable(bin, nodeExe)
  const env = childEnv(engine !== 'default', mcpToken)
  if (nodeExe) {
    const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
    env[pathKey] = [dirname(nodeExe), env[pathKey]].filter(Boolean).join(delimiter)
  }
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) env[k] = v
  }
  if (engine === 'workbuddy') {
    if (buddyKey) env.CODEBUDDY_API_KEY = buddyKey
    if (buddyInternetEnvironment) env.CODEBUDDY_INTERNET_ENVIRONMENT = buddyInternetEnvironment
  }
  if (engine === 'dsh') {
    if (dshKey) env.DEEPSEEK_API_KEY = dshKey
    if (dshHome) env.DSH_HOME = dshHome
    else if (process.env.DSH_HOME) env.DSH_HOME = process.env.DSH_HOME
  }
  return new Promise((resolve, reject) => {
    const startedAt = Date.now()
    let lastActivityAt = startedAt
    const child = spawn(command, [...prefix, ...args], {
      cwd, env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    })
    child.stdin.on('error', () => {})
    child.stdin.end(stdinText, 'utf8')
    let stdout = '', stderr = '', lineBuf = '', overflowed = false, settled = false
    let timeoutReason: 'idle_timeout' | 'wall_timeout' | null = null
    let totalBytes = 0
    let settleGrace: NodeJS.Timeout | undefined
    let idleTimer: NodeJS.Timeout | undefined
    let force: NodeJS.Timeout | undefined
    const terminateChild = () => {
      if (force) return
      if (windows && child.pid) {
        execFile(systemTool('taskkill'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 3000 },
          error => { if (error) child.kill('SIGKILL') })
      } else child.kill('SIGTERM')
      force = setTimeout(() => {
        child.kill('SIGKILL')
        child.stdin.destroy()
        child.stdout.destroy()
        child.stderr.destroy()
      }, windows ? 3500 : 1000)
      force.unref()
    }
    const useIdleTimer = idleTimeoutMs !== undefined && idleTimeoutMs > 0 && idleTimeoutMs < timeout
    const armIdleTimer = (inLongTool = false) => {
      if (!useIdleTimer || settled || timeoutReason || overflowed || signal?.aborted) return
      clearTimeout(idleTimer)
      const waitMs = inLongTool && toolIdleTimeoutMs && toolIdleTimeoutMs > idleTimeoutMs!
        ? Math.min(toolIdleTimeoutMs, timeout)
        : idleTimeoutMs!
      idleTimer = setTimeout(() => {
        if (timeoutReason || settled) return
        timeoutReason = 'idle_timeout'
        clearTimeout(settleGrace)
        terminateChild()
      }, waitMs)
      idleTimer.unref()
    }
    const cancel = () => {
      clearTimeout(settleGrace)
      clearTimeout(idleTimer)
      terminateChild()
    }
    signal?.addEventListener('abort', cancel, { once: true })
    const finish = (result: AgentTurnResult) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', cancel)
      clearTimeout(timer)
      clearTimeout(idleTimer)
      clearTimeout(settleGrace)
      resolve(result)
    }
    const dispatchLine = (line: string) => {
      if (!onStdoutLine || !line.trim()) return
      let outcome: StdoutLineActivity
      try { outcome = onStdoutLine(line) } catch { return }
      const active = typeof outcome === 'boolean' ? outcome : Boolean(outcome?.activity)
      if (active) {
        lastActivityAt = Date.now()
        const inLongTool = typeof outcome === 'object' && outcome !== null ? Boolean(outcome.inLongTool) : false
        armIdleTimer(inLongTool)
      }
    }
    const appendCapped = (chunk: string, target: 'out' | 'err') => {
      if (overflowed || settled || signal?.aborted) return
      totalBytes += Buffer.byteLength(chunk, 'utf8')
      if (totalBytes > maxOutputBytes) {
        overflowed = true
        clearTimeout(settleGrace)
        clearTimeout(idleTimer)
        terminateChild()
        return
      }
      if (target === 'out') {
        stdout += chunk
        if (onStdoutLine) {
          lineBuf += chunk
          let idx = lineBuf.indexOf('\n')
          while (idx >= 0) {
            const line = lineBuf.slice(0, idx).replace(/\r$/, '')
            lineBuf = lineBuf.slice(idx + 1)
            dispatchLine(line)
            idx = lineBuf.indexOf('\n')
          }
        }
        if (earlySettle && !settleGrace && earlySettle(stdout)) {
          // 收到终态事件后等待 250ms 让 CLI 自然退出；若卡在收尾清理则先发起终止再返回结果，避免并发删除临时目录冲突
          settleGrace = setTimeout(() => {
            if (overflowed || timeoutReason || settled || signal?.aborted) return
            const parsed = parse(stdout, 0, stderr)
            if (parsed.ok) {
              terminateChild()
              finish(parsed)
            }
          }, 250)
          settleGrace.unref()
        }
      } else stderr += chunk
    }
    child.stdout.setEncoding('utf8').on('data', chunk => appendCapped(chunk, 'out'))
    child.stderr.setEncoding('utf8').on('data', chunk => appendCapped(chunk, 'err'))
    const timer = setTimeout(() => {
      if (timeoutReason || settled) return
      timeoutReason = 'wall_timeout'
      clearTimeout(idleTimer)
      clearTimeout(settleGrace)
      terminateChild()
    }, timeout)
    armIdleTimer(false)
    child.once('error', err => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', cancel)
      clearTimeout(timer)
      clearTimeout(idleTimer)
      clearTimeout(force)
      clearTimeout(settleGrace)
      reject(err)
    })
    child.once('close', code => {
      clearTimeout(force)
      clearTimeout(idleTimer)
      if (lineBuf.trim()) {
        dispatchLine(lineBuf.replace(/\r$/, ''))
        lineBuf = ''
      }
      if (signal?.aborted) return finish(canceled)
      if (overflowed) return finish({ ok: false, text: '', error: 'CLI 输出超过安全上限', failureKind: 'output_limit' })
      if (timeoutReason) {
        const extra = onTimeoutResult
          ? onTimeoutResult(timeoutReason, stdout, stderr, Date.now() - startedAt, lastActivityAt)
          : undefined
        return finish({
          ok: false,
          text: '',
          error: timeoutReason === 'idle_timeout' ? '执行空闲超时' : '执行超时',
          failureKind: timeoutReason,
          ...extra,
        })
      }
      finish(parse(stdout, code, stderr))
    })
  })
}
