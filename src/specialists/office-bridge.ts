import { execFile } from 'node:child_process'
import { constants, copyFileSync, lstatSync, realpathSync, statSync } from 'node:fs'
import { basename, delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'

export const OFFICE_MCP_PLUGIN_ID = 'plugin:office-cli' as const

export const OFFICE_MCP_META = {
  id: OFFICE_MCP_PLUGIN_ID,
  name: '本机 Office 文档工具 (OfficeCLI)',
  source: '内置插件',
  detail: '免装 Office 读取与编辑 Word/Excel/PPT；写入一律输出新副本，严禁覆盖原文件。',
  version: '1.0.0',
  readOnlyTools: ['office_status', 'office_view', 'office_get'] as readonly string[],
  writeTools: ['office_create_copy', 'office_edit_copy'] as readonly string[],
} as const

export interface OfficeCliStatus {
  available: boolean
  binaryPath?: string
  version?: string
  source: 'env' | 'bundled' | 'path' | 'missing'
  installHint: string
}

export type OfficeExecFile = (
  file: string,
  args: readonly string[],
  opts: { env: NodeJS.ProcessEnv, timeout: number, maxBuffer: number, windowsHide: boolean, signal?: AbortSignal },
) => Promise<{ stdout: string, stderr: string }>

export interface OfficeBridgeOptions {
  appDir?: string
  baseDir?: string
  explicitBin?: string
  execFileImpl?: OfficeExecFile
  signal?: AbortSignal
}

const INSTALL_HINT = '从 https://github.com/iOfficeAI/OfficeCLI/releases 下载 officecli-win-x64.exe，放到 Kairo 的 bin/ 目录或加入系统 PATH 即可生效（免装 Office）。'
const OFFICE_EXTS = new Set(['.docx', '.xlsx', '.pptx'])
const CONTROL = /[\x00-\x1f\x7f-\x9f]/
const NETWORK = /^[\\/]{2}/
const SYSTEM_OR_PRIVATE = /^(?:windows|program files(?: \(x86\))?|programdata|progra~\d+|\.env(?:\..*)?|\.ssh|\.gnupg|\.aws|\.kairo-keys|\.kube)$/i
const DEVICE = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i
class OfficeError extends Error {}

// 与进程适配器一样按基础变量白名单传递，未知的凭据和运行时注入变量也不继承。
const ENV_KEYS = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'OS',
  'USERPROFILE', 'HOME', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'TEMP', 'TMP', 'TMPDIR',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'NO_COLOR', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
])

export function buildCleanOfficeEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { OFFICECLI_NO_UPDATE: '1' }
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined && ENV_KEYS.has(key.toUpperCase())) env[key] = value
  }
  return env
}

