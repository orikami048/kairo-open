import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { crc32, inflateRawSync } from 'node:zlib'
import type { LicenseManager, ReleaseManifestPayload } from './license.ts'
import { verifySignedEnvelope } from './license.ts'

export interface ReleaseSlotState {
  activeVersion: string
  activeSeq: number
  previousVersion?: string
  previousSeq?: number
  pendingVersion?: string
  pendingSeq?: number
  pendingSha256?: string
  pendingAttempts?: number
  pendingBackupPath?: string
  pendingBackupSha256?: string
  pendingBackupSize?: number
  databasePreviouslyExisted?: boolean
  failedVersions: Record<string, { reason: string, failedAt: number }>
  updatedAt: number
}

export interface UpdaterSnapshot {
  enabled: boolean
  channel: 'stable' | 'beta'
  currentVersion: string
  currentSeq: number
  checking: boolean
  downloading: boolean
  readyVersion?: string
  readyNotes?: string
  latestVersion?: string
  lastCheckedAt?: number
  lastError?: string
}

export interface AutoUpdaterOptions {
  appRoot: string
  appDir: string
  dataDir: string
  currentVersion: string
  license: LicenseManager
  arch?: string
  fetchImpl?: typeof fetch
  onStateChange?: () => void
}

const MAX_ZIP_ENTRIES = 5_000
const MAX_ZIP_TOTAL_UNCOMPRESSED = 250 * 1024 * 1024
const MAX_ZIP_FILE_UNCOMPRESSED = 100 * 1024 * 1024
const MAX_MANIFEST_BUNDLE_BYTES = 250 * 1024 * 1024
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i
const WINDOWS_INVALID_CHARS_RE = /[<>:"|?*\x00-\x1f]/
export const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const RELEASE_DIR_NAME_RE = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i
const ARCH_RE = /^(win-x64|win-arm64|darwin-arm64|linux-x64)$/
const CHANNEL_RE = /^(stable|beta)$/

function renameWithRetry(from: string, to: string) {
  const waitBuf = new Int32Array(new SharedArrayBuffer(4))
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      renameSync(from, to)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (attempt === 5 || (code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES')) throw err
      Atomics.wait(waitBuf, 0, 0, 40 * (attempt + 1))
    }
  }
}

/**
 * 标准 SemVer 2.0.0 比较器（支持多连字符预发布标签与数字分段按数值比较，例如 beta.2 < beta.10）。
 */
export function compareSemver(a: string, b: string): number {
  const parse = (raw: string) => {
    const clean = raw.trim().replace(/^v/i, '').split('+', 1)[0]
    const dash = clean.indexOf('-')
    const core = dash >= 0 ? clean.slice(0, dash) : clean
    const pre = dash >= 0 ? clean.slice(dash + 1) : ''
    const nums = core.split('.').map(n => Number.parseInt(n, 10) || 0)
    return {
      major: nums[0] || 0,
      minor: nums[1] || 0,
      patch: nums[2] || 0,
      pre: pre ? pre.split('.') : [],
    }
  }
  const pa = parse(a)
  const pb = parse(b)
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0
  if (pa.pre.length === 0) return 1
  if (pb.pre.length === 0) return -1
  const len = Math.max(pa.pre.length, pb.pre.length)
  for (let i = 0; i < len; i++) {
    const sa = pa.pre[i]
    const sb = pb.pre[i]
    if (sa === undefined) return -1
    if (sb === undefined) return 1
    if (sa === sb) continue
    const na = /^\d+$/.test(sa)
    const nb = /^\d+$/.test(sb)
    if (na && nb) return BigInt(sa) > BigInt(sb) ? 1 : -1
    if (na !== nb) return na ? -1 : 1
    return sa > sb ? 1 : -1
  }
  return 0
}

export function releaseDirFor(appRoot: string, version: string): string {
  const clean = version.trim().replace(/^v/i, '')
  if (!SEMVER_RE.test(clean)) {
    throw new Error(`Invalid release version: ${version}`)
  }
  return join(resolve(appRoot), 'releases', `v${clean}`)
}

export function slotStatePath(appRoot: string): string {
  return join(resolve(appRoot), 'state.json')
}

function slotStateBackupPath(appRoot: string): string {
  return join(resolve(appRoot), 'state.json.bak')
}

function parseSlotStateJson(raw: string): ReleaseSlotState | null {
  try {
    const parsed = JSON.parse(raw) as Partial<ReleaseSlotState>
    if (!parsed || typeof parsed !== 'object' || typeof parsed.activeVersion !== 'string' || !SEMVER_RE.test(parsed.activeVersion)) {
      return null
    }
    return {
      activeVersion: parsed.activeVersion,
      activeSeq: typeof parsed.activeSeq === 'number' && Number.isSafeInteger(parsed.activeSeq) && parsed.activeSeq >= 0 ? parsed.activeSeq : 0,
      previousVersion: typeof parsed.previousVersion === 'string' && SEMVER_RE.test(parsed.previousVersion) ? parsed.previousVersion : undefined,
      previousSeq: typeof parsed.previousSeq === 'number' && Number.isSafeInteger(parsed.previousSeq) ? parsed.previousSeq : undefined,
      pendingVersion: typeof parsed.pendingVersion === 'string' && SEMVER_RE.test(parsed.pendingVersion) ? parsed.pendingVersion : undefined,
      pendingSeq: typeof parsed.pendingSeq === 'number' && Number.isSafeInteger(parsed.pendingSeq) ? parsed.pendingSeq : undefined,
      pendingSha256: typeof parsed.pendingSha256 === 'string' && SHA256_HEX_RE.test(parsed.pendingSha256) ? parsed.pendingSha256.toLowerCase() : undefined,
      pendingAttempts: typeof parsed.pendingAttempts === 'number' && Number.isSafeInteger(parsed.pendingAttempts) ? parsed.pendingAttempts : 0,
      pendingBackupPath: typeof parsed.pendingBackupPath === 'string' && parsed.pendingBackupPath.trim() ? parsed.pendingBackupPath : undefined,
      pendingBackupSha256: typeof parsed.pendingBackupSha256 === 'string' && SHA256_HEX_RE.test(parsed.pendingBackupSha256) ? parsed.pendingBackupSha256.toLowerCase() : undefined,
      pendingBackupSize: typeof parsed.pendingBackupSize === 'number' && Number.isSafeInteger(parsed.pendingBackupSize) && parsed.pendingBackupSize > 0 ? parsed.pendingBackupSize : undefined,
      databasePreviouslyExisted: typeof parsed.databasePreviouslyExisted === 'boolean' ? parsed.databasePreviouslyExisted : undefined,
      failedVersions: parsed.failedVersions && typeof parsed.failedVersions === 'object' ? parsed.failedVersions : {},
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
    }
  } catch {
    return null
  }
}

export function readSlotState(appRoot: string, fallbackVersion = '0.1.0'): ReleaseSlotState {
  const file = slotStatePath(appRoot)
  const bak = slotStateBackupPath(appRoot)
  if (existsSync(file)) {
    const parsed = parseSlotStateJson(readFileSync(file, 'utf8'))
    if (parsed) return parsed
    // 主状态文件损坏时，优先从已校验备份恢复，避免重置 activeVersion/activeSeq 水位线
    if (existsSync(bak)) {
      const recovered = parseSlotStateJson(readFileSync(bak, 'utf8'))
      if (recovered) return recovered
    }
    throw new Error(`槽位状态文件损坏且无可用备份：${file}`)
  }
  if (existsSync(bak)) {
    const recovered = parseSlotStateJson(readFileSync(bak, 'utf8'))
    if (recovered) return recovered
  }
  return {
    activeVersion: fallbackVersion,
    activeSeq: 0,
    failedVersions: {},
    updatedAt: Date.now(),
  }
}

export function writeSlotState(appRoot: string, state: ReleaseSlotState): void {
  const file = slotStatePath(appRoot)
  const bak = slotStateBackupPath(appRoot)
  mkdirSync(dirname(file), { recursive: true })
  const payload = JSON.stringify({ ...state, updatedAt: Date.now() }, null, 2) + '\n'
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, payload, { flag: 'wx' })
    renameWithRetry(temp, file)
  } finally {
    try { rmSync(temp, { force: true }) } catch {}
  }
  // 同步维护一份最近一次有效状态备份
  const bakTemp = `${bak}.${randomUUID()}.tmp`
  try {
    writeFileSync(bakTemp, payload, { flag: 'wx' })
    renameWithRetry(bakTemp, bak)
  } catch {
    try { rmSync(bakTemp, { force: true }) } catch {}
  }
}

