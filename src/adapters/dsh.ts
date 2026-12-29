import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { parseDocument } from 'yaml'
import type {
  AgentLoginResult, AgentTurnResult, DshAuthMode, EngineAdapter, EngineCliSource, RunnerOptions,
} from './types.ts'
import { executable, invoke, windows } from './process.ts'
import { createLoginTerminal, findCliFile, findNpmCmd, packageNameForTarget } from './workbuddy.ts'

export interface DshCliResolution {
  found: boolean
  bin?: string
  source: EngineCliSource
}

export interface DshNodeResolution {
  compatible: boolean
  current: string
  required: string
  nodeExe?: string
  managed: boolean
}

// 固定官方便携版 Node.js LTS 24.x 版本与 SHA-256，供 Windows 端零管理员权限一键配置 DSH 独立运行环境。
export const DSH_PORTABLE_NODE_VERSION = '24.24.0'
const DSH_PORTABLE_NODE_SHA256: Record<string, string> = {
  x64: '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc',
  arm64: 'e182bd1026a6811c5ef22d8380dcc0bbb78006f752ee911f830f9b418e0da22f',
}

export function managedDshRuntimeBase(): string {
  const localAppData = process.env.LOCALAPPDATA || join(process.env.USERPROFILE || homedir(), 'AppData', 'Local')
  return join(localAppData, 'Kairo', 'runtimes')
}

export function managedDshNodeRoot(): string {
  return join(managedDshRuntimeBase(), 'node-dsh')
}

export function managedDshPrefixDir(): string {
  return join(managedDshRuntimeBase(), 'dsh')
}

function isFileSafe(filePath: string): boolean {
  try { return statSync(filePath, { throwIfNoEntry: false })?.isFile() === true } catch { return false }
}

function semverDesc(a: string, b: string): number {
  const pa = a.replace(/^v/i, '').split('.').map(Number)
  const pb = b.replace(/^v/i, '').split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    const d = (pb[i] || 0) - (pa[i] || 0)
    if (d !== 0) return d
  }
  return 0
}

export function checkDshNodeCompatibility(version?: string): { compatible: boolean, current: string, required: string } {
  const current = version ?? process.versions.node
  const required = 'Node.js >= 24.22.3 (或 >= 26.13.1)'
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(current)
  if (!match) return { compatible: false, current, required }
  const [, major, minor, patch] = match.map(Number)
  const compatible = (major === 24 && (minor > 22 || (minor === 22 && patch >= 3)))
    || (major === 26 && (minor > 13 || (minor === 13 && patch >= 1))) || major > 26
  return { compatible, current, required }
}

export function resolveDshNode(): DshNodeResolution {
  const host = checkDshNodeCompatibility(process.versions.node)
  if (host.compatible) {
    return { ...host, nodeExe: process.execPath, managed: false }
  }
  if (windows) {
    const root = managedDshNodeRoot()
    try {
      const dirs = readdirSync(root, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && /^v?\d+\.\d+\.\d+$/.test(entry.name))
        .map(entry => entry.name)
        .sort(semverDesc)
      for (const name of dirs) {
        const ver = name.replace(/^v/i, '')
        const check = checkDshNodeCompatibility(ver)
        const exe = join(root, name, 'node.exe')
        if (check.compatible && isFileSafe(exe)) {
          return { compatible: true, current: ver, required: host.required, nodeExe: exe, managed: true }
        }
      }
    } catch { /* 尚未配置独立便携版 Node.js */ }
  }
  return { ...host, nodeExe: undefined, managed: false }
}

function isOfficialDshTarget(target: string): boolean {
  const pkg = packageNameForTarget(target)
  if (pkg === '@deepseek-ai/dsh') return true
  if (pkg && pkg !== '@deepseek-ai/dsh') return false
  return /^dsh(?:\.(?:[cm]?js|exe))?$/i.test(basename(target))
}

function dshEntry(bin: string, source: 'custom' | 'standalone'): DshCliResolution | undefined {
  try {
    const { command, prefix } = executable(bin)
    const target = realpathSync(prefix[0] ?? command)
    if (source === 'standalone' && !isOfficialDshTarget(target)) return
    return { found: true, bin, source }
  } catch { return }
}