function checkLocalPath(path: string) {
  if (!path?.trim() || CONTROL.test(path)) throw new OfficeError('路径不能为空或包含控制字符。')
  if (NETWORK.test(path)) throw new OfficeError('不支持网络共享（UNC）或设备路径。')
  if (!isAbsolute(path) || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(path))) {
    throw new OfficeError('请提供本机文件的完整绝对路径。')
  }
  const parts = path.replace(/^[a-z]:/i, '').split(/[\\/]+/)
  // 在 resolve 之前检查，拒绝穿越、尾部空格或点、设备名和 NTFS 备用数据流。
  if (parts.some(p => /[. ]$|[:*?"<>|]/.test(p) || DEVICE.test(p))) {
    throw new OfficeError('文件路径含有穿越或非法路径段。')
  }
  const normalized = parts.join('/').toLowerCase() + '/'
  if (parts.some(p => SYSTEM_OR_PRIVATE.test(p)) || normalized.includes('/appdata/roaming/microsoft/protect/') ||
      /^\/(?:etc|proc|sys)\//.test(normalized)) {
    throw new OfficeError('拒绝访问系统目录或敏感凭据路径。')
  }
}

function checkOfficePath(path: string) {
  checkLocalPath(path)
  if (!OFFICE_EXTS.has(extname(path).toLowerCase())) throw new OfficeError('仅支持 .docx、.xlsx 和 .pptx 文件。')
}

export function validateOfficeFilePath(rawPath: string, opts: { mustExist?: boolean } = {}): string {
  checkOfficePath(rawPath)
  try {
    const path = resolve(rawPath)
    if (lstatSync(path, { throwIfNoEntry: false })) {
      const real = realpathSync.native(path)
      checkOfficePath(real)
      if (!statSync(real).isFile()) throw new OfficeError('指定路径不是普通文件。')
      return real
    }
    if (opts.mustExist !== false) throw new OfficeError('找不到指定的 Office 文件。')
    // 新建文件没有 realpath，须先解析父目录，防止目录联接指向敏感位置。
    const parent = realpathSync.native(dirname(path))
    checkLocalPath(parent)
    if (!statSync(parent).isDirectory()) throw new OfficeError('输出目录无效。')
    return join(parent, basename(path))
  } catch (err) {
    if (err instanceof OfficeError) throw err
    throw new OfficeError('无法访问文件或输出目录，请检查路径、链接及权限。')
  }
}

export function makeSafeCopyPath(sourcePath: string, outputDir?: string): string {
  const source = validateOfficeFilePath(sourcePath)
  const dir = outputDir ?? dirname(source)
  checkLocalPath(dir)
  const ext = extname(source)
  const stem = basename(source, ext)
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  for (let i = 0; i < 10_000; i++) {
    const target = join(dir, `${stem}.kairo-draft-${stamp}${i ? '-' + i : ''}${ext}`)
    if (!lstatSync(target, { throwIfNoEntry: false })) return validateOfficeFilePath(target, { mustExist: false })
  }
  throw new OfficeError('副本文件名冲突，请指定新的输出路径。')
}

const execAsync = promisify(execFile)
const execute: OfficeExecFile = (file, args, opts) => execAsync(file, args, { ...opts, shell: false, encoding: 'utf8' })

function run(opts: OfficeBridgeOptions, file: string, args: readonly string[]) {
  opts.signal?.throwIfAborted()
  return (opts.execFileImpl ?? execute)(file, args, {
    env: buildCleanOfficeEnv(), timeout: 30_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true,
    signal: opts.signal,
  })
}

function* candidates(opts: OfficeBridgeOptions): Generator<[string, OfficeCliStatus['source']]> {
  const explicit = opts.explicitBin?.trim() || process.env.KAIRO_OFFICECLI_BIN?.trim()
  if (explicit && !NETWORK.test(explicit)) yield [resolve(explicit), 'env']
  const app = opts.appDir ?? resolve(import.meta.dirname, '../..')
  for (const dir of [app, opts.baseDir]) {
    if (!dir || NETWORK.test(dir)) continue
    yield [resolve(dir, 'bin', 'officecli.exe'), 'bundled']
    if (dir === app) yield [resolve(dir, 'bin', 'officecli-win-x64.exe'), 'bundled']
  }
  // 仅从 PATH 的绝对目录定位，避免 Windows 优先执行工作目录中的同名程序。
  for (const item of (process.env.PATH ?? '').split(delimiter)) {
    const dir = item.trim().replace(/^"|"$/g, '')
    if (!isAbsolute(dir) || NETWORK.test(dir)) continue
    for (const name of ['officecli.exe', 'officecli']) yield [join(dir, name), 'path']
  }
}

export async function resolveOfficeCliStatus(opts: OfficeBridgeOptions = {}): Promise<OfficeCliStatus> {
  const seen = new Set<string>()
  for (const [binaryPath, source] of candidates(opts)) {
    if (opts.signal?.aborted) break
    if (seen.has(binaryPath)) continue
    seen.add(binaryPath)
    try {
      if (source !== 'env' && !statSync(binaryPath, { throwIfNoEntry: false })?.isFile()) continue
      const { stdout, stderr } = await run(opts, binaryPath, ['--version'])
      const version = (stdout.trim() || stderr.trim()).split(/\r?\n/)[0]?.slice(0, 120)
      if (version && /\d/.test(version)) return { available: true, source, binaryPath, version, installHint: INSTALL_HINT }
    } catch { /* 未安装或无法启动，继续检查下一候选项，不转发进程错误内容。 */ }
  }
  return { available: false, source: 'missing', installHint: INSTALL_HINT }
}

const filePath = z.string().min(1).max(4096).describe('本机 .docx、.xlsx 或 .pptx 绝对路径')
const elementPath = z.string().min(1).max(1024).regex(/^\/(?!\/)[^\x00-\x1f\\]*$/).describe('文档元素路径，例如 /body/p[1]')
const identifier = z.string().max(80).regex(/^[a-zA-Z][a-zA-Z0-9_.-]*$/)
const propValue = z.union([z.string().max(8192).regex(/^[^\x00]*$/), z.number().finite(), z.boolean()])
const operations = z.array(z.object({
  action: z.enum(['add', 'set', 'remove']),
  path: elementPath,
  type: identifier.optional(),
  props: z.record(identifier, propValue).optional(),
}).strict()).max(20)

type Operations = z.infer<typeof operations>
type Invoke = (args: string[]) => Promise<{ stdout: string, stderr: string }>

function operationArgs(op: Operations[number], output: string) {
  const args = [op.action, output, op.path]
  if (op.type) args.push('--type', op.type)
  const props = Object.entries(op.props ?? {})
  if (props.length > 64) throw new OfficeError('单次操作最多支持 64 个属性。')
  for (const [key, value] of props) {
    // 正文可以包含网址，资源属性不得借文件路径或 URL 引入外部内容。
    if (!/^(?:text|value|title|description)$/i.test(key) && typeof value === 'string' &&
        /^(?:[a-z]:[\\/]|[\\/]|\.{1,2}[\\/]|file:|https?:\/\/)/i.test(value.trim())) {
      throw new OfficeError('仅支持内联属性，不支持外部资源路径。')
    }
    args.push('--prop', `${key}=${value}`)
  }
  if (args.join(' ').length > 20_000) throw new OfficeError('单次操作的参数过长。')
  return args
}

function reply(data: Record<string, unknown>, isError = false): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError }
}

