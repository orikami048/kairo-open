import { createHash } from 'node:crypto'
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { detectImageExt } from '../staff-media.ts'

export const MAX_BOSS_ARTIFACT_BYTES = 10 * 1024 * 1024
export const MAX_BOSS_ARTIFACTS_PER_TURN = 3
const ARTIFACT_TTL_MS = 7 * 24 * 60 * 60_000

const ALLOWED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp'])
const ALLOWED_AUDIO_EXTS = new Set(['.mp3', '.wav', '.m4a', '.ogg', '.flac'])
const ALLOWED_OOXML_EXTS = new Set(['.docx', '.xlsx', '.pptx'])
const ALLOWED_FILE_EXTS = new Set(['.html', '.htm', '.pdf', '.txt', '.md', '.csv', '.json', ...ALLOWED_AUDIO_EXTS, ...ALLOWED_OOXML_EXTS])
const SECRET_LEAK_RE = /(?:FEISHU_APP_SECRET\s*=|KAIRO_MCP_SECRET\s*=|KAIRO_WORKBUDDY_API_KEY\s*=|CODEBUDDY_API_KEY\s*=|CODEBUDDY_AUTH_TOKEN\s*=|KAIRO_DSH_API_KEY\s*=|DEEPSEEK_API_KEY\s*=|KAIRO_SHUTDOWN_TOKEN\s*=|"(?:appSecret|workbuddyKey|dshKey|mcpSecret|FEISHU_APP_SECRET|KAIRO_WORKBUDDY_API_KEY|CODEBUDDY_API_KEY|CODEBUDDY_AUTH_TOKEN|KAIRO_DSH_API_KEY|DEEPSEEK_API_KEY|KAIRO_MCP_SECRET)"\s*:\s*"[^"\s]{6,}"|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|sk-[A-Za-z0-9_-]{20,})/
const FALLBACK_ARTIFACT_NAMES = ['index.html', 'preview.png'] as const

function inspectOoxmlBuffer(ext: string, buf: Buffer): { ok: true } | { ok: false, reason: string } {
  if (buf.length < 22 || buf[0] !== 0x50 || buf[1] !== 0x4b || buf[2] !== 0x03 || buf[3] !== 0x04) {
    return { ok: false, reason: '办公文档格式无效' }
  }
  // 从 Central Directory 读取权威压缩尺寸与偏移（兼容 data descriptor，且所有上限均 fail-closed）
  let eocd = -1
  const minOff = Math.max(0, buf.length - 65_557)
  for (let i = buf.length - 22; i >= minOff; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) return { ok: false, reason: '办公文档结构无效（缺少目录索引）' }
  const totalEntries = buf.readUInt16LE(eocd + 10)
  const cdSize = buf.readUInt32LE(eocd + 12)
  const cdOffset = buf.readUInt32LE(eocd + 16)
  const maxEntries = 500
  const maxScanBytes = 5 * 1024 * 1024
  if (totalEntries === 0 || totalEntries > maxEntries || cdOffset + cdSize > buf.length) {
    return { ok: false, reason: '办公文档条目数异常或超出安全校验上限' }
  }
  const requiredPrefix = ext === '.docx' ? 'word/' : ext === '.xlsx' ? 'xl/' : 'ppt/'
  let hasContentTypes = false
  let hasFormatDir = false
  let scannedBytes = 0
  let p = cdOffset
  const cdEnd = cdOffset + cdSize
  let seen = 0
  while (p + 46 <= cdEnd && seen < totalEntries) {
    if (buf.readUInt32LE(p) !== 0x02014b50) return { ok: false, reason: '办公文档目录结构损坏' }
    const method = buf.readUInt16LE(p + 10)
    const compSize = buf.readUInt32LE(p + 20)
    const uncompSize = buf.readUInt32LE(p + 24)
    const nLen = buf.readUInt16LE(p + 28)
    const eLen = buf.readUInt16LE(p + 30)
    const cLen = buf.readUInt16LE(p + 32)
    const localOffset = buf.readUInt32LE(p + 42)
    if (p + 46 + nLen + eLen + cLen > cdEnd) return { ok: false, reason: '办公文档目录结构损坏' }
    const entryName = buf.subarray(p + 46, p + 46 + nLen).toString('utf8')
    if (method !== 0 && method !== 8) return { ok: false, reason: '办公文档使用了不支持的压缩方式，无法完成安全扫描' }
    if (entryName === '[Content_Types].xml') hasContentTypes = true
    if (entryName.startsWith(requiredPrefix)) hasFormatDir = true
    if (/\.(?:xml|rels|txt)$/i.test(entryName)) {
      if (uncompSize > maxScanBytes || scannedBytes + uncompSize > maxScanBytes) {
        return { ok: false, reason: '办公文档文本体积超出安全扫描上限' }
      }
      if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
        return { ok: false, reason: '办公文档条目偏移损坏' }
      }
      const lNameLen = buf.readUInt16LE(localOffset + 26)
      const lExtraLen = buf.readUInt16LE(localOffset + 28)
      const dataStart = localOffset + 30 + lNameLen + lExtraLen
      const dataEnd = dataStart + compSize
      if (dataEnd > buf.length) return { ok: false, reason: '办公文档条目数据越界' }
      try {
        const raw = method === 0
          ? buf.subarray(dataStart, dataEnd)
          : inflateRawSync(buf.subarray(dataStart, dataEnd), { maxOutputLength: maxScanBytes - scannedBytes })
        scannedBytes += raw.length
        if (scannedBytes > maxScanBytes) return { ok: false, reason: '办公文档文本体积超出安全扫描上限' }
        if (SECRET_LEAK_RE.test(raw.toString('utf8'))) {
          return { ok: false, reason: '办公文档内容命中本地密钥特征，已拦截外发' }
        }
      } catch {
        return { ok: false, reason: '办公文档压缩内容损坏或超限' }
      }
    }
    p += 46 + nLen + eLen + cLen
    seen++
  }
  if (seen !== totalEntries || p !== cdEnd) {
    return { ok: false, reason: '办公文档目录索引不完整' }
  }
  if (!hasContentTypes || !hasFormatDir) {
    return { ok: false, reason: '办公文档结构无效（缺少标准文档元数据）' }
  }
  return { ok: true }
}