export function resolveDshCli(explicitBin?: string): DshCliResolution {
  const explicit = explicitBin?.trim()
  if (explicit) {
    const bin = findCliFile(explicit)
    return (bin && dshEntry(bin, 'custom')) || { found: false, source: 'missing' }
  }
  const profile = process.env.USERPROFILE || homedir()
  const common = [
    ...(windows ? [managedDshPrefixDir()] : []),
    ...(process.env.APPDATA ? [join(process.env.APPDATA, 'npm')] : []),
    join(profile, '.local', 'bin'), join(profile, '.dsh', 'bin'),
  ]
  for (const dirs of [undefined, common]) {
    const bin = findCliFile('dsh', dirs)
    const cli = bin && dshEntry(bin, 'standalone')
    if (cli) return cli
  }
  return { found: false, source: 'missing' }
}

export function resolveDshAuthMode(options: Pick<RunnerOptions, 'dshAuthMode' | 'dshKey'>):
  { mode: DshAuthMode, effective: 'account' | 'apikey' } {
  const mode = options.dshAuthMode ?? 'auto'
  return { mode, effective: mode === 'auto' ? (options.dshKey ? 'apikey' : 'account') : mode }
}

const cloudPlugins = ['session-log-deepseek', 'plugin-package-inventory-deepseek', 'session-telemetry-otel']
const disabledPlugins = [
  'tool-registry-ptc', ...cloudPlugins, 'tool-bash', 'tool-pwsh', 'tool-jobs', 'tool-fs', 'tool-fs-search',
  'tool-skill', 'tool-agent-team', 'tool-subagent', 'tool-subagent-fork', 'tool-subagent-control',
  'tool-workflow', 'tool-todo', 'tool-goal', 'tool-web', 'mcp-resources',
]
const accountPlugins = ['credentials', 'authorization', 'deepseek-account']
const modelPart = /^[A-Za-z0-9._/-]{1,80}$/
type Auth = 'account' | 'apikey'
const providerFor = (auth: Auth) => auth === 'account' ? 'deepseek-account' : 'deepseek-official'

function splitModel(value: string, fallbackProvider: string) {
  const parts = value.split(':')
  if (parts.length > 2 || parts.some(part => !modelPart.test(part))) return
  if (parts.length === 1 && !modelPart.test(fallbackProvider)) return
  return { provider: parts.length === 2 ? parts[0] : fallbackProvider, model: parts.at(-1)! }
}

export function buildDshOverlayYaml(opts: { effectiveAuthMode: 'account' | 'apikey', model?: string }): string {
  const expectedProvider = providerFor(opts.effectiveAuthMode)
  const rows = [
    '- id: tool-registry-native\n  config: { allow: [] }',
    ...disabledPlugins.map(id => `- id: ${id}\n  disabled: true`),
    ...accountPlugins.map(id => `- id: ${id}\n  disabled: ${opts.effectiveAuthMode === 'apikey'}`),
  ]
  let targetModel = 'deepseek-flash'
  if (opts.model?.trim()) {
    const pair = splitModel(opts.model.trim(), expectedProvider)
    if (!pair) throw new Error('DSH 模型或提供方格式无效')
    if (pair.provider !== expectedProvider) throw new Error('DSH 模型提供方与当前鉴权模式不匹配')
    targetModel = pair.model
  }
  // patch 会替换整段 config，因此无论是否手动选模型都显式绑定与当前鉴权模式一致的 provider + model，防止账号模式回落到 deepseek-official。
  rows.push(`- id: agent-default-model\n  config:\n    provider: ${JSON.stringify(expectedProvider)}\n    model: ${JSON.stringify(targetModel)}`)
  return rows.join('\n') + '\n'
}