const pendingWrites = new Set<string>()

function checkDraft(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info?.isFile() || info.nlink !== 1 || realpathSync.native(path) !== path) {
    throw new OfficeError('副本缺失、路径发生变化或存在链接，已停止写入。')
  }
}

async function writeDraft(invoke: Invoke, source: string | undefined, output: string, ops: Operations) {
  // 先完整验证所有参数，避免无效的后续操作留下半成品。
  const commands = ops.map(op => operationArgs(op, output))
  const key = output.toLowerCase()
  if (source?.toLowerCase() === key) throw new OfficeError('输出路径不能与原文件相同。')
  if (source && extname(source).toLowerCase() !== extname(output).toLowerCase()) {
    throw new OfficeError('副本必须与原文件格式相同。')
  }
  if (pendingWrites.has(key) || lstatSync(output, { throwIfNoEntry: false })) {
    throw new OfficeError('输出文件已存在或正在创建，拒绝覆盖。请选择新的文件名。')
  }
  pendingWrites.add(key)
  try {
    if (source) copyFileSync(source, output, constants.COPYFILE_EXCL)
    else await invoke(['create', output])
    try {
      for (const args of commands) {
        checkDraft(output)
        await invoke(args)
      }
    } finally {
      checkDraft(output)
      await invoke(['close', output])
    }
    checkDraft(output)
    return reply({ ok: true, output_path: output, operations: ops.length })
  } catch {
    return reply({ ok: false, output_path: output, error: 'OfficeCLI 写入未完成，请检查输出目录及可能保留的副本。' }, true)
  } finally {
    pendingWrites.delete(key)
  }
}

export function createOfficeMcpServer(opts: OfficeBridgeOptions = {}): McpServer {
  const server = new McpServer({ name: 'kairo-office-cli', version: OFFICE_MCP_META.version })
  const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }

  async function call(signal: AbortSignal, handler?: (invoke: Invoke) => Promise<CallToolResult>): Promise<CallToolResult> {
    const options = { ...opts, signal: opts.signal ? AbortSignal.any([signal, opts.signal]) : signal }
    try {
      const status = await resolveOfficeCliStatus(options)
      options.signal.throwIfAborted()
      const file = status.binaryPath
      if (!status.available || !file) return reply({ ...status, error: '未检测到可用的 OfficeCLI。' }, true)
      if (!handler) return reply({ ...status })
      return await handler(args => run(options, file, args))
    } catch (err) {
      const error = options.signal.aborted ? 'OfficeCLI 操作已取消。'
        : err instanceof OfficeError ? err.message : 'OfficeCLI 执行失败，请检查文档、参数或运行权限。'
      return reply({ ok: false, error }, true)
    }
  }

  async function readText(invoke: Invoke, args: string[]): Promise<CallToolResult> {
    const { stdout } = await invoke(args)
    return { content: [{ type: 'text', text: stdout.slice(0, 32_000) }] }
  }

  server.registerTool('office_status', {
    description: '检查本机 OfficeCLI 是否可用、版本和安装方式。', inputSchema: z.object({}).strict(), annotations: read,
  }, (_, extra) => call(extra.signal))

  server.registerTool('office_view', {
    description: '只读查看文档大纲或文本，最多返回 32000 字符。', annotations: read,
    inputSchema: z.object({ path: filePath, mode: z.enum(['outline', 'text']) }).strict(),
  }, ({ path, mode }, extra) => call(extra.signal, invoke =>
    readText(invoke, ['view', validateOfficeFilePath(path), mode])))

  server.registerTool('office_get', {
    description: '只读获取指定文档元素的 JSON，最多返回 32000 字符。', annotations: read,
    inputSchema: z.object({ path: filePath, element_path: elementPath }).strict(),
  }, ({ path, element_path }, extra) => call(extra.signal, invoke =>
    readText(invoke, ['get', validateOfficeFilePath(path), element_path, '--json'])))

  server.registerTool('office_create_copy', {
    description: '在不存在的本机路径新建 Office 文档，可执行最多 20 项操作。禁止覆盖已有文件。', annotations: write,
    inputSchema: z.object({ output_path: filePath, operations: operations.optional() }).strict(),
  }, (args, extra) => call(extra.signal, invoke =>
    writeDraft(invoke, undefined, validateOfficeFilePath(args.output_path, { mustExist: false }), args.operations ?? [])))

  server.registerTool('office_edit_copy', {
    description: '复制原文档，仅在新副本上执行最多 20 项操作。不传输出路径时自动生成同目录草稿。', annotations: write,
    inputSchema: z.object({ source_path: filePath, output_path: filePath.optional(), operations }).strict(),
  }, (args, extra) => call(extra.signal, invoke => {
    const source = validateOfficeFilePath(args.source_path)
    const output = args.output_path === undefined ? makeSafeCopyPath(source)
      : validateOfficeFilePath(args.output_path, { mustExist: false })
    return writeDraft(invoke, source, output, args.operations)
  }))

  return server
}
