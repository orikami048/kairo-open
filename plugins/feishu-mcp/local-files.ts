import { readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, extname, isAbsolute, join, resolve } from 'node:path'
import { FeishuMcpError } from './api.ts'

export const MAX_UPLOAD_FILE_BYTES = 20 * 1024 * 1024 // 飞书 upload_all 单文件上限 20 MB
export const MAX_LOCAL_MD_BYTES = 512 * 1024 // 单篇本地 Markdown 文本上限 512 KB
export const MAX_MD_IMAGES = 30 // 单篇 Markdown 最多自动内嵌上传 30 张本地图片
export const MAX_BATCH_UPLOAD_FILES = 20 // 单次目录批量上传上限 20 个文件

export const ALLOWED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'])

export interface SafeLocalFile {
  realPath: string
  fileName: string
  size: number
  ext: string
}

const BLOCKED_DIR_SEGMENTS = [
  '/.ssh/',
  '/.gnupg/',
  '/.aws/',
  '/.kube/',
  '/.kairo-keys/',
  '/appdata/local/google/chrome/user data/',
  '/appdata/local/microsoft/edge/user data/',
  '/appdata/roaming/mozilla/firefox/profiles/',
]

const BLOCKED_EXACT_NAMES = new Set([
  '.env',
  '.npmrc',
  '.netrc',
  '.pypirc',
  'id_rsa',
  'id_rsa.pub',
  'id_ed25519',
  'id_ed25519.pub',
  'known_hosts',
  'credentials',
  'credentials.json',
  'boss-agent.db',
  'boss-agent.db-wal',
  'boss-agent.db-shm',
])

const BLOCKED_EXTS = new Set(['.pem', '.key', '.p12', '.pfx', '.kdbx', '.jks'])

function normalizeForCheck(p: string): string {
  return p.replaceAll('\\', '/').toLowerCase()
}

export function isBlockedSensitivePath(realPath: string): boolean {
  const norm = normalizeForCheck(realPath)
  const padded = norm.endsWith('/') ? norm : `${norm}/`
  if (/^[a-z]:\/windows\//.test(padded) || padded.startsWith('/etc/') || padded.startsWith('/proc/') || padded.startsWith('/sys/')) {
    return true
  }
  for (const seg of BLOCKED_DIR_SEGMENTS) {
    if (padded.includes(seg)) return true
  }
  const name = basename(norm)
  if (BLOCKED_EXACT_NAMES.has(name)) return true
  if (name.startsWith('.env.')) return true
  if (BLOCKED_EXTS.has(extname(name))) return true
  return false
}