type Row = Record<string, unknown>
function isRow(value: unknown): value is Row {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// YAML 同时接受 JSON。禁止别名展开，也不执行 Harness 配置里的 !!js 表达式。
function parseConfig(text: string): unknown {
  const doc = parseDocument(text, { prettyErrors: false, logLevel: 'silent' })
  if (doc.errors.length || doc.warnings.some(warning => warning.code !== 'TAG_RESOLVE_FAILED')) return
  return doc.toJS({ maxAliasCount: 0 })
}

function visitConfig(value: unknown, visit: (row: Row, key: string) => void, key = '') {
  if (Array.isArray(value)) {
    for (const item of value) visitConfig(item, visit)
  } else if (isRow(value)) {
    visit(value, key)
    for (const [name, child] of Object.entries(value)) visitConfig(child, visit, name)
  }
}

function verifyConfig(stdout: string, code: number | null, stderr: string, auth: Auth): AgentTurnResult {
  const reject = (reason: string): AgentTurnResult => ({
    ok: false, text: '', failureKind: 'other', error: `DSH 安全配置核验失败（${reason}），已拒绝执行`,
  })
  if (code !== 0 || /(?:error|fatal|invalid|unknown|unmatched|not found|no match|ignored|failed)/i.test(stderr))
    return reject('请检查 Harness 版本及 --patch 配置')
  const expectedProvider = providerFor(auth)
  const required = ['tool-registry-native', 'agent-default-model', ...disabledPlugins, ...accountPlugins]
  const protectedIds = new Set(required)
  const seen = new Set<string>()
  try {
    visitConfig(parseConfig(stdout), (row, key) => {
      // 行 id 必须唯一，但多个实例可以来自同一个包（例如 tool-subagent 和 tool-subagent-fork）。
      const pkg = typeof row.name === 'string' ? row.name.replace(/^@deepseek-ai\/dsh-/, '') : ''
      const rowId = typeof row.id === 'string' ? row.id : protectedIds.has(key) ? key : pkg
      if (protectedIds.has(rowId)) {
        if (seen.has(rowId)) throw new Error('duplicate')
        seen.add(rowId)
      }
      // 改名的实例也要逐个检查，不能靠另一条同包的安全配置通过校验。
      for (const id of new Set([rowId, pkg])) {
        if (!protectedIds.has(id)) continue
        if (id === 'tool-registry-native') {
          const allow = 'config' in row ? (isRow(row.config) && row.config.allow) : row.allow
          if (!Array.isArray(allow) || allow.length) throw new Error('allow')
        } else if (id === 'agent-default-model') {
          const cfg = 'config' in row && isRow(row.config) ? row.config : row
          if (cfg.provider !== expectedProvider || typeof cfg.model !== 'string' || !modelPart.test(cfg.model))
            throw new Error('provider')
        } else if (accountPlugins.includes(id)) {
          if (auth === 'apikey' ? row.disabled !== true : row.disabled === true) throw new Error('auth')
        } else if (row.disabled !== true) throw new Error('disabled')
      }
    })
    if (required.some(id => !seen.has(id))) return reject('无法确认工具白名单、默认路由及云端日志、遥测关闭状态')
    return { ok: true, text: '' }
  } catch { return reject('只读工具、鉴权或云端上传配置不安全') }
}

const safetyEnv = { DSH_TELEMETRY_DISABLED: '1', DSH_PERMISSION_MODE: 'read-only' }
const verifiedConfigs = new Map<string, Promise<AgentTurnResult>>()
type DshEnvironment = { extraEnv: typeof safetyEnv, dshHome?: string, dshKey?: string, nodeExe?: string }

async function withWorkspace<T>(auth: Auth, run: (dir: string, env: DshEnvironment) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'kairo-dsh-'))
  try {
    const env: DshEnvironment = { extraEnv: safetyEnv }
    if (auth === 'apikey') {
      env.dshHome = join(dir, 'home')
      mkdirSync(env.dshHome, { mode: 0o700 })
    }
    return await run(dir, env)
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) }
}

// 被动探测也要隔离 API Key 模式的 Home，但无需传入 Key。
function probe(bin: string, auth: Auth, flag: '--version' | '--dump-config', nodeExe?: string) {
  const args = flag === '--version' ? [flag] : ['--profile', 'headless', flag]
  return withWorkspace(auth, (dir, env) => invoke((out, code, err) => ({
    ok: code === 0, text: flag === '--version' ? (out || err).trim() : out,
  }), bin, args, dir, 15000, '', 'dsh', { ...env, ...(nodeExe ? { nodeExe } : {}) }))
}

async function ensureVerified(bin: string, overlay: string, dir: string, args: string[], auth: Auth,
  env: DshEnvironment, signal?: AbortSignal) {
  const hash = createHash('sha256').update(overlay).digest('hex')
  const key = JSON.stringify([bin, hash, env.nodeExe ?? '', auth === 'account' ? process.env.DSH_HOME : undefined])
  const inFlight = verifiedConfigs.get(key)
  if (inFlight) return inFlight
  // 仅合并并发中的安全配置核验，不做永久缓存，防止 CLI 就地升级或外部修改配置后绕过核验。
  const check = invoke((stdout, code, stderr) => verifyConfig(stdout, code, stderr, auth),
    bin, [...args, '--dump-config'], dir, 15000, '', 'dsh', { ...env, signal })
  verifiedConfigs.set(key, check)
  try {
    return await check
  } finally {
    if (verifiedConfigs.get(key) === check) verifiedConfigs.delete(key)
  }
}

function tokens(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0
}

