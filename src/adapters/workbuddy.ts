import childProcess, { execFile, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, delimiter, dirname, extname, isAbsolute, join, resolve, win32 } from 'node:path'
import { promisify } from 'node:util'
import type {
  AgentLoginResult, AgentTurnResult, EngineAdapter, EngineCliSource, RunnerOptions, WorkbuddyAuthMode,
} from './types.ts'
import { parseModelList } from './models.ts'
import { windows, executable, childEnv, invoke } from './process.ts'

export interface WorkbuddyCliResolution {
  found: boolean
  bin?: string
  source: EngineCliSource
  desktopVersion?: string
  canInteractiveLogin: boolean
}

const system32 = join(process.env.SystemRoot || 'C:\\Windows', 'System32')
const desktopEntry = 'resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs'
const desktopGui = /(?:^|[\\/])(?:WorkBuddy(?:-app)?|Uninstall WorkBuddy|RepairApp)\.exe$/i
const desktopLite = /codebuddy-lite-wb\.mjs$/i

function isFile(path: string) {
  try { return statSync(path, { throwIfNoEntry: false })?.isFile() === true } catch { return false }
}

// 两个适配器共用文件查找和终端生命周期。先查完整 PATH，再查各自的安装目录。
export function findCliFile(bin: string, dirs?: string[]): string | undefined {
  const paths = /[\\/]/.test(bin) || isAbsolute(bin) ? ['']
    : dirs ?? (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  const extensions = windows && !extname(bin) ? ['.exe', '.cmd', ''] : ['']
  for (const dir of paths) {
    for (const ext of extensions) {
      const path = resolve(dir.replace(/^"|"$/g, ''), bin + ext)
      if (isFile(path)) return path
    }
  }
}

export function findNpmCmd() {
  return findCliFile('npm.cmd') ?? findCliFile('npm.cmd', [join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs')])
}

const busyDetail = '登录或安装窗口已打开，请先完成操作或关闭该终端窗口'

export function createLoginTerminal(engine: 'workbuddy' | 'dsh') {
  let active: ChildProcess | undefined
  const buddy = engine === 'workbuddy'
  const launch = async (
    target: { bin: string, nodeExe?: string } | { npm: string } | { script: string, env?: Record<string, string> },
    detail: string,
  ): Promise<AgentLoginResult> => {
    if (active) return { ok: false, detail: busyDetail }
    const failed = { ok: false, detail: '无法打开登录终端，请检查 CLI 和系统终端路径' }
    try {
      const env = childEnv(true)
      if (!buddy && process.env.DSH_HOME) env.DSH_HOME = process.env.DSH_HOME
      // start /wait 的父进程跟随可见终端退出。命令模板固定，路径仅通过独立环境变量传入。
      const args = ['/d', '/v:off', '/c', 'start', buddy ? '"Kairo WorkBuddy"' : '"Kairo DSH"', '/wait', '"%KAIRO_LOGIN_EXE%"']
      if ('script' in target) {
        if (!isFile(target.script)) return failed
        env.KAIRO_LOGIN_EXE = join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
        env.KAIRO_LOGIN_SCRIPT = target.script
        if (target.env) {
          for (const [k, v] of Object.entries(target.env)) env[k] = v
        }
        args.push('-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', '"%KAIRO_LOGIN_SCRIPT%"')
      } else if ('npm' in target) {
        env.KAIRO_LOGIN_EXE = join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
        env.KAIRO_LOGIN_NPM = target.npm
        // Program Files 兜底找到的 npm 可能不在 PATH，新装的全局 shim 也需要找到 node.exe。
        const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
        env[pathKey] = [dirname(target.npm), env[pathKey]].filter(Boolean).join(delimiter)
        // 安装后从 npm 的全局前缀找 shim，兼容尚未刷新 PATH 的新安装。
        args.push('-NoLogo', '-NoProfile', '-Command', buddy
          ? `"& $env:KAIRO_LOGIN_NPM install -g '@tencent-ai/codebuddy-code'; if ($LASTEXITCODE -eq 0) { $p = & $env:KAIRO_LOGIN_NPM prefix -g; & (Join-Path $p 'codebuddy.cmd') }"`
          : `"& $env:KAIRO_LOGIN_NPM install -g '@deepseek-ai/dsh'; if ($LASTEXITCODE -eq 0) { $p = & $env:KAIRO_LOGIN_NPM prefix -g; & (Join-Path $p 'dsh.cmd') web }"`)
      } else {
        if (!isFile(target.bin)) return failed
        const { command, prefix } = executable(target.bin, target.nodeExe)
        if (!isFile(command) || !/\.exe$/i.test(command) || desktopGui.test(command)) return failed
        env.KAIRO_LOGIN_EXE = command
        if (target.nodeExe) {
          const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
          env[pathKey] = [dirname(target.nodeExe), env[pathKey]].filter(Boolean).join(delimiter)
        }
        if (prefix.length) {
          if (!isFile(prefix[0]) || (buddy && desktopLite.test(prefix[0]))) return failed
          env.KAIRO_LOGIN_ENTRY = prefix[0]
          args.push('"%KAIRO_LOGIN_ENTRY%"')
        }
        if (!buddy) args.push('web')
      }
      const cmd = join(system32, 'cmd.exe')
      if (!isAbsolute(cmd) || !isFile(env.KAIRO_LOGIN_EXE)) return failed
      const child = childProcess.spawn(cmd, args, {
        env, cwd: homedir(), shell: false, windowsVerbatimArguments: true, windowsHide: false,
        detached: false, stdio: 'ignore',
      })
      active = child
      const unlock = () => { if (active === child) active = undefined }
      return await new Promise<AgentLoginResult>(resolveLogin => {
        child.once('exit', unlock)
        child.once('error', () => { unlock(); resolveLogin(failed) })
        child.once('spawn', () => resolveLogin({ ok: true, launched: true, detail }))
      })
    } catch { return failed }
  }
  return { launch, isActive: () => Boolean(active) }
}

export function parseDisplayIconDir(raw: string): string | undefined {
  const file = raw.trim().replace(/,\s*-?\d+\s*$/, '').trim().replace(/^"(.*)"$/, '$1').trim()
  if (!file || !/[\\/]/.test(file)) return undefined
  return file.includes('\\') ? win32.dirname(file) : dirname(file)
}

function validVersion(value: string) {
  return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value) && !value.includes('..')
}

export function parseActivationRecordVersion(raw: string): string | undefined {
  const [header, , health, version] = raw.split(/\r?\n/, 4).map(line => line.trim())
  if (header !== 'WB-ACTIVATION-1' || health !== 'healthy' || !version || !validVersion(version)) return
  return version
}

// 数字段按数值比较，正式版本高于预发布版本，预发布标识逐段比较。
function versionDescending(a: string, b: string) {
  const split = (s: string) => s.replace('-', '.').split('.')
  const left = split(a), right = split(b)
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const x = left[i], y = right[i]
    if (x === y) continue
    const xn = /^\d+$/.test(x), yn = /^\d+$/.test(y)
    if (xn && yn) {
      const d = Number(y) - Number(x)
      if (d) return d
    } else if (xn !== yn) return xn ? 1 : -1
    else return x < y ? 1 : -1
  }
  return left.length === 3 || right.length === 3 ? left.length - right.length : right.length - left.length
}

const execFileAsync = promisify(execFile)
let registryCache: { expires: number, roots: string[] } | undefined
let registryInFlight: Promise<string[]> | undefined

export function packageNameForTarget(target: string): string | undefined {
  let dir = dirname(target)
  for (let depth = 0; depth < 4; depth++) {
    const pkgPath = join(dir, 'package.json')
    if (isFile(pkgPath)) {
      try {
        const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: unknown }
        if (typeof parsed.name === 'string') return parsed.name
      } catch { return undefined }
      return undefined
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

export async function refreshWorkbuddyRegistryRoots(force = false): Promise<string[]> {
  if (!windows || process.env.NODE_TEST_CONTEXT) return []
  if (!force && registryCache && Date.now() < registryCache.expires) return registryCache.roots
  if (registryInFlight) return registryInFlight
  const reg = join(system32, 'reg.exe')
  if (!isAbsolute(reg)) return []
  const job = (async () => {
    const roots: string[] = []
    const query = async (...args: string[]) => {
      try {
        const { stdout } = await execFileAsync(reg, ['query', ...args], {
          timeout: 2500, windowsHide: true, encoding: 'buffer', maxBuffer: 512 * 1024, env: childEnv(true),
        })
        const utf8 = stdout.toString('utf8')
        return utf8.includes('\uFFFD') ? new TextDecoder('gbk').decode(stdout) : utf8
      } catch { return '' }
    }
    for (const branch of ['HKCU\\Software', 'HKLM\\Software', 'HKLM\\Software\\WOW6432Node']) {
      const base = branch + '\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
      const matches = await query(base, '/s', '/f', 'WorkBuddy')
      for (const key of new Set(matches.match(/^HKEY_[^\r\n]+/gmi))) {
        const record = await query(key.trim())
        for (const [, field, raw] of record.matchAll(/^\s*(InstallLocation|DisplayIcon)\s+REG_(?:EXPAND_)?SZ\s+([^\r\n]+)/gmi)) {
          const path = raw.trim().replace(/%([^%]+)%/g, (_, name) => process.env[name] ?? _)
          const dir = field.toLowerCase() === 'displayicon' ? parseDisplayIconDir(path) : path.replace(/^"|"$/g, '')
          if (dir && isAbsolute(dir)) roots.push(dir)
        }
      }
    }
    registryCache = { expires: Date.now() + 60_000, roots }
    return roots
  })().finally(() => { if (registryInFlight === job) registryInFlight = undefined })
  registryInFlight = job
  return job
}

function registryRoots() {
  if (!windows || process.env.NODE_TEST_CONTEXT) return []
  return registryCache?.roots ?? []
}

function desktopCli(root: string): WorkbuddyCliResolution | undefined {
  const versions = join(root, 'versions')
  function atVersion(desktopVersion: string): WorkbuddyCliResolution | undefined {
    const bin = join(versions, desktopVersion, desktopEntry)
    if (isFile(bin)) return { found: true, bin, source: 'desktop_v5', desktopVersion, canInteractiveLogin: false }
  }
  try {
    const active = parseActivationRecordVersion(readFileSync(join(root, 'activation.record'), 'utf8'))
    const cli = active && atVersion(active)
    if (cli) return cli
  } catch { /* 没有可用的激活记录，扫描已有版本。 */ }
  try {
    const names = readdirSync(versions, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && validVersion(entry.name)).map(entry => entry.name)
    for (const version of names.sort(versionDescending)) {
      const cli = atVersion(version)
      if (cli) return cli
    }
  } catch { /* 旧版没有 versions。 */ }
  const bin = join(root, desktopEntry)
  if (isFile(bin)) return { found: true, bin, source: 'desktop_legacy', canInteractiveLogin: false }
}

function isOfficialWorkbuddyTarget(target: string): boolean {
  const pkg = packageNameForTarget(target)
  if (pkg === '@tencent-ai/codebuddy-code') return true
  if (pkg && pkg !== '@tencent-ai/codebuddy-code') return false
  return /^codebuddy(?:-code)?(?:\.(?:[cm]?js|exe))?$/i.test(basename(target))
}

function buddyEntry(bin: string, source: 'custom' | 'standalone'): WorkbuddyCliResolution | undefined {
  try {
    if (desktopGui.test(bin)) return
    const { command, prefix } = executable(bin)
    const target = realpathSync(prefix[0] ?? command)
    if (desktopGui.test(target)) return
    const canInteractiveLogin = !desktopLite.test(bin) && !desktopLite.test(target)
    if (source === 'standalone') {
      if (!canInteractiveLogin || !isOfficialWorkbuddyTarget(target)) return
    }
    return { found: true, bin, source, canInteractiveLogin }
  } catch { return }
}

export function resolveWorkbuddyCli(explicitBin?: string): WorkbuddyCliResolution {
  const missing: WorkbuddyCliResolution = { found: false, source: 'missing', canInteractiveLogin: false }
  const explicit = explicitBin?.trim()
  if (explicit) {
    const bin = findCliFile(explicit)
    return (bin && buddyEntry(bin, 'custom')) || missing
  }
  const profile = process.env.USERPROFILE || homedir()
  const common = [
    ...(process.env.APPDATA ? [join(process.env.APPDATA, 'npm')] : []),
    join(profile, '.local', 'bin'), join(profile, '.codebuddy', 'bin'),
  ]
  for (const dirs of [undefined, common]) {
    for (const name of ['codebuddy', 'codebuddy-code']) {
      const bin = findCliFile(name, dirs)
      const cli = bin && buddyEntry(bin, 'standalone')
      if (cli) return cli
    }
  }
  const roots = [
    ...registryRoots(),
    join(process.env.LOCALAPPDATA || join(profile, 'AppData', 'Local'), 'Programs', 'WorkBuddy'),
    join(process.env.ProgramFiles || 'C:\\Program Files', 'WorkBuddy'),
    ...(windows ? ['C:\\WorkBuddy', 'D:\\WorkBuddy', 'E:\\WorkBuddy'] : []),
  ]
  const seen = new Set<string>()
  for (const root of roots) {
    const key = windows ? resolve(root).toLowerCase() : resolve(root)
    if (seen.has(key)) continue
    seen.add(key)
    try {
      if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) continue
      const cli = desktopCli(root)
      if (cli) return cli
    } catch { /* 不可访问的安装目录不影响其余候选。 */ }
  }
  return missing
}

export function resolveWorkbuddyAuthMode(options: Pick<RunnerOptions, 'workbuddyAuthMode' | 'workbuddyKey'>):
  { mode: WorkbuddyAuthMode, effective: 'cli' | 'apikey' } {
  const mode = options.workbuddyAuthMode ?? 'auto'
  return { mode, effective: mode === 'auto' ? (options.workbuddyKey ? 'apikey' : 'cli') : mode }
}

const terminal = createLoginTerminal('workbuddy')
const installUrl = 'https://www.codebuddy.cn/docs/cli/installation'
const npmCmd = 'npm install -g @tencent-ai/codebuddy-code'
export function isWorkbuddySigningIn(): boolean { return terminal.isActive() }

export async function launchWorkbuddyLogin(options: RunnerOptions, mode: 'login' | 'install_and_login'): Promise<AgentLoginResult> {
  if (!windows) return { ok: false, needManualInstall: true, installUrl, npmCmd,
    detail: '请在终端运行 npm install -g @tencent-ai/codebuddy-code 后执行 codebuddy 完成登录' }
  if (isWorkbuddySigningIn()) return { ok: false, detail: busyDetail }
  if (mode === 'login') {
    await refreshWorkbuddyRegistryRoots()
    const cli = resolveWorkbuddyCli(options.workbuddyBin)
    if (!cli.found || !cli.bin || !cli.canInteractiveLogin)
      return { ok: false, needManualInstall: true, installUrl, npmCmd, detail: '请先安装支持扫码登录的 WorkBuddy 独立 CLI' }
    return terminal.launch({ bin: cli.bin }, '已打开 WorkBuddy CLI，请在浏览器完成授权后关闭终端，再回这里点击「验证回复」。')
  }
  const npm = findNpmCmd()
  if (!npm) return { ok: false, needManualInstall: true, installUrl, npmCmd,
    detail: '本机未检测到 npm，请按官方文档在 PowerShell 中安装 WorkBuddy CLI，或切换为 API Key 模式',
    powershellCmd: 'irm https://copilot.tencent.com/cli/install.ps1 | iex' }
  return terminal.launch({ npm }, '已打开终端窗口开始安装并登录 WorkBuddy CLI，请在浏览器完成授权后关闭终端，再回这里点击「重新检测」或「验证回复」。')
}

async function buddyInfo(bin: string, flag: '--version' | '--help') {
  const result = await invoke((stdout, code, stderr) => ({ ok: code === 0, text: (stdout || stderr).trim() }),
    bin, [flag], tmpdir(), 15000, '', 'workbuddy')
  return result.ok ? result.text : ''
}

function buddyResult(stdout: string, code: number | null, stderr: string): AgentTurnResult {
  let message = stdout
  try {
    const data = JSON.parse(stdout)
    const result = Array.isArray(data) ? data.findLast(item => item?.type === 'result') : data
    if (code === 0 && !result?.is_error && result?.subtype === 'success' && typeof result.result === 'string' && result.result.trim())
      return { ok: true, text: result.result.trim() }
    if (result) message = JSON.stringify(result)
  } catch { /* 不回显可能含凭据的原始输出。 */ }
  const reason = stderr + '\n' + message
  const fail = (failureKind: AgentTurnResult['failureKind'], error: string): AgentTurnResult => ({ ok: false, text: '', failureKind, error })
  if (/quota|rate[ _-]?limit|too many requests|insufficient balance|\b429\b|额度|限流|余额不足/i.test(reason))
    return fail('quota', 'WorkBuddy 额度不足或请求过于频繁')
  if (/network|fetch failed|failed to fetch|connection (?:failed|reset|refused)|socket|timeout|timed out|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|连接失败|网络|超时/i.test(reason))
    return fail('network', 'WorkBuddy 网络连接失败，请检查网络后重试')
  if (/Authentication required|please use \/login|not logged in|invalid api key|unauthorized|(?:^|\D)401(?:\D|$)/i.test(reason))
    return fail('auth', 'WorkBuddy CLI 需要登录或检查 API Key')
  return fail('other', 'WorkBuddy 调用失败，请检查账号、模型和连接')
}

export const workbuddyAdapter: EngineAdapter = {
  async models({ workbuddyBin }) {
    try {
      await refreshWorkbuddyRegistryRoots()
      const { bin } = resolveWorkbuddyCli(workbuddyBin)
      if (!bin) return []
      const help = await buddyInfo(bin, '--help')
      const ids = help.match(/--model <model>[\s\S]*?supported:\s*\(([^)]+)\)/i)?.[1]
      return parseModelList(JSON.stringify(ids?.split(',').map(s => s.trim()) ?? []))
    } catch { return [] }
  },
  async check(options) {
    await refreshWorkbuddyRegistryRoots(true)
    const { mode, effective } = resolveWorkbuddyAuthMode(options)
    const region = options.workbuddyRegion ?? 'cn'
    const { source, bin, canInteractiveLogin, desktopVersion } = resolveWorkbuddyCli(options.workbuddyBin)
    const info = { source, cliPath: bin, cliVersion: undefined, authMode: mode, effectiveAuthMode: effective,
      region, canInteractiveLogin, hasApiKey: Boolean(options.workbuddyKey) }
    if (!bin) return { ...info, ok: false, account: 'missing',
      detail: '未找到 WorkBuddy CLI，可一键安装官方 CLI 或安装 WorkBuddy 客户端' }
    const label = source === 'standalone' ? '独立 CLI' : source === 'custom' ? '自定义 CLI'
      : desktopVersion ? `桌面端内置 CLI（${desktopVersion}）` : '桌面端内置 CLI'
    const version = await buddyInfo(bin, '--version').catch(() => '')
    const cliVersion = version.split(/\r?\n/, 1)[0].slice(0, 64)
    if (!cliVersion) return { ...info, ok: false, account: 'installed', detail: label + ' · 无法读取版本，请检查 CLI 路径' }
    const configured = effective === 'apikey' && info.hasApiKey
    const detail = effective === 'apikey'
      ? configured ? `API Key 已配置${region === 'global' ? '（海外版）' : ''}，可验证回复` : '请配置 WorkBuddy API Key'
      : canInteractiveLogin ? 'CLI 模式就绪，请点击「登录账号」或直接「验证回复」'
        : '桌面精简版不支持 CLI 扫码登录，请一键安装独立 CLI 或切换 API Key 模式'
    return { ...info, cliVersion, ok: configured, account: configured ? 'configured' : 'installed',
      detail: `${label} ${cliVersion} · ${detail}` }
  },
  async execute({ request, options, stdinText, timeout, idleTimeoutMs, toolIdleTimeoutMs, maxOutputBytes }) {
    const { effective } = resolveWorkbuddyAuthMode(options)
    if (effective === 'apikey' && !options.workbuddyKey)
      return { ok: false, text: '', error: '请先在设置 → AI 助手 配置 WorkBuddy API Key', failureKind: 'auth' }
    await refreshWorkbuddyRegistryRoots()
    const { bin } = resolveWorkbuddyCli(options.workbuddyBin)
    if (!bin) return { ok: false, text: '', error: '未找到 WorkBuddy CLI，请检查安装路径', failureKind: 'other' }
    const dir = mkdtempSync(join(tmpdir(), 'kairo-workbuddy-'))
    try {
      return await invoke(buddyResult, bin, [
        '--print', '--output-format', 'json', '--tools=', '--strict-mcp-config', '--no-session-persistence',
        ...(options.workbuddyModel ? ['--model', options.workbuddyModel] : []),
      ], dir, timeout, stdinText, 'workbuddy', {
        ...(effective === 'apikey' && { buddyKey: options.workbuddyKey,
          ...((options.workbuddyRegion ?? 'cn') === 'cn' && { buddyInternetEnvironment: 'internal' }) }),
        signal: request.signal, idleTimeoutMs, toolIdleTimeoutMs, maxOutputBytes,
      })
    } catch { return { ok: false, text: '', error: '无法启动 WorkBuddy CLI，请检查安装路径', failureKind: 'other' } }
    finally { rmSync(dir, { force: true, recursive: true, maxRetries: 3 }) }
  },
}