function isValidAudioBuffer(ext: string, buf: Buffer): boolean {
  if (buf.length < 12) return false
  if (ext === '.mp3') {
    return (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)
  }
  if (ext === '.wav') {
    return buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WAVE'
  }
  if (ext === '.ogg') return buf.subarray(0, 4).toString('ascii') === 'OggS'
  if (ext === '.flac') return buf.subarray(0, 4).toString('ascii') === 'fLaC'
  if (ext === '.m4a') return buf.subarray(4, 8).toString('ascii') === 'ftyp'
  return false
}

export interface ValidatedArtifact {
  name: string
  kind: 'image' | 'file'
  snapshotPath: string
  sha256: string
  sizeBytes: number
}

export interface BossDeliveryParseResult {
  reply: string
  declaredNames: string[]
  hadBlock: boolean
}

export interface InterruptedTaskCheckpoint {
  ownerId: string
  scope: string
  sourceMessageId: string
  engine: 'default' | 'agy' | 'workbuddy' | 'dsh'
  access: 'read' | 'edit' | 'full'
  cwd: string
  sessionId?: string
  artifactDir?: string
  originalQuestion: string
  completedSteps: number
  lastStage: string
  interruptedAt: number
}

export function wantsBossFileDelivery(text: string): boolean {
  const clean = text.trim()
  if (!clean) return false
  return /(?:发给我|发我|传给我|发过来|发飞书|发回飞书|回传给我|发(?:送)?(?:给|到)飞书|发个.*(?:文件|原型|demo|截图|html|图|报告|音乐|歌曲|配乐|音频|mp3|wav)|(?:生成|建立|做个|做一?个|写个|导出|输出).{0,24}(?:发给我|发我|传给我|发过来|发飞书|发(?:送)?(?:给|到)飞书))/i.test(clean)
}

export function isContinueInterruptedCommand(text: string): boolean {
  return /^(?:继续|接着做|继续做|继续完成|继续刚才的(?:任务)?|继续生成|继续刚才)[。！!~～\s]*$/.test(text.trim())
}

export function bossArtifactsRoot(baseDir: string): string {
  return join(resolve(baseDir), 'data', 'artifacts')
}