export function parseDshJsonOutput(stdout: string, exitCode: number | null, stderr: string): AgentTurnResult {
  let sessionId: string | undefined
  let usage: AgentTurnResult['usage']
  let final: Row | undefined
  const errors: string[] = []
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue
    let event: unknown
    try { event = JSON.parse(line) } catch { errors.push(line); continue }
    if (!isRow(event)) continue
    if (event.type === 'session' && typeof event.sessionId === 'string') sessionId = event.sessionId
    if (event.type === 'status' && (event.phase ?? event.status) === 'step_end' && isRow(event.usage)) {
      const step = event.usage
      usage ??= { input: 0, output: 0, cached: 0 }
      usage.input += tokens(step.inputTokens ?? step.input_tokens ?? step.input)
      usage.output += tokens(step.outputTokens ?? step.output_tokens ?? step.output)
      usage.cached += tokens(step.cacheReadTokens ?? step.cachedInputTokens ?? step.cached_input_tokens ?? step.cached)
    }
    if (event.type === 'final') {
      final = event
      if (typeof event.sessionId === 'string' && event.sessionId) sessionId = event.sessionId
    }
    if (event.type === 'error' && typeof event.message === 'string') errors.push(event.message)
  }
  const reason = final?.reason
  if (exitCode === 0 && final && isRow(reason) && reason.kind === 'completed'
    && typeof final.text === 'string' && final.text.trim())
    return { ok: true, text: final.text.trim(), sessionId, usage }

  // 分类可读取诊断信息，但不将 stderr、配置树或部分回复传回界面。
  const message = [...errors, JSON.stringify(reason), stderr,
    isRow(reason) && reason.kind === 'error' && typeof final?.text === 'string' ? final.text : ''].join('\n')
  const fail = (failureKind: AgentTurnResult['failureKind'], error: string): AgentTurnResult =>
    ({ ok: false, text: '', failureKind, error })
  if (/quota|rate[ _-]?limit|too many requests|insufficient (?:balance|funds)|\b(?:402|429)\b|限流|余额不足|额度/i.test(message))
    return fail('quota', 'DeepSeek 额度不足或请求过于频繁')
  if (/network|fetch failed|failed to fetch|connection (?:failed|reset|refused)|socket|timeout|timed out|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|网络|超时/i.test(message))
    return fail('network', 'DeepSeek 网络连接失败，请检查网络后重试')
  if (/DEEPSEEK_API_KEY|invalid api key|unauthorized|(?:^|\D)401(?:\D|$)|authentication|account|not signed in|not logged in|missing.credential|未登录|鉴权/i.test(message))
    return fail('auth', '请打开 Harness 登录账号或检查 DeepSeek API Key')
  return fail('other', 'DSH 未返回完整回复，请检查 Harness 版本和模型配置')
}

function modelList(auth: Auth, config?: unknown) {
  const list = new Map<string, string>()
  const expectedProvider = providerFor(auth)
  function add(value: unknown, provider: unknown) {
    if (typeof value !== 'string') return
    const pair = splitModel(value, typeof provider === 'string' ? provider : expectedProvider)
    if (!pair || pair.provider !== expectedProvider) return
    const id = pair.provider + ':' + pair.model
    const name = pair.model === 'deepseek-flash' ? 'DeepSeek Flash' : pair.model === 'deepseek-chat' ? 'DeepSeek Chat'
      : pair.model === 'deepseek-reasoner' ? 'DeepSeek Reasoner' : pair.model
    const label = pair.provider === 'deepseek-account' ? '登录账号' : pair.provider === 'deepseek-official' ? 'API Key' : pair.provider
    if (!list.has(id)) list.set(id, `${name}（${label}）`)
  }
  for (const model of ['deepseek-flash', 'deepseek-chat', 'deepseek-reasoner']) add(model, expectedProvider)
  visitConfig(config, (row, key) => {
    if (row.provider && row.model) add(row.model, row.provider)
    const provider = row.provider ?? (key.startsWith('deepseek-') ? key : undefined)
    if (Array.isArray(row.models)) {
      for (const model of row.models) {
        if (isRow(model)) add(model.id ?? model.model ?? model.name, model.provider ?? provider)
        else add(model, provider)
      }
    } else if (isRow(row.models)) {
      for (const id of Object.keys(row.models)) add(id, provider)
    }
  })
  return Array.from(list, ([id, label]) => ({ id, label }))
}