export function pruneOldReleases(appRoot: string, keepVersions: Iterable<string>) {
  const releasesRoot = join(resolve(appRoot), 'releases')
  if (!existsSync(releasesRoot)) return
  const keepSet = new Set(Array.from(keepVersions, v => `v${v.trim().replace(/^v/i, '')}`))
  try {
    for (const entry of readdirSync(releasesRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      // 仅清理严格符合更新器命名规范的版本目录，绝不误删用户或其他无关目录
      if (!RELEASE_DIR_NAME_RE.test(entry.name) || keepSet.has(entry.name)) continue
      try { rmSync(join(releasesRoot, entry.name), { recursive: true, force: true }) } catch {}
    }
  } catch {}
}

export function pruneOldUpgradeBackups(dataDir: string, keepCount = 3, preservePath?: string) {
  const backupsDir = join(resolve(dataDir), 'data', 'backups')
  if (!existsSync(backupsDir)) return
  try {
    const keepResolved = preservePath ? resolve(preservePath) : ''
    const entries = readdirSync(backupsDir, { withFileTypes: true })
      .filter(e => e.isFile() && /^pre-upgrade-v.+\.db$/i.test(e.name))
      .map(e => {
        const full = join(backupsDir, e.name)
        let mtime = 0
        try { mtime = statSync(full).mtimeMs } catch {}
        return { full, mtime }
      })
      .sort((a, b) => b.mtime - a.mtime)
    for (let i = keepCount; i < entries.length; i++) {
      if (keepResolved && resolve(entries[i].full) === keepResolved) continue
      try { rmSync(entries[i].full, { force: true }) } catch {}
    }
  } catch {}
}

/**
 * 校验 SQLite 数据库文件：要求有效 SQLite 魔数头、非空页数、全行 quick_check=ok，并可选核验精确字节数与 SHA-256。
 */
export function verifySqliteIntegrity(
  dbPath: string,
  expected?: { size?: number, sha256?: string },
): boolean {
  if (!existsSync(dbPath)) return false
  try {
    const st = statSync(dbPath)
    if (!st.isFile() || st.size < 4096) return false
    if (expected?.size !== undefined && st.size !== expected.size) return false
    const raw = readFileSync(dbPath)
    if (raw.subarray(0, 16).toString('utf8') !== 'SQLite format 3\0') return false
    if (expected?.sha256) {
      const actualSha = createHash('sha256').update(raw).digest('hex')
      if (actualSha !== expected.sha256.toLowerCase()) return false
    }
  } catch {
    return false
  }
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    const pageCountRow = db.prepare('PRAGMA page_count').get() as Record<string, unknown> | undefined
    const pageCount = Number(pageCountRow ? Object.values(pageCountRow)[0] : 0)
    if (!Number.isFinite(pageCount) || pageCount <= 0) return false
    const rows = db.prepare('PRAGMA quick_check').all() as Array<Record<string, unknown>>
    return rows.length > 0 && rows.every(r => String(Object.values(r)[0] ?? '').toLowerCase() === 'ok')
  } catch {
    return false
  } finally {
    try { db?.close() } catch {}
  }
}