export function createTurnArtifactDir(baseDir: string, turnId: string): string {
  const safeId = turnId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48) || 'turn'
  const root = bossArtifactsRoot(baseDir)
  pruneOldArtifacts(root)
  const dir = join(root, safeId)
  mkdirSync(dir, { recursive: true })
  return dir
}

export function pruneOldArtifacts(root: string, maxAgeMs = ARTIFACT_TTL_MS, now = Date.now()) {
  if (!existsSync(root)) return
  try {
    for (const entry of readdirSync(root)) {
      const full = join(root, entry)
      try {
        const st = lstatSync(full)
        if (st.isDirectory() && now - st.mtimeMs > maxAgeMs) {
          rmSync(full, { recursive: true, force: true })
        }
      } catch {}
    }
  } catch {}
}

export function cleanupEmptyArtifactDir(dir?: string) {
  if (!dir || !existsSync(dir)) return
  try {
    if (readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true })
  } catch {}
}

export function buildBossDeliveryInstruction(artifactDir: string): string {
  return [
    `5. 【可信飞书文件交付】当且仅当老板需要生成、导出或查看文件成果（网页原型、图片、文档/表格/PPT、音频、PDF 等）并传回飞书时，将最终文件写入本轮独立目录：${artifactDir}`,
    '   - 普通文字问答无需写入任何文件，也不要输出下方代码块。',
    '   - 网页原型/Demo 优先做成单文件自包含 index.html；如需配预览图可把原型页面截图存为 preview.png（严禁截取整个电脑桌面）。',
    '   - 只允许交付安全产物（.html/.png/.jpg/.webp/.mp3/.wav/.m4a/.ogg/.flac/.pdf/.docx/.xlsx/.pptx/.txt/.md/.csv/.json，单文件 ≤ 10MB，最多 3 个）；严禁复制 .env、密钥、数据库或脚本文件。',
    '   - 严禁自行调用飞书或任何外部渠道发送文件，也不要在未收到 Kairo 回执前声称「已发送」。',
    '   - 有文件需要发回飞书时，在回复末尾附上如下代码块（仅填该目录下的文件名，不含路径）：',
    '```boss-delivery',
    '{"files":[{"name":"index.html"}]}',
    '```',
  ].join('\n')
}

export function parseBossDelivery(text: string): BossDeliveryParseResult {
  const declaredNames: string[] = []
  let hadBlock = false
  const cleaned = text.replace(/```boss-delivery\s*([\s\S]*?)```/g, (_match, rawJson: string) => {
    hadBlock = true
    try {
      const parsed = JSON.parse(rawJson.trim()) as { files?: unknown }
      if (Array.isArray(parsed?.files)) {
        for (const item of parsed.files) {
          if (typeof item === 'string' && item.trim()) declaredNames.push(item.trim())
          else if (item && typeof item === 'object' && typeof (item as { name?: unknown }).name === 'string') {
            const name = ((item as { name: string }).name).trim()
            if (name) declaredNames.push(name)
          }
        }
      }
    } catch { /* 格式无效的声明块不发送任何文件 */ }
    return ''
  }).trim()
  return { reply: cleaned, declaredNames: [...new Set(declaredNames)], hadBlock }
}