const DSH_BOOTSTRAP_PS1 = [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  '[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12',
  '',
  'function Pause-OnError([string]$msg) {',
  "  Write-Host ''",
  '  Write-Host "[错误] $msg" -ForegroundColor Red',
  "  Write-Host '排查后可重新在 Kairo 中点击「一键安装并打开 Harness」重试。' -ForegroundColor Yellow",
  "  Read-Host '按回车键关闭窗口' | Out-Null",
  '  exit 1',
  '}',
  '',
  'try {',
  '  $nodeRoot = $env:KAIRO_DSH_NODE_ROOT',
  '  $nodeDir = $env:KAIRO_DSH_NODE_DIR',
  '  $prefix = $env:KAIRO_DSH_PREFIX',
  '  $nodeVer = $env:KAIRO_DSH_NODE_VER',
  '  $nodeArch = $env:KAIRO_DSH_NODE_ARCH',
  '  $expectedSha = $env:KAIRO_DSH_NODE_SHA256',
  '  $existingNodeDir = $env:KAIRO_DSH_EXISTING_NODE_DIR',
  '  $existingBin = $env:KAIRO_DSH_EXISTING_BIN',
  '',
  "  Write-Host '==================================================' -ForegroundColor Cyan",
  "  Write-Host '  Kairo · DeepSeek Harness (dsh) 一键配置与登录' -ForegroundColor Cyan",
  "  Write-Host '==================================================' -ForegroundColor Cyan",
  "  Write-Host ''",
  '',
  '  $activeNodeDir = $null',
  "  if ($existingNodeDir -and (Test-Path (Join-Path $existingNodeDir 'node.exe')) -and (Test-Path (Join-Path $existingNodeDir 'npm.cmd'))) {",
  '    $activeNodeDir = $existingNodeDir',
  "    Write-Host '[1/3] 已检测到兼容 Node.js，跳过下载。' -ForegroundColor Green",
  "  } elseif ($nodeDir -and (Test-Path (Join-Path $nodeDir 'node.exe')) -and (Test-Path (Join-Path $nodeDir 'npm.cmd'))) {",
  '    $activeNodeDir = $nodeDir',
  '    Write-Host "[1/3] 已存在 Kairo 独立便携版 Node.js v$nodeVer，跳过下载。" -ForegroundColor Green',
  '  } else {',
  '    Write-Host "[1/3] 正在下载独立便携版 Node.js v$nodeVer ($nodeArch)（无需管理员权限，不影响系统环境）..." -ForegroundColor Cyan',
  '    New-Item -ItemType Directory -Force -Path $nodeRoot | Out-Null',
  '    $zipName = "node-v$nodeVer-win-$nodeArch.zip"',
  '    $tmpZip = Join-Path $nodeRoot "download-$PID.zip"',
  '    $tmpDir = Join-Path $nodeRoot "extract-$PID"',
  '    $urls = @(',
  '      "https://registry.npmmirror.com/-/binary/node/v$nodeVer/$zipName",',
  '      "https://nodejs.org/dist/v$nodeVer/$zipName"',
  '    )',
  "    $curl = Join-Path $env:SystemRoot 'System32\\curl.exe'",
  '    $downloaded = $false',
  '    foreach ($url in $urls) {',
  '      Write-Host "  下载源: $url"',
  '      Remove-Item -Force -ErrorAction SilentlyContinue $tmpZip',
  '      try {',
  '        if (Test-Path $curl) {',
  '          & $curl -fL --retry 2 --connect-timeout 15 -o $tmpZip $url',
  '          if ($LASTEXITCODE -eq 0 -and (Test-Path $tmpZip)) { $downloaded = $true; break }',
  '        } else {',
  '          Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $tmpZip',
  '          if (Test-Path $tmpZip) { $downloaded = $true; break }',
  '        }',
  '      } catch {',
  "        Write-Host '  当前源下载失败，尝试备用源...' -ForegroundColor Yellow",
  '      }',
  '    }',
  "    if (-not $downloaded) { Pause-OnError '无法下载便携版 Node.js，请检查网络连接后重试。' }",
  '',
  "    Write-Host '  正在校验 SHA-256 文件完整性...'",
  '    $actualSha = (Get-FileHash -Path $tmpZip -Algorithm SHA256).Hash.ToLowerInvariant()',
  '    if ($actualSha -ne $expectedSha.ToLowerInvariant()) {',
  '      Remove-Item -Force -ErrorAction SilentlyContinue $tmpZip',
  '      Pause-OnError "Node.js 安装包 SHA-256 校验未通过（期望 $expectedSha，实际 $actualSha），已中止。"',
  '    }',
  '',
  "    Write-Host '  校验通过，正在解压便携版 Node.js...'",
  '    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $tmpDir',
  '    New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null',
  "    $tar = Join-Path $env:SystemRoot 'System32\\tar.exe'",
  '    $extracted = $false',
  '    if (Test-Path $tar) {',
  '      & $tar -xf $tmpZip -C $tmpDir',
  '      if ($LASTEXITCODE -eq 0) { $extracted = $true }',
  '    }',
  '    if (-not $extracted) {',
  '      Expand-Archive -Path $tmpZip -DestinationPath $tmpDir -Force',
  '    }',
  '    $inner = Join-Path $tmpDir "node-v$nodeVer-win-$nodeArch"',
  "    if (-not (Test-Path (Join-Path $inner 'node.exe')) -or -not (Test-Path (Join-Path $inner 'npm.cmd'))) {",
  "      Pause-OnError '解压后的便携版 Node.js 缺少 node.exe 或 npm.cmd。'",
  '    }',
  '    if (Test-Path $nodeDir) { Remove-Item -Recurse -Force $nodeDir }',
  '    Move-Item -Path $inner -Destination $nodeDir',
  '    Remove-Item -Force -ErrorAction SilentlyContinue $tmpZip',
  '    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $tmpDir',
  '    $activeNodeDir = $nodeDir',
  '    Write-Host "[1/3] 独立便携版 Node.js v$nodeVer 就绪！" -ForegroundColor Green',
  '  }',
  '',
  '  $env:PATH = "$activeNodeDir;$prefix;$env:PATH"',
  "  $npmCmd = Join-Path $activeNodeDir 'npm.cmd'",
  '  $dshCmd = $null',
  '',
  '  if ($existingBin -and (Test-Path $existingBin)) {',
  "    Write-Host '[2/3] 已检测到本机 DeepSeek Harness CLI，跳过重复安装。' -ForegroundColor Green",
  '    $dshCmd = $existingBin',
  '  } else {',
  "    Write-Host ''",
  "    Write-Host '[2/3] 正在安装 DeepSeek Harness (@deepseek-ai/dsh)...' -ForegroundColor Cyan",
  '    New-Item -ItemType Directory -Force -Path $prefix | Out-Null',
  "    & $npmCmd install -g --prefix $prefix --registry https://registry.npmmirror.com '@deepseek-ai/dsh'",
  '    if ($LASTEXITCODE -ne 0) {',
  "      Write-Host '  国内镜像安装失败，切换 npm 官方源重试...' -ForegroundColor Yellow",
  "      & $npmCmd install -g --prefix $prefix --registry https://registry.npmjs.org '@deepseek-ai/dsh'",
  '    }',
  '    if ($LASTEXITCODE -ne 0) {',
  "      Pause-OnError '安装 @deepseek-ai/dsh 失败，请检查网络或代理设置后重试。'",
  '    }',
  "    $dshCmd = Join-Path $prefix 'dsh.cmd'",
  '    if (-not (Test-Path $dshCmd)) {',
  '      Pause-OnError "安装完成但未找到 $dshCmd。"',
  '    }',
  "    Write-Host '[2/3] DeepSeek Harness 安装完成！' -ForegroundColor Green",
  '  }',
  '',
  "  Write-Host ''",
  "  Write-Host '[3/3] 正在启动 DeepSeek Harness 登录台 (dsh web)...' -ForegroundColor Cyan",
  "  Write-Host '      浏览器打开后请完成 DeepSeek 账号登录；登录成功后关闭此窗口，回到 Kairo 点击「重新检测」或「验证回复」。' -ForegroundColor Green",
  "  Write-Host ''",
  "  if ($dshCmd -match '\\.(?:m|c)?js$') {",
  "    & (Join-Path $activeNodeDir 'node.exe') $dshCmd web",
  '  } else {',
  '    & $dshCmd web',
  '  }',
  '  if ($LASTEXITCODE -ne 0) {',
  '    Pause-OnError "dsh web 退出码异常 ($LASTEXITCODE)。"',
  '  }',
  '} catch {',
  '  Pause-OnError $_.Exception.Message',
  '}',
].join('\r\n') + '\r\n'