/**
 * 零依赖安全 ZIP 解压器：
 * - 仅信任 Central Directory（防本地头篡改与尾缀隐藏）
 * - 严防 Zip Slip / NTFS 备用数据流(:) / Windows 保留名 / 大小写碰撞 / 符号链接
 * - 严防 ZIP 炸弹（总解压字节、单文件字节、条目数、压缩比上限）
 * - 强制校验每个文件的 CRC32 与解压后精确长度，独占创建目标文件
 */
export function safeExtractZip(zipPath: string, targetDir: string): { extractedFiles: number, totalBytes: number } {
  const buf = readFileSync(zipPath)
  const minEocd = 22
  if (buf.length < minEocd) throw new Error('ZIP 文件不完整')

  const searchStart = Math.max(0, buf.length - 65557)
  let eocdOffset = -1
  for (let i = buf.length - minEocd; i >= searchStart; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(i + 20)
      if (i + minEocd + commentLen === buf.length) {
        eocdOffset = i
        break
      }
    }
  }
  if (eocdOffset < 0) throw new Error('无效的 ZIP 归档（未找到 EOCD）')

  const diskNo = buf.readUInt16LE(eocdOffset + 4)
  const cdDisk = buf.readUInt16LE(eocdOffset + 6)
  if (diskNo !== 0 || cdDisk !== 0) throw new Error('不支持分卷 ZIP 归档')

  const totalEntries = buf.readUInt16LE(eocdOffset + 10)
  const cdSize = buf.readUInt32LE(eocdOffset + 12)
  const cdOffset = buf.readUInt32LE(eocdOffset + 16)
  if (totalEntries === 0 || totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error(`ZIP 条目数异常（${totalEntries}）`)
  }
  const cdEnd = cdOffset + cdSize
  if (cdOffset > buf.length || cdEnd > eocdOffset) {
    throw new Error('ZIP Central Directory 越界')
  }

  const destRoot = resolve(targetDir)
  mkdirSync(destRoot, { recursive: true })

  let p = cdOffset
  let seen = 0
  let totalBytes = 0
  let extractedFiles = 0
  const seenLowerFiles = new Set<string>()

  while (p < cdEnd && seen < totalEntries) {
    if (p + 46 > cdEnd || buf.readUInt32LE(p) !== 0x02014b50) {
      throw new Error('ZIP Central Directory 条目损坏')
    }
    const method = buf.readUInt16LE(p + 10)
    const expectedCrc = buf.readUInt32LE(p + 16)
    const compSize = buf.readUInt32LE(p + 20)
    const uncompSize = buf.readUInt32LE(p + 24)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const extAttr = buf.readUInt32LE(p + 38)
    const localHeaderOffset = buf.readUInt32LE(p + 42)

    const nameEnd = p + 46 + nameLen
    const entryEnd = nameEnd + extraLen + commentLen
    if (entryEnd > cdEnd) throw new Error('ZIP 条目元数据越界')

    const rawName = buf.subarray(p + 46, nameEnd).toString('utf8')
    p = entryEnd
    seen++

    const unixMode = (extAttr >>> 16) & 0o170000
    if (unixMode === 0o120000) throw new Error(`拒绝解压符号链接：${rawName}`)

    const normalizedName = rawName.replace(/\\/g, '/')
    if (
      !normalizedName ||
      normalizedName.startsWith('/') ||
      /^[A-Za-z]:/.test(normalizedName)
    ) {
      throw new Error(`拒绝非法 ZIP 路径：${rawName}`)
    }
    const isDir = normalizedName.endsWith('/')
    const cleanRel = isDir ? normalizedName.slice(0, -1) : normalizedName
    if (!cleanRel) continue
    const parts = cleanRel.split('/')
    for (const part of parts) {
      if (
        !part ||
        part === '.' ||
        part === '..' ||
        WINDOWS_INVALID_CHARS_RE.test(part) ||
        WINDOWS_RESERVED_RE.test(part) ||
        /[. ]$/.test(part)
      ) {
        throw new Error(`拒绝危险 ZIP 路径段：${rawName}`)
      }
    }
    const targetPath = resolve(destRoot, ...parts)
    if (!targetPath.startsWith(destRoot + sep)) {
      throw new Error(`检测到 Zip Slip 路径穿越：${rawName}`)
    }

    if (isDir) {
      mkdirSync(targetPath, { recursive: true })
      continue
    }

    const lowerRel = parts.join('/').toLowerCase()
    if (seenLowerFiles.has(lowerRel)) {
      throw new Error(`检测到重复或大小写碰撞路径：${rawName}`)
    }
    seenLowerFiles.add(lowerRel)

    if (method !== 0 && method !== 8) {
      throw new Error(`不支持的 ZIP 压缩方式(${method})：${rawName}`)
    }
    if (uncompSize > MAX_ZIP_FILE_UNCOMPRESSED) {
      throw new Error(`单文件超过体积上限：${rawName}`)
    }
    if (compSize > 0 && uncompSize > 1024 * 1024 && uncompSize / compSize > 100) {
      throw new Error(`疑似 ZIP 炸弹（压缩比异常）：${rawName}`)
    }
    totalBytes += uncompSize
    if (totalBytes > MAX_ZIP_TOTAL_UNCOMPRESSED) {
      throw new Error('ZIP 总解压体积超出安全上限')
    }

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`ZIP 本地文件头损坏：${rawName}`)
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26)
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + compSize
    if (dataEnd > cdOffset) {
      throw new Error(`ZIP 文件数据越界：${rawName}`)
    }
    const compressed = buf.subarray(dataStart, dataEnd)
    const content = method === 0
      ? Buffer.from(compressed)
      : inflateRawSync(compressed, { maxOutputLength: MAX_ZIP_FILE_UNCOMPRESSED })
    if (content.byteLength !== uncompSize) {
      throw new Error(`ZIP 解压长度校验失败：${rawName}`)
    }
    if ((crc32(content) >>> 0) !== expectedCrc) {
      throw new Error(`ZIP CRC32 校验失败：${rawName}`)
    }
    mkdirSync(dirname(targetPath), { recursive: true })
    writeFileSync(targetPath, content, { flag: 'wx' })
    extractedFiles++
  }

  if (seen !== totalEntries || p !== cdEnd) {
    throw new Error('ZIP Central Directory 完整性校验失败')
  }
  return { extractedFiles, totalBytes }
}