function validateRawPath(rawPath: string, requireAbsolute: boolean): string {
  const cleaned = rawPath.trim().replace(/^["']|["']$/g, '')
  if (!cleaned || cleaned.includes('\0')) {
    throw new FeishuMcpError('本地文件路径不能为空或包含非法字符。')
  }
  if (/^\\\\/.test(cleaned) || /^\/\/[^/]/.test(cleaned)) {
    throw new FeishuMcpError('出于安全保护，不支持网络共享路径（UNC）或设备路径。')
  }
  if (requireAbsolute && !isAbsolute(cleaned)) {
    throw new FeishuMcpError('请提供完整的本机绝对路径（例如 C:\\Users\\...\\文件.md）。')
  }
  return cleaned
}

export function resolveSafeLocalFile(
  rawPath: string,
  opts: { baseDir?: string, maxBytes?: number } = {},
): SafeLocalFile {
  const cleaned = validateRawPath(rawPath, !opts.baseDir)
  const candidate = opts.baseDir && !isAbsolute(cleaned) ? resolve(opts.baseDir, cleaned) : resolve(cleaned)

  let realPath: string
  try {
    realPath = realpathSync(candidate)
  } catch {
    throw new FeishuMcpError(`找不到本地文件：${basename(candidate) || cleaned}`)
  }

  if (isBlockedSensitivePath(realPath)) {
    throw new FeishuMcpError('出于安全保护，拒绝读取系统目录或敏感凭据文件。')
  }

  const stat = statSync(realPath, { throwIfNoEntry: false })
  if (!stat || !stat.isFile()) {
    throw new FeishuMcpError(`指定路径不是普通文件：${basename(realPath)}`)
  }
  if (stat.size <= 0) {
    throw new FeishuMcpError(`本地文件为空，无法上传：${basename(realPath)}`)
  }
  const maxBytes = opts.maxBytes ?? MAX_UPLOAD_FILE_BYTES
  if (stat.size > maxBytes) {
    const mb = (maxBytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')
    throw new FeishuMcpError(`文件「${basename(realPath)}」体积超过 ${mb} MB 上限，无法直接上传。`)
  }

  return {
    realPath,
    fileName: basename(realPath),
    size: stat.size,
    ext: extname(realPath).toLowerCase(),
  }
}

export function resolveSafeLocalTarget(
  rawPath: string,
  maxFiles = MAX_BATCH_UPLOAD_FILES,
): { kind: 'file' | 'directory', rootPath: string, files: SafeLocalFile[], skipped: string[] } {
  const cleaned = validateRawPath(rawPath, true)
  const candidate = resolve(cleaned)

  let realPath: string
  try {
    realPath = realpathSync(candidate)
  } catch {
    throw new FeishuMcpError(`找不到本地路径：${basename(candidate) || cleaned}`)
  }

  if (isBlockedSensitivePath(realPath)) {
    throw new FeishuMcpError('出于安全保护，拒绝读取系统目录或敏感凭据目录。')
  }

  const stat = statSync(realPath, { throwIfNoEntry: false })
  if (!stat) {
    throw new FeishuMcpError(`无法访问本地路径：${basename(realPath)}`)
  }

  if (stat.isFile()) {
    return {
      kind: 'file',
      rootPath: realPath,
      files: [resolveSafeLocalFile(realPath)],
      skipped: [],
    }
  }

  if (!stat.isDirectory()) {
    throw new FeishuMcpError(`不支持该本地路径类型：${basename(realPath)}`)
  }

  const entries = readdirSync(realPath, { withFileTypes: true })
    .filter(e => !e.name.startsWith('.'))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }))

  const files: SafeLocalFile[] = []
  const skipped: string[] = []
  for (const entry of entries) {
    if (entry.isDirectory()) continue
    const full = join(realPath, entry.name)
    try {
      const safe = resolveSafeLocalFile(full)
      if (files.length >= maxFiles) {
        skipped.push(`${entry.name}（超出单次 ${maxFiles} 个文件上限）`)
        continue
      }
      files.push(safe)
    } catch (err) {
      skipped.push(`${entry.name}（${err instanceof Error ? err.message : '已跳过'}）`)
    }
  }

  if (!files.length) {
    throw new FeishuMcpError('该本地文件夹下没有可上传的普通文件。')
  }

  return { kind: 'directory', rootPath: realPath, files, skipped }
}

export function resolveLocalImageRef(rawSrc: string, mdBaseDir: string): SafeLocalFile | null {
  const trimmed = rawSrc.trim().replace(/^<|>$/g, '').trim()
  if (!trimmed || /^(?:https?:|data:|mailto:|#)/i.test(trimmed)) return null

  // 去掉可选 query/hash 并安全解码 URL 编码（兼容含空格或中文的图片路径）
  const withoutHash = trimmed.split(/[?#]/, 1)[0]
  let decoded = withoutHash
  try {
    decoded = decodeURIComponent(withoutHash)
  } catch { /* 保留原路径 */ }

  const file = resolveSafeLocalFile(decoded, { baseDir: mdBaseDir, maxBytes: MAX_UPLOAD_FILE_BYTES })
  if (!ALLOWED_IMAGE_EXTS.has(file.ext)) {
    throw new FeishuMcpError(`暂不支持将该格式作为飞书文档图片插入：${file.fileName}`)
  }
  return file
}