function writeDshBootstrapScript(): string {
  const base = managedDshRuntimeBase()
  mkdirSync(base, { recursive: true })
  const scriptPath = join(base, 'install-dsh.ps1')
  // 带 UTF-8 BOM，确保 Windows PowerShell 5.1 正确显示中文进度提示。
  writeFileSync(scriptPath, '\uFEFF' + DSH_BOOTSTRAP_PS1, 'utf8')
  return scriptPath
}

const terminal = createLoginTerminal('dsh')
export function isDshSigningIn(): boolean { return terminal.isActive() }

export async function launchDshLogin(options: RunnerOptions, mode: 'web_login' | 'install_and_login'): Promise<AgentLoginResult> {
  if (isDshSigningIn()) return { ok: false, detail: '登录或安装窗口已打开，请先完成操作或关闭该终端窗口' }
  const nodeInfo = resolveDshNode()
  const { current: nodeVersion, compatible, required: requiredNode } = nodeInfo
  const manual = (detail: string): AgentLoginResult => ({
    ok: false, needManualInstall: true, detail,
    installUrl: 'https://github.com/deepseek-ai/deepseek-harness', npmCmd: 'npm install -g @deepseek-ai/dsh',
    nodeVersion, requiredNode,
  })
  if (mode === 'install_and_login') {
    if (!windows) {
      return manual(compatible
        ? '请在终端安装 @deepseek-ai/dsh 后运行 dsh web 登录'
        : `当前 Node.js ${nodeVersion} 不兼容，请先升级至 ${requiredNode}，再安装 DSH`)
    }
    const existingCli = resolveDshCli(options.dshBin)
    // 如果本机已有兼容 Node 且有 npm 且无需下载便携版，可直接走便携安装脚本（统一装入独立目录，不污染全局环境）。
    const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'x64' : ''
    const expectedSha = arch ? DSH_PORTABLE_NODE_SHA256[arch] : ''
    const existingNodeDir = compatible && nodeInfo.nodeExe && isFileSafe(join(dirname(nodeInfo.nodeExe), 'npm.cmd'))
      ? dirname(nodeInfo.nodeExe)
      : ''
    if (!existingNodeDir && !expectedSha) {
      const npm = compatible ? findNpmCmd() : undefined
      if (npm) {
        return terminal.launch({ npm }, '已打开终端窗口安装 DSH，安装完成后请在 Harness 网页登录，再回这里点击「重新检测」或「验证回复」。')
      }
      return manual(`当前架构 (${process.arch}) 暂不支持自动下载便携版 Node.js，请手动升级至 ${requiredNode} 后安装 DSH`)
    }
    const script = writeDshBootstrapScript()
    const nodeRoot = managedDshNodeRoot()
    const nodeDir = join(nodeRoot, 'v' + DSH_PORTABLE_NODE_VERSION)
    const prefix = managedDshPrefixDir()
    const detail = existingNodeDir
      ? '已打开终端窗口安装并启动 DeepSeek Harness，请在浏览器完成登录后关闭终端，再回这里点击「重新检测」或「验证回复」。'
      : `已打开终端窗口，正在自动下载独立便携版 Node.js v${DSH_PORTABLE_NODE_VERSION} 并安装 DeepSeek Harness（无需管理员权限），完成后请按提示登录账号。`
    return terminal.launch({
      script,
      env: {
        KAIRO_DSH_NODE_ROOT: nodeRoot,
        KAIRO_DSH_NODE_DIR: nodeDir,
        KAIRO_DSH_PREFIX: prefix,
        KAIRO_DSH_NODE_VER: DSH_PORTABLE_NODE_VERSION,
        KAIRO_DSH_NODE_ARCH: arch || 'x64',
        KAIRO_DSH_NODE_SHA256: expectedSha || DSH_PORTABLE_NODE_SHA256.x64,
        KAIRO_DSH_EXISTING_NODE_DIR: existingNodeDir,
        KAIRO_DSH_EXISTING_BIN: existingCli.found && existingCli.bin ? existingCli.bin : '',
      },
    }, detail)
  }
  const { bin } = resolveDshCli(options.dshBin)
  if (!bin) return manual('请先安装 DSH，再打开 Harness 登录')
  if (!windows) return manual('请在终端运行 dsh web，打开本地 Harness 登录')
  if (!compatible) {
    // 已有 dsh 但本机缺少兼容 Node 时，自动引导进一键配置便携版 Node 并启动登录，绝不让用户手动装 Node。
    return launchDshLogin(options, 'install_and_login')
  }
  return terminal.launch(
    { bin, nodeExe: nodeInfo.managed ? nodeInfo.nodeExe : undefined },
    '已打开 dsh web，请在本地 Harness 网页完成登录，再回这里点击「验证回复」。',
  )
}