/**
 * 在旧进程退出后、启动新版本前由 supervisor 调用：
 * - 数据库尚不存在（全新安装）返回 `{ status: 'no_db' }`
 * - 数据库存在则执行 VACUUM INTO 并验证 `PRAGMA quick_check` 全行 ok；失败时明确返回 `{ status: 'failed' }` 阻止盲目升级！
 */
export function createPreUpgradeDbBackup(
  dataDir: string,
  fromVersion: string,
  toVersion: string,
): { status: 'no_db' } | { status: 'ok', backupPath: string, size: number, sha256: string } | { status: 'failed', error: string } {
  const dbPath = join(resolve(dataDir), 'data', 'boss-agent.db')
  if (!existsSync(dbPath)) return { status: 'no_db' }
  const backupsDir = join(resolve(dataDir), 'data', 'backups')
  mkdirSync(backupsDir, { recursive: true })
  const safeFrom = fromVersion.replace(/[^0-9A-Za-z.-]/g, '')
  const safeTo = toVersion.replace(/[^0-9A-Za-z.-]/g, '')
  const backupPath = join(backupsDir, `pre-upgrade-v${safeFrom}-to-v${safeTo}-${Date.now()}.db`)
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(dbPath)
    db.exec('PRAGMA busy_timeout = 5000;')
    db.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`)
    db.close()
    db = undefined
    if (!verifySqliteIntegrity(backupPath)) {
      try { rmSync(backupPath, { force: true }) } catch {}
      return { status: 'failed', error: '升级前数据库备份完整性核验未通过' }
    }
    const buf = readFileSync(backupPath)
    const sha256 = createHash('sha256').update(buf).digest('hex')
    return { status: 'ok', backupPath, size: buf.byteLength, sha256 }
  } catch (err) {
    try { db?.close() } catch {}
    try { rmSync(backupPath, { force: true }) } catch {}
    return { status: 'failed', error: err instanceof Error ? err.message : '升级前数据库备份失败' }
  }
}

function validateClientManifest(
  raw: unknown,
  expectedChannel: 'stable' | 'beta',
  expectedArch: string,
): { ok: true, data: ReleaseManifestPayload } | { ok: false, error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'MANIFEST_INVALID' }
  }
  const m = raw as Partial<ReleaseManifestPayload>
  if (typeof m.version !== 'string' || !SEMVER_RE.test(m.version.trim())) {
    return { ok: false, error: 'INVALID_VERSION' }
  }
  const version = m.version.trim()
  if (typeof m.channel !== 'string' || !CHANNEL_RE.test(m.channel) || m.channel !== expectedChannel) {
    return { ok: false, error: 'CHANNEL_MISMATCH' }
  }
  if (typeof m.arch !== 'string' || !ARCH_RE.test(m.arch) || m.arch !== expectedArch) {
    return { ok: false, error: 'ARCH_MISMATCH' }
  }
  if (typeof m.releaseSeq !== 'number' || !Number.isSafeInteger(m.releaseSeq) || m.releaseSeq < 1) {
    return { ok: false, error: 'INVALID_RELEASE_SEQ' }
  }
  if (typeof m.sha256 !== 'string' || !SHA256_HEX_RE.test(m.sha256)) {
    return { ok: false, error: 'INVALID_SHA256' }
  }
  if (typeof m.sizeBytes !== 'number' || !Number.isSafeInteger(m.sizeBytes) || m.sizeBytes <= 0 || m.sizeBytes > MAX_MANIFEST_BUNDLE_BYTES) {
    return { ok: false, error: 'INVALID_SIZE_BYTES' }
  }
  if (typeof m.minNodeVersion !== 'string' || !SEMVER_RE.test(m.minNodeVersion.trim())) {
    return { ok: false, error: 'INVALID_MIN_NODE_VERSION' }
  }
  if (typeof m.publishedAt !== 'number' || !Number.isFinite(m.publishedAt) || m.publishedAt <= 0) {
    return { ok: false, error: 'INVALID_PUBLISHED_AT' }
  }
  const expectedKey = `releases/${expectedChannel}/${version}/kairo-${version}-${expectedArch}.zip`
  if (m.r2Key !== expectedKey) {
    return { ok: false, error: 'R2_KEY_MISMATCH' }
  }
  return {
    ok: true,
    data: {
      version,
      releaseSeq: m.releaseSeq,
      channel: expectedChannel,
      arch: expectedArch,
      r2Key: expectedKey,
      sha256: m.sha256.toLowerCase(),
      sizeBytes: m.sizeBytes,
      minNodeVersion: m.minNodeVersion.trim(),
      notes: typeof m.notes === 'string' ? m.notes.slice(0, 4000) : '',
      publishedAt: m.publishedAt,
    },
  }
}

export class AutoUpdater {
  private readonly appRoot: string
  private readonly currentVersion: string
  private readonly license: LicenseManager
  private readonly arch: string
  private readonly fetchImpl: typeof fetch
  private readonly onStateChange?: () => void
  private checking = false
  private downloading = false
  private readyVersion?: string
  private readyNotes?: string
  private latestVersion?: string
  private lastCheckedAt?: number
  private lastError?: string
  private inFlight?: Promise<{ ok: boolean, available: boolean, readyVersion?: string, detail: string }>

  constructor(opts: AutoUpdaterOptions) {
    this.appRoot = opts.appRoot ? resolve(opts.appRoot) : ''
    this.currentVersion = opts.currentVersion
    this.license = opts.license
    this.arch = opts.arch || (process.platform === 'win32' ? (process.arch === 'arm64' ? 'win-arm64' : 'win-x64') : `${process.platform}-${process.arch}`)
    this.fetchImpl = opts.fetchImpl ?? fetch
    this.onStateChange = opts.onStateChange

    if (this.appRoot) {
      try {
        const slot = readSlotState(this.appRoot, this.currentVersion)
        if (slot.pendingVersion && compareSemver(slot.pendingVersion, this.currentVersion) > 0) {
          const dir = releaseDirFor(this.appRoot, slot.pendingVersion)
          if (existsSync(join(dir, 'public', 'index.html'))) {
            this.readyVersion = slot.pendingVersion
          }
        }
      } catch {}
    }
  }

  snapshot(): UpdaterSnapshot {
    const cfg = this.license.getConfig()
    let currentSeq = 0
    if (this.appRoot) {
      try { currentSeq = readSlotState(this.appRoot, this.currentVersion).activeSeq } catch {}
    }
    return {
      enabled: Boolean(this.appRoot && cfg.serverUrl && Object.keys(cfg.releasePublicKeys).length > 0),
      channel: cfg.channel,
      currentVersion: this.currentVersion,
      currentSeq,
      checking: this.checking,
      downloading: this.downloading,
      readyVersion: this.readyVersion,
      readyNotes: this.readyNotes,
      latestVersion: this.latestVersion,
      lastCheckedAt: this.lastCheckedAt,
      lastError: this.lastError,
    }
  }

  checkAndStage(opts: { manual?: boolean } = {}): Promise<{ ok: boolean, available: boolean, readyVersion?: string, detail: string }> {
    if (this.inFlight) return this.inFlight
    const task = this.runCheckAndStage(Boolean(opts.manual)).finally(() => {
      this.inFlight = undefined
      this.checking = false
      this.downloading = false
      this.onStateChange?.()
    })
    this.inFlight = task
    return task
  }

  private async runCheckAndStage(manual: boolean): Promise<{ ok: boolean, available: boolean, readyVersion?: string, detail: string }> {
    const cfg = this.license.getConfig()
    if (!this.appRoot) {
      return { ok: true, available: false, detail: '当前为源码开发运行模式，自动更新仅在打包安装版启用' }
    }
    if (!cfg.serverUrl || !Object.keys(cfg.releasePublicKeys).length) {
      return { ok: false, available: false, detail: '未配置更新服务器地址或离线发布验签公钥' }
    }
    const cert = this.license.getCertificateEnvelope()
    if (!cert || !this.license.isLicensed()) {
      return { ok: false, available: false, detail: '请先激活本机授权后再检查更新' }
    }

    this.checking = true
    this.lastError = undefined
    this.onStateChange?.()

    let res: Response
    try {
      res = await this.fetchImpl(`${cfg.serverUrl}/api/v1/releases/latest`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          certificate: cert,
          machineHash: this.license.getMachineHash(),
          channel: cfg.channel,
          arch: this.arch,
        }),
        signal: AbortSignal.timeout(15_000),
      })
    } catch {
      this.lastCheckedAt = Date.now()
      this.lastError = '连接更新服务器失败，请稍后重试'
      return { ok: false, available: false, detail: this.lastError }
    }

    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null
    this.lastCheckedAt = Date.now()
    if (body?.revocation) {
      this.license.applySignedRevocation(body.revocation)
    }
    if (!res.ok || !body || body.ok !== true) {
      this.lastError = typeof body?.error === 'string' ? body.error : `检查更新失败 (HTTP ${res.status})`
      return { ok: false, available: false, detail: this.lastError }
    }
    if (!body.available || !body.manifest) {
      return { ok: true, available: false, detail: `当前已是最新版本 v${this.currentVersion}` }
    }

    const verified = verifySignedEnvelope<ReleaseManifestPayload>(
      body.manifest,
      'release',
      cfg.releasePublicKeys,
    )
    if (!verified.ok) {
      this.lastError = `更新清单离线签名校验失败（${verified.error}），已拒绝安装`
      return { ok: false, available: false, detail: this.lastError }
    }
    const validated = validateClientManifest(verified.payload, cfg.channel, this.arch)
    if (!validated.ok) {
      this.lastError = `更新清单校验未通过（${validated.error}），已拒绝安装`
      return { ok: false, available: false, detail: this.lastError }
    }

    const manifest = validated.data
    this.latestVersion = manifest.version
    if (compareSemver(process.versions.node, manifest.minNodeVersion) < 0) {
      this.lastError = `新版本 v${manifest.version} 需要 Node ${manifest.minNodeVersion}+，请重新下载最新安装包升级`
      return { ok: false, available: true, detail: this.lastError }
    }

    const slot = readSlotState(this.appRoot, this.currentVersion)
    const targetReleaseDir = releaseDirFor(this.appRoot, manifest.version)

    // 精准复用已暂存版本：必须版本、序列号与 SHA-256 全部完全一致
    if (
      slot.pendingVersion === manifest.version &&
      slot.pendingSeq === manifest.releaseSeq &&
      slot.pendingSha256 === manifest.sha256 &&
      existsSync(join(targetReleaseDir, 'public', 'index.html'))
    ) {
      this.readyVersion = manifest.version
      this.readyNotes = manifest.notes
      return { ok: true, available: true, readyVersion: manifest.version, detail: `新版本 v${manifest.version} 已下载就绪，点击「一键重启升级」生效` }
    }

    // 防降级与防覆写更新中的更高序号 pending 版本
    const highWaterSeq = Math.max(slot.activeSeq, slot.pendingSeq ?? 0)
    if (manifest.releaseSeq <= highWaterSeq || compareSemver(manifest.version, this.currentVersion) <= 0) {
      return { ok: true, available: false, detail: `当前已是最新版本 v${this.currentVersion}` }
    }
    if (!manual && slot.failedVersions[manifest.version]) {
      return { ok: true, available: false, detail: `已自动跳过此前启动异常的版本 v${manifest.version}` }
    }

    // 下载路径严格从离线签名验证通过后的 manifest 字段推导，绝不信任未签名字段
    const downloadPath = `/api/v1/releases/download/${encodeURIComponent(manifest.channel)}/${encodeURIComponent(manifest.version)}`

    this.checking = false
    this.downloading = true
    this.onStateChange?.()

    const stagingRoot = join(this.appRoot, 'releases', '.staging')
    mkdirSync(stagingRoot, { recursive: true })
    const runId = randomUUID().slice(0, 8)
    const zipTmp = join(stagingRoot, `v${manifest.version}-${runId}.zip`)
    const extractTmp = join(stagingRoot, `v${manifest.version}-${runId}`)

    try {
      const dlRes = await this.fetchImpl(`${cfg.serverUrl}${downloadPath}?arch=${encodeURIComponent(manifest.arch)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          certificate: cert,
          machineHash: this.license.getMachineHash(),
        }),
        signal: AbortSignal.timeout(120_000),
      })
      if (!dlRes.ok || !dlRes.body) {
        const errBody = (await dlRes.json().catch(() => null)) as Record<string, unknown> | null
        if (errBody?.revocation) this.license.applySignedRevocation(errBody.revocation)
        throw new Error(typeof errBody?.error === 'string' ? errBody.error : `下载更新包失败 (HTTP ${dlRes.status})`)
      }

      const hasher = createHash('sha256')
      let downloaded = 0
      const limitAndHash = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          downloaded += chunk.byteLength
          if (downloaded > manifest.sizeBytes) {
            cb(new Error('下载体积超过签名清单声明大小，已中止'))
            return
          }
          hasher.update(chunk)
          cb(null, chunk)
        },
      })
      const nodeReadable = Readable.fromWeb(dlRes.body as unknown as import('node:stream/web').ReadableStream)
      await pipeline(nodeReadable, limitAndHash, createWriteStream(zipTmp, { flags: 'wx' }))

      if (downloaded !== manifest.sizeBytes) {
        throw new Error(`下载体积不匹配（实收 ${downloaded} / 预期 ${manifest.sizeBytes}）`)
      }
      const actualSha = hasher.digest('hex')
      if (actualSha !== manifest.sha256) {
        throw new Error('更新包 SHA-256 校验失败，已丢弃')
      }

      safeExtractZip(zipTmp, extractTmp)
      const hasEntry = existsSync(join(extractTmp, 'app', 'web.mjs')) || existsSync(join(extractTmp, 'src', 'web.ts'))
      if (!hasEntry || !existsSync(join(extractTmp, 'public', 'index.html'))) {
        throw new Error('更新包结构不完整（缺少服务端入口或前端资源）')
      }

      const latestSlot = readSlotState(this.appRoot, this.currentVersion)
      // 防止 Windows 大小写不敏感路径下覆盖正在运行或回滚引用的槽位目录
      const protectedLower = new Set(
        [latestSlot.activeVersion, latestSlot.previousVersion]
          .filter((v): v is string => Boolean(v))
          .map(v => v.toLowerCase()),
      )
      if (protectedLower.has(manifest.version.toLowerCase())) {
        throw new Error(`版本目录 v${manifest.version} 与当前活跃或回滚槽位存在大小写冲突，已拒绝覆盖`)
      }
      if (manifest.releaseSeq <= Math.max(latestSlot.activeSeq, latestSlot.pendingSeq ?? 0)) {
        return { ok: true, available: false, detail: `当前已是最新版本 v${this.currentVersion}` }
      }
      if (existsSync(targetReleaseDir)) {
        rmSync(targetReleaseDir, { recursive: true, force: true })
      }
      mkdirSync(dirname(targetReleaseDir), { recursive: true })
      renameWithRetry(extractTmp, targetReleaseDir)

      // 注意：绝不在下载暂存阶段拍 SQLite 快照！快照由 supervisor 在旧进程退出并独占数据库后、启动新版本前即时创建。
      delete latestSlot.failedVersions[manifest.version]
      latestSlot.pendingVersion = manifest.version
      latestSlot.pendingSeq = manifest.releaseSeq
      latestSlot.pendingSha256 = manifest.sha256
      latestSlot.pendingAttempts = 0
      delete latestSlot.pendingBackupPath
      delete latestSlot.pendingBackupSha256
      delete latestSlot.pendingBackupSize
      delete latestSlot.databasePreviouslyExisted
      writeSlotState(this.appRoot, latestSlot)

      this.readyVersion = manifest.version
      this.readyNotes = manifest.notes
      this.lastError = undefined
      return {
        ok: true,
        available: true,
        readyVersion: manifest.version,
        detail: `新版本 v${manifest.version} 已下载并校验通过，点击「一键重启升级」即可完成更新`,
      }
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : '自动更新失败'
      return { ok: false, available: true, detail: this.lastError }
    } finally {
      try { rmSync(zipTmp, { force: true }) } catch {}
      try { rmSync(extractTmp, { recursive: true, force: true }) } catch {}
      try {
        if (existsSync(stagingRoot) && statSync(stagingRoot).isDirectory() && readdirSync(stagingRoot).length === 0) {
          rmSync(stagingRoot, { recursive: true, force: true })
        }
      } catch {}
    }
  }
}