function isSafeArtifactFileName(name: string): boolean {
  if (!name || name.length > 120) return false
  if (name.startsWith('.') || name.includes('..')) return false
  if (/[\\/:\x00-\x1f*?"<>|]/.test(name)) return false
  const ext = extname(name).toLowerCase()
  return ALLOWED_IMAGE_EXTS.has(ext) || ALLOWED_FILE_EXTS.has(ext)
}

export function listExistingDeliverableNames(artifactDir: string): string[] {
  if (!artifactDir || !existsSync(artifactDir)) return []
  try {
    return readdirSync(artifactDir)
      .filter(name => isSafeArtifactFileName(name))
      .slice(0, 10)
  } catch {
    return []
  }
}

export function validateAndSnapshotArtifacts(
  artifactDir: string,
  declaredNames: readonly string[],
  allowFallback = true,
  knownSecrets: readonly string[] = [],
): { valid: ValidatedArtifact[], rejected: Array<{ name: string, reason: string }> } {
  const valid: ValidatedArtifact[] = []
  const rejected: Array<{ name: string, reason: string }> = []
  if (!artifactDir || !existsSync(artifactDir)) return { valid, rejected }
  let realRoot: string
  try {
    const rootSt = lstatSync(artifactDir)
    if (!rootSt.isDirectory() || rootSt.isSymbolicLink()) return { valid, rejected }
    realRoot = realpathSync(artifactDir)
  } catch {
    return { valid, rejected }
  }

  const candidateNames = declaredNames.length > 0
    ? [...declaredNames]
    : (allowFallback ? FALLBACK_ARTIFACT_NAMES.filter(n => existsSync(join(realRoot, n))) : [])

  const snapshotDir = join(realRoot, '.snapshots')

  for (const rawName of candidateNames) {
    if (valid.length >= MAX_BOSS_ARTIFACTS_PER_TURN) {
      rejected.push({ name: rawName, reason: '超出单轮最多 3 个文件上限' })
      continue
    }
    if (!isSafeArtifactFileName(rawName)) {
      rejected.push({ name: rawName, reason: '文件名或类型不在允许范围内' })
      continue
    }
    const candidatePath = join(realRoot, rawName)
    let fd: number | undefined
    try {
      const lst = lstatSync(candidatePath)
      if (!lst.isFile() || lst.isSymbolicLink()) {
        rejected.push({ name: rawName, reason: '非普通文件或为符号链接' })
        continue
      }
      if (lst.nlink > 1) {
        rejected.push({ name: rawName, reason: '拒绝硬链接文件' })
        continue
      }
      const realFile = realpathSync(candidatePath)
      const relPrefix = realRoot.endsWith('\\') || realRoot.endsWith('/') ? realRoot : realRoot + (process.platform === 'win32' ? '\\' : '/')
      const sameDir = process.platform === 'win32'
        ? realFile.toLowerCase().startsWith(relPrefix.toLowerCase())
        : realFile.startsWith(relPrefix)
      if (!sameDir) {
        rejected.push({ name: rawName, reason: '路径越界' })
        continue
      }
      fd = openSync(realFile, 'r')
      const fst = fstatSync(fd)
      if (!fst.isFile() || fst.nlink > 1) {
        rejected.push({ name: rawName, reason: '文件状态校验失败' })
        continue
      }
      if (fst.size <= 0 || fst.size > MAX_BOSS_ARTIFACT_BYTES) {
        rejected.push({ name: rawName, reason: '文件为空或超过 10MB 上限' })
        continue
      }
      const buf = readFileSync(fd)
      if (buf.length <= 0 || buf.length > MAX_BOSS_ARTIFACT_BYTES) {
        rejected.push({ name: rawName, reason: '文件大小校验失败' })
        continue
      }
      const ext = extname(rawName).toLowerCase()
      const kind: 'image' | 'file' = ALLOWED_IMAGE_EXTS.has(ext) ? 'image' : 'file'
      if (kind === 'image') {
        if (!detectImageExt(buf)) {
          rejected.push({ name: rawName, reason: '图片文件格式无效' })
          continue
        }
      } else if (ALLOWED_AUDIO_EXTS.has(ext)) {
        if (!isValidAudioBuffer(ext, buf)) {
          rejected.push({ name: rawName, reason: '音频文件格式无效' })
          continue
        }
      } else if (ALLOWED_OOXML_EXTS.has(ext)) {
        const ooxml = inspectOoxmlBuffer(ext, buf)
        if (!ooxml.ok) {
          rejected.push({ name: rawName, reason: ooxml.reason })
          continue
        }
      } else if (ext !== '.pdf') {
        const textSample = buf.toString('utf8')
        const hitsKnownSecret = knownSecrets.some(secret => secret.length >= 6 && textSample.includes(secret))
        if (hitsKnownSecret || SECRET_LEAK_RE.test(textSample)) {
          rejected.push({ name: rawName, reason: '文件内容命中本地密钥特征，已拦截外发' })
          continue
        }
      }
      const sha256 = createHash('sha256').update(buf).digest('hex')
      mkdirSync(snapshotDir, { recursive: true })
      const snapshotPath = join(snapshotDir, `${sha256.slice(0, 16)}_${rawName}`)
      if (!existsSync(snapshotPath)) writeFileSync(snapshotPath, buf)
      valid.push({ name: rawName, kind, snapshotPath, sha256, sizeBytes: buf.length })
    } catch {
      rejected.push({ name: rawName, reason: '文件不存在或读取失败' })
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd) } catch {}
      }
    }
  }
  return { valid, rejected }
}