export const dshAdapter: EngineAdapter = {
  async models(options) {
    const { effective } = resolveDshAuthMode(options)
    try {
      const { bin } = resolveDshCli(options.dshBin)
      const nodeInfo = resolveDshNode()
      if (bin) {
        const dump = await probe(bin, effective, '--dump-config', nodeInfo.managed ? nodeInfo.nodeExe : undefined)
        if (dump.ok) return modelList(effective, parseConfig(dump.text))
      }
    } catch { /* 未安装、版本不兼容或配置不完整均保留官方候选。 */ }
    return modelList(effective)
  },
  async check(options) {
    const { source, bin } = resolveDshCli(options.dshBin)
    const { mode, effective } = resolveDshAuthMode(options)
    const nodeInfo = resolveDshNode()
    const { compatible: nodeCompatible, current: nodeVersion, required: requiredNode } = nodeInfo
    const info = { source, cliPath: bin, cliVersion: undefined, authMode: mode, effectiveAuthMode: effective,
      canInteractiveLogin: Boolean(bin), hasApiKey: Boolean(options.dshKey), nodeCompatible, nodeVersion, requiredNode }
    const upgrade = nodeCompatible
      ? ''
      : windows
        ? ` · 点「一键安装并打开 Harness」可自动准备独立便携版 Node.js v${DSH_PORTABLE_NODE_VERSION}`
        : ` · 当前 Node.js ${nodeVersion}，请升级至 ${requiredNode}`
    if (!bin) return { ...info, ok: false, account: 'missing', detail: '未找到 DSH，请一键安装 DeepSeek Harness' + upgrade }
    let cliVersion = ''
    try {
      const check = await probe(bin, effective, '--version', nodeInfo.managed ? nodeInfo.nodeExe : undefined)
      if (check.ok) cliVersion = check.text.split(/\r?\n/, 1)[0].slice(0, 64)
    } catch { /* 无法运行时保留路径和 Node 版本诊断。 */ }
    if (!cliVersion) return { ...info, ok: false, account: 'installed', detail: '无法读取 DSH 版本，请检查 CLI 路径' + upgrade }
    const configured = effective === 'apikey' && info.hasApiKey
    const detail = effective === 'account' ? '请点击「打开 Harness 登录」或直接「验证回复」'
      : configured ? 'API Key 已配置，请点击「验证回复」' : '请配置 DeepSeek API Key'
    return { ...info, cliVersion, ok: configured, account: configured ? 'configured' : 'installed',
      detail: `DSH ${cliVersion} · ${detail}${upgrade}` }
  },
  async execute({ request, options, timeout, stdinText, idleTimeoutMs, toolIdleTimeoutMs, maxOutputBytes }) {
    const { effective } = resolveDshAuthMode(options)
    if (effective === 'apikey' && !options.dshKey)
      return { ok: false, text: '', failureKind: 'auth', error: '请先在设置 → AI 助手 配置 DeepSeek API Key' }
    const { bin, source } = resolveDshCli(options.dshBin)
    if (!bin) return { ok: false, text: '', failureKind: 'other', error: '未找到 DSH，请先安装 DeepSeek Harness' }
    const nodeInfo = resolveDshNode()
    if (source === 'standalone' && !nodeInfo.compatible) {
      return {
        ok: false, text: '', failureKind: 'other',
        error: `当前 Node.js ${nodeInfo.current} 不兼容，请在设置 → AI 助手 → DeepSeek Harness 点击「一键安装并打开 Harness」自动配置独立兼容环境`,
      }
    }
    let overlay: string
    try { overlay = buildDshOverlayYaml({ effectiveAuthMode: effective, model: options.dshModel }) }
    catch { return { ok: false, text: '', failureKind: 'other', error: 'DSH 模型或提供方格式无效' } }
    return withWorkspace(effective, async (dir, env) => {
      const overlayPath = join(dir, 'kairo-readonly.yml')
      writeFileSync(overlayPath, overlay, { mode: 0o600 })
      if (effective === 'apikey') env.dshKey = options.dshKey
      if (nodeInfo.managed && nodeInfo.nodeExe) env.nodeExe = nodeInfo.nodeExe
      const args = ['--profile', 'headless', '--patch', overlayPath]
      const verified = await ensureVerified(bin, overlay, dir, args, effective, env, request.signal)
      if (!verified.ok) return verified
      return invoke(parseDshJsonOutput, bin, [
        ...args, '--permission-mode', 'read-only', '--approval-policy', 'never', '--json', '-',
      ], dir, timeout, stdinText, 'dsh', { ...env, signal: request.signal, idleTimeoutMs, toolIdleTimeoutMs, maxOutputBytes })
    }).catch((): AgentTurnResult => ({ ok: false, text: '', failureKind: 'other', error: '无法安全启动 DSH，请检查 CLI 路径和配置' }))
  },
}
