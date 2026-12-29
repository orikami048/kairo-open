import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, createPublicKey, randomBytes, randomUUID, verify as cryptoVerify } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { arch as osArch, hostname as osHostname, platform as osPlatform } from 'node:os'
import { dirname, join } from 'node:path'

export type EnvelopeKind = 'license' | 'revocation' | 'release' | 'catalog'

export interface SignedEnvelope {
  format: 'kairo-ed25519-v1'
  kind: EnvelopeKind
  kid: string
  payload: string
  signature: string
}

export interface LicenseCertPayload {
  licenseKey: string
  deviceId: string
  machineHash: string
  deviceEpoch: number
  maxDevices: number
  plan: string
  customerName: string
  issuedAt: number
}

export interface RevocationReceiptPayload {
  licenseKey: string
  deviceId: string
  machineHash: string
  deviceEpoch: number
  scope: 'device' | 'license'
  reason: string
  revokedAt: number
}

export interface ReleaseManifestPayload {
  version: string
  releaseSeq: number
  channel: string
  arch: string
  r2Key: string
  sha256: string
  sizeBytes: number
  minNodeVersion: string
  notes: string
  publishedAt: number
}

export interface ActiveDeviceChoice {
  deviceId: string
  deviceName: string
  activatedAt: number
  lastSeenAt: number
}

export interface TransferQuotaInfo {
  used30d: number
  limit30d: number
  remaining30d: number
  nextResetAt: number | null
}

export interface LicenseConfig {
  enforced: boolean
  serverUrl: string
  licensePublicKeys: Record<string, string>
  releasePublicKeys: Record<string, string>
  channel: 'stable' | 'beta'
}

interface StoredLicenseState {
  certificate?: SignedEnvelope
  highestRevokedEpoch: Record<string, number>
  revokedLicenses: Record<string, { revokedAt: number, reason: string, receipt: SignedEnvelope }>
  lastCheckedAt?: number
  lastCheckStatus?: 'valid' | 'revoked' | 'offline'
  lastRevokedReason?: string
  activeSeats?: number
  quota?: TransferQuotaInfo
}

export interface LicensePublicStatus {
  enforced: boolean
  licensed: boolean
  status: 'dev' | 'active' | 'unactivated' | 'revoked' | 'invalid' | 'misconfigured'
  serverConfigured: boolean
  maskedKey?: string
  customerName?: string
  plan?: string
  deviceId?: string
  deviceName: string
  deviceEpoch?: number
  maxDevices?: number
  activeSeats?: number
  issuedAt?: number
  lastCheckedAt?: number
  lastCheckStatus?: 'valid' | 'revoked' | 'offline'
  quota?: TransferQuotaInfo
  detail: string
}

export interface ActivateResult {
  ok: boolean
  code?: string
  error?: string
  mode?: string
  maxDevices?: number
  activeDevices?: ActiveDeviceChoice[]
  quota?: TransferQuotaInfo
  status: LicensePublicStatus
}

export interface LicenseManagerOptions {
  dataDir: string
  config: LicenseConfig
  fetchImpl?: typeof fetch
  machineHash?: string
  deviceName?: string
  metaGet?: (key: string) => string | undefined
  metaSet?: (key: string, value: string) => void
  onChange?: (status: LicensePublicStatus) => void
  onRevoked?: (reason: string) => void
}

const LICENSE_KEY_RE = /^[A-Z0-9]{2,12}(?:-[A-Z0-9]{4}){4}$/
const META_REVOCATIONS_KEY = 'kairo_license_revocations_v1'

export function parsePublicKeyMap(raw: string | undefined): Record<string, string> {
  if (!raw || !raw.trim()) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim()) out[k.trim()] = v.trim()
    }
    return out
  } catch {
    return {}
  }
}

export function resolveLicenseConfigFromEnv(env: NodeJS.ProcessEnv = process.env): LicenseConfig {
  const enforced = env.KAIRO_LICENSE_REQUIRED === '1' || env.KAIRO_LICENSE_REQUIRED === 'true'
  const serverUrl = (env.KAIRO_LICENSE_SERVER_URL || '').trim().replace(/\/+$/, '')
  const licensePublicKeys = parsePublicKeyMap(env.KAIRO_LICENSE_PUBLIC_KEYS_JSON)
  if (!Object.keys(licensePublicKeys).length && env.KAIRO_LICENSE_PUBLIC_KEY?.trim()) {
    licensePublicKeys[(env.KAIRO_LICENSE_PUBLIC_KEY_ID || 'lic-v1').trim()] = env.KAIRO_LICENSE_PUBLIC_KEY.trim()
  }
  const releasePublicKeys = parsePublicKeyMap(env.KAIRO_RELEASE_PUBLIC_KEYS_JSON)
  if (!Object.keys(releasePublicKeys).length && env.KAIRO_RELEASE_PUBLIC_KEY?.trim()) {
    releasePublicKeys[(env.KAIRO_RELEASE_PUBLIC_KEY_ID || 'rel-v1').trim()] = env.KAIRO_RELEASE_PUBLIC_KEY.trim()
  }
  const channel = env.KAIRO_UPDATE_CHANNEL === 'beta' ? 'beta' : 'stable'
  return { enforced, serverUrl, licensePublicKeys, releasePublicKeys, channel }
}

export function normalizeLicenseKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const normalized = raw.trim().toUpperCase().replace(/\s+/g, '')
  return LICENSE_KEY_RE.test(normalized) ? normalized : null
}

export function maskLicenseKey(key: string): string {
  const parts = key.split('-')
  if (parts.length < 3) return '****'
  return `${parts[0]}-••••-••••-••••-${parts[parts.length - 1]}`
}

export function verifySignedEnvelope<T>(
  raw: unknown,
  expectedKind: EnvelopeKind,
  publicKeysByKid: Record<string, string>,
): { ok: true, kid: string, payload: T } | { ok: false, error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'INVALID_ENVELOPE' }
  }
  const env = raw as Partial<SignedEnvelope>
  if (
    env.format !== 'kairo-ed25519-v1' ||
    env.kind !== expectedKind ||
    typeof env.kid !== 'string' ||
    !env.kid.trim() ||
    typeof env.payload !== 'string' ||
    typeof env.signature !== 'string' ||
    !env.signature
  ) {
    return { ok: false, error: 'MALFORMED_ENVELOPE' }
  }
  const pubPem = publicKeysByKid[env.kid]
  if (!pubPem) return { ok: false, error: 'UNKNOWN_KEY_ID' }
  try {
    const sig = Buffer.from(env.signature, 'base64url')
    if (sig.byteLength !== 64) return { ok: false, error: 'INVALID_SIGNATURE_LENGTH' }
    const pubKey = createPublicKey(pubPem)
    const msg = Buffer.from(`${expectedKind}\n${env.kid}\n${env.payload}`, 'utf8')
    const valid = cryptoVerify(null, msg, pubKey, sig)
    if (!valid) return { ok: false, error: 'BAD_SIGNATURE' }
    const parsed = JSON.parse(env.payload) as T
    if (!parsed || typeof parsed !== 'object') return { ok: false, error: 'INVALID_PAYLOAD' }
    return { ok: true, kid: env.kid, payload: parsed }
  } catch {
    return { ok: false, error: 'VERIFY_FAILED' }
  }
}

function bindingKey(licenseKey: string, deviceId: string, machineHash: string): string {
  return `${licenseKey}:${deviceId}:${machineHash.toLowerCase()}`
}

function atomicWriteJson(filePath: string, data: unknown) {
  mkdirSync(dirname(filePath), { recursive: true })
  const temp = `${filePath}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    renameSync(temp, filePath)
  } finally {
    try { rmSync(temp, { force: true }) } catch {}
  }
}

function dpapiProtect(value: string, decrypt: boolean): string | null {
  if (process.platform !== 'win32' || process.env.KAIRO_SKIP_DPAPI === '1') return null
  try {
    const ps = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const script = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; " +
      '$b=[Convert]::FromBase64String([Console]::In.ReadToEnd()); ' +
      '[Console]::Write([Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::' +
      (decrypt ? 'Unprotect' : 'Protect') + '($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)))'
    const res = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 8000,
      input: decrypt ? value : Buffer.from(value, 'utf8').toString('base64'),
    })
    if (res.status !== 0 || !res.stdout?.trim()) return null
    return decrypt ? Buffer.from(res.stdout.trim(), 'base64').toString('utf8') : res.stdout.trim()
  } catch {
    return null
  }
}

function readOsMachineId(): string {
  if (process.platform === 'win32') {
    try {
      const regBin = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe')
      const out = execFileSync(
        regBin,
        ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
        { windowsHide: true, encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] },
      )
      const m = out.match(/MachineGuid\s+REG_SZ\s+([^\r\n]+)/i)
      if (m?.[1]?.trim()) return `win-guid:${m[1].trim().toLowerCase()}`
    } catch {}
  } else {
    for (const p of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
      try {
        if (existsSync(p)) {
          const val = readFileSync(p, 'utf8').trim()
          if (val) return `linux-id:${val.toLowerCase()}`
        }
      } catch {}
    }
  }
  return `fallback:${osPlatform()}:${osArch()}:${osHostname()}`
}

function loadOrCreateInstallSecret(dataDir: string): string {
  const keyFile = join(dataDir, 'data', 'device.key')
  const readExisting = (): string => {
    const raw = readFileSync(keyFile, 'utf8').trim()
    if (raw.startsWith('dpapi:')) {
      const plain = dpapiProtect(raw.slice(6), true)
      if (!plain || !/^[a-f0-9]{64}$/i.test(plain)) {
        throw new Error('无法解密本机设备密钥（Windows DPAPI 暂不可用），已保留原密钥未覆盖')
      }
      return plain.toLowerCase()
    }
    if (raw.startsWith('raw:')) {
      const plain = raw.slice(4).trim()
      if (/^[a-f0-9]{64}$/i.test(plain)) return plain.toLowerCase()
    }
    throw new Error('本机设备密钥文件格式损坏，已保留原文件未覆盖')
  }

  try {
    return readExisting()
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
  }

  // 仅在确认 ENOENT 时独占创建新安装密钥，避免临时 DPAPI/读取故障覆盖已有身份导致消耗新席位
  const secret = randomBytes(32).toString('hex')
  const protectedVal = dpapiProtect(secret, false)
  const stored = protectedVal ? `dpapi:${protectedVal}` : `raw:${secret}`
  mkdirSync(dirname(keyFile), { recursive: true })
  try {
    writeFileSync(keyFile, stored + '\n', { flag: 'wx', mode: 0o600 })
    return secret
  } catch (writeErr) {
    if ((writeErr as NodeJS.ErrnoException)?.code === 'EEXIST') {
      return readExisting()
    }
    throw new Error(`无法持久化本机设备密钥：${writeErr instanceof Error ? writeErr.message : String(writeErr)}`)
  }
}

export function computeMachineHash(dataDir: string): string {
  const osId = readOsMachineId()
  const installSecret = loadOrCreateInstallSecret(dataDir)
  return createHash('sha256')
    .update(`kairo-machine-v2:${osId}:${installSecret}`)
    .digest('hex')
}

export function describeRevocationReason(reason: string): string {
  switch (reason) {
    case 'replaced_by_self_transfer': return '本机授权已迁移至其他新电脑，原有授权已自动取消'
    case 'self_unbind': return '本机已主动解绑授权'
    case 'admin_unbind': return '管理员已解绑此设备授权'
    case 'license_revoked': return '该授权码已被吊销'
    case 'license_suspended': return '该授权码已被暂停使用'
    case 'superseded_device_epoch': return '本机已重新签发更新代次的授权证书'
    default: return '本机授权已失效，请重新激活或联系客服'
  }
}

export class LicenseManager {
  private readonly dataDir: string
  private readonly statePath: string
  private readonly config: LicenseConfig
  private readonly fetchImpl: typeof fetch
  private cachedMachineHash?: string
  private machineHashError?: string
  private readonly deviceName: string
  private readonly metaGet?: (key: string) => string | undefined
  private readonly metaSet?: (key: string, value: string) => void
  private readonly onChange?: (status: LicensePublicStatus) => void
  private readonly onRevoked?: (reason: string) => void
  private state: StoredLicenseState
  private pendingOpKeys = new Map<string, string>()

  constructor(opts: LicenseManagerOptions) {
    this.dataDir = opts.dataDir
    this.statePath = join(opts.dataDir, 'data', 'license-state.json')
    this.config = opts.config
    this.fetchImpl = opts.fetchImpl ?? fetch
    this.cachedMachineHash = opts.machineHash ? opts.machineHash.toLowerCase() : undefined
    this.deviceName = (opts.deviceName || osHostname() || 'Kairo-PC').replace(/[\r\n\t\x00-\x1f]/g, ' ').trim().slice(0, 64) || 'Kairo-PC'
    this.metaGet = opts.metaGet
    this.metaSet = opts.metaSet
    this.onChange = opts.onChange
    this.onRevoked = opts.onRevoked
    this.state = this.loadState()
  }

  getConfig(): LicenseConfig { return this.config }
  getServerUrl(): string { return this.config.serverUrl }
  getReleasePublicKeys(): Readonly<Record<string, string>> { return { ...this.config.releasePublicKeys } }
  getMachineHash(): string {
    if (!this.cachedMachineHash) {
      this.cachedMachineHash = computeMachineHash(this.dataDir).toLowerCase()
      this.machineHashError = undefined
    }
    return this.cachedMachineHash
  }
  getDeviceName(): string { return this.deviceName }
  isEnforced(): boolean { return this.config.enforced }
  getCertificateEnvelope(): SignedEnvelope | undefined { return this.state.certificate }

  private loadState(): StoredLicenseState {
    const empty: StoredLicenseState = { highestRevokedEpoch: {}, revokedLicenses: {} }
    let fileState: Partial<StoredLicenseState> = {}
    if (existsSync(this.statePath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.statePath, 'utf8')) as Partial<StoredLicenseState>
        if (parsed && typeof parsed === 'object') fileState = parsed
      } catch {}
    }
    // 合并 SQLite meta 中持久化的吊销账本，防止单删文件复活旧证书
    let metaRev: Partial<Pick<StoredLicenseState, 'highestRevokedEpoch' | 'revokedLicenses'>> = {}
    try {
      const rawMeta = this.metaGet?.(META_REVOCATIONS_KEY)
      if (rawMeta) {
        const parsed = JSON.parse(rawMeta) as typeof metaRev
        if (parsed && typeof parsed === 'object') metaRev = parsed
      }
    } catch {}

    const mergedHighest: Record<string, number> = { ...(fileState.highestRevokedEpoch ?? {}) }
    for (const [k, epoch] of Object.entries(metaRev.highestRevokedEpoch ?? {})) {
      if (typeof epoch === 'number' && Number.isSafeInteger(epoch)) {
        mergedHighest[k] = Math.max(mergedHighest[k] ?? 0, epoch)
      }
    }
    const mergedRevokedLicenses: StoredLicenseState['revokedLicenses'] = { ...(fileState.revokedLicenses ?? {}) }
    for (const [k, rec] of Object.entries(metaRev.revokedLicenses ?? {})) {
      if (rec && typeof rec.revokedAt === 'number' && rec.receipt) {
        const existing = mergedRevokedLicenses[k]
        if (!existing || rec.revokedAt >= existing.revokedAt) {
          mergedRevokedLicenses[k] = rec
        }
      }
    }
    return {
      ...empty,
      certificate: fileState.certificate,
      highestRevokedEpoch: mergedHighest,
      revokedLicenses: mergedRevokedLicenses,
      lastCheckedAt: fileState.lastCheckedAt,
      lastCheckStatus: fileState.lastCheckStatus,
      lastRevokedReason: fileState.lastRevokedReason,
      activeSeats: fileState.activeSeats,
      quota: fileState.quota,
    }
  }

  private persistState(): { fileOk: boolean, metaOk: boolean } {
    let fileOk = false
    let metaOk = false
    try {
      atomicWriteJson(this.statePath, this.state)
      fileOk = true
    } catch {}
    try {
      if (this.metaSet) {
        this.metaSet(
          META_REVOCATIONS_KEY,
          JSON.stringify({
            highestRevokedEpoch: this.state.highestRevokedEpoch,
            revokedLicenses: this.state.revokedLicenses,
          }),
        )
        metaOk = true
      }
    } catch {}
    return { fileOk, metaOk }
  }

  private getOrCreateOpKey(scope: string): string {
    const existing = this.pendingOpKeys.get(scope)
    if (existing) return existing
    const fresh = randomUUID()
    this.pendingOpKeys.set(scope, fresh)
    return fresh
  }

  private evaluateLocalCert(): { valid: true, cert: LicenseCertPayload } | { valid: false, status: LicensePublicStatus['status'], detail: string } {
    if (!this.config.enforced) {
      return { valid: false, status: 'dev', detail: '本地开发模式（未启用商业授权限制）' }
    }
    if (!Object.keys(this.config.licensePublicKeys).length) {
      return { valid: false, status: 'misconfigured', detail: '授权验签公钥未配置，已拒绝启动以防降级绕过' }
    }
    let localMachineHash: string
    try {
      localMachineHash = this.getMachineHash()
    } catch (err) {
      this.machineHashError = err instanceof Error ? err.message : '无法读取本机设备指纹'
      return { valid: false, status: 'invalid', detail: this.machineHashError }
    }
    if (!this.state.certificate) {
      if (this.state.lastCheckStatus === 'revoked') {
        return {
          valid: false,
          status: 'revoked',
          detail: describeRevocationReason(this.state.lastRevokedReason || ''),
        }
      }
      return { valid: false, status: 'unactivated', detail: '请输入授权码激活本机（联网验证一次，之后可离线长期使用）' }
    }
    const verified = verifySignedEnvelope<LicenseCertPayload>(
      this.state.certificate,
      'license',
      this.config.licensePublicKeys,
    )
    if (!verified.ok) {
      return { valid: false, status: 'invalid', detail: `本地授权证书校验失败（${verified.error}），请重新激活` }
    }
    const cert = verified.payload
    const key = normalizeLicenseKey(cert.licenseKey)
    if (
      !key ||
      typeof cert.deviceId !== 'string' ||
      !cert.deviceId ||
      typeof cert.machineHash !== 'string' ||
      cert.machineHash.toLowerCase() !== localMachineHash ||
      typeof cert.deviceEpoch !== 'number' ||
      !Number.isSafeInteger(cert.deviceEpoch) ||
      cert.deviceEpoch < 1
    ) {
      return { valid: false, status: 'invalid', detail: '本地授权证书与当前电脑不匹配，请在本机重新激活' }
    }
    // 检查整码吊销回执（仅拒绝早于或等于吊销时间的旧证，重恢复后新签发的证书 issuedAt 更大可正常使用）
    const licRev = this.state.revokedLicenses[key]
    if (licRev) {
      const revCheck = verifySignedEnvelope<RevocationReceiptPayload>(licRev.receipt, 'revocation', this.config.licensePublicKeys)
      if (revCheck.ok && revCheck.payload.licenseKey === key && revCheck.payload.scope === 'license' && cert.issuedAt <= licRev.revokedAt) {
        return { valid: false, status: 'revoked', detail: describeRevocationReason(licRev.reason) }
      }
    }
    // 检查单设备最高已吊销代次（防止旧代次证书复活，同时允许新代次重新激活）
    const bKey = bindingKey(key, cert.deviceId, localMachineHash)
    const highestRevoked = this.state.highestRevokedEpoch[bKey] ?? 0
    if (cert.deviceEpoch <= highestRevoked) {
      return {
        valid: false,
        status: 'revoked',
        detail: describeRevocationReason(this.state.lastRevokedReason || 'replaced_by_self_transfer'),
      }
    }
    return { valid: true, cert: { ...cert, licenseKey: key, machineHash: localMachineHash } }
  }

  isLicensed(): boolean {
    if (!this.config.enforced) return true
    return this.evaluateLocalCert().valid
  }

  publicStatus(): LicensePublicStatus {
    const serverConfigured = Boolean(this.config.serverUrl)
    if (!this.config.enforced) {
      return {
        enforced: false,
        licensed: true,
        status: 'dev',
        serverConfigured,
        deviceName: this.deviceName,
        detail: '本地开发模式（无授权门禁）',
      }
    }
    const evalRes = this.evaluateLocalCert()
    if (!evalRes.valid) {
      return {
        enforced: true,
        licensed: false,
        status: evalRes.status,
        serverConfigured,
        deviceName: this.deviceName,
        lastCheckedAt: this.state.lastCheckedAt,
        lastCheckStatus: this.state.lastCheckStatus,
        quota: this.state.quota,
        detail: evalRes.detail,
      }
    }
    const cert = evalRes.cert
    return {
      enforced: true,
      licensed: true,
      status: 'active',
      serverConfigured,
      maskedKey: maskLicenseKey(cert.licenseKey),
      customerName: cert.customerName || undefined,
      plan: cert.plan,
      deviceId: cert.deviceId,
      deviceName: this.deviceName,
      deviceEpoch: cert.deviceEpoch,
      maxDevices: cert.maxDevices,
      activeSeats: this.state.activeSeats,
      issuedAt: cert.issuedAt,
      lastCheckedAt: this.state.lastCheckedAt,
      lastCheckStatus: this.state.lastCheckStatus,
      quota: this.state.quota,
      detail: `已永久授权（本机离线可用 · 最多 ${cert.maxDevices} 台电脑）`,
    }
  }

  /**
   * 校验并落盘来自服务端的 Ed25519 签名吊销回执。
   * 绝不信任未验签的 HTTP 403；验证通过后立即在内存中撤权并停用后台服务，随后双路独立持久化吊销账本。
   */
  applySignedRevocation(envelope: unknown): boolean {
    if (!this.config.enforced || !Object.keys(this.config.licensePublicKeys).length) return false
    const verified = verifySignedEnvelope<RevocationReceiptPayload>(
      envelope,
      'revocation',
      this.config.licensePublicKeys,
    )
    if (!verified.ok) return false
    const rec = verified.payload
    const key = normalizeLicenseKey(rec.licenseKey)
    if (!key) return false

    let localMachineHash: string
    try { localMachineHash = this.getMachineHash() } catch { return false }

    const currentEval = this.evaluateLocalCert()
    const currentCert = currentEval.valid ? currentEval.cert : undefined

    if (rec.scope === 'license') {
      if (currentCert && currentCert.licenseKey !== key) return false
      if (currentCert && currentCert.issuedAt > rec.revokedAt) return false
      const existing = this.state.revokedLicenses[key]
      if (!existing || rec.revokedAt >= existing.revokedAt) {
        this.state.revokedLicenses[key] = {
          revokedAt: rec.revokedAt,
          reason: rec.reason || 'license_revoked',
          receipt: envelope as SignedEnvelope,
        }
      }
    } else {
      if (rec.machineHash?.toLowerCase() !== localMachineHash) return false
      if (!rec.deviceId || !Number.isSafeInteger(rec.deviceEpoch) || rec.deviceEpoch < 1) return false
      if (currentCert && (currentCert.licenseKey !== key || currentCert.deviceId !== rec.deviceId || rec.deviceEpoch < currentCert.deviceEpoch)) {
        return false
      }
      const bKey = bindingKey(key, rec.deviceId, localMachineHash)
      this.state.highestRevokedEpoch[bKey] = Math.max(this.state.highestRevokedEpoch[bKey] ?? 0, rec.deviceEpoch)
    }

    const wasLicensed = Boolean(currentCert)
    this.state.certificate = undefined
    this.state.lastCheckedAt = Date.now()
    this.state.lastCheckStatus = 'revoked'
    this.state.lastRevokedReason = rec.reason || 'device_revoked'
    // 优先立即暂停内存态后台服务，绝不因磁盘写入异常而继续放行已吊销设备
    if (wasLicensed) {
      try { this.onRevoked?.(describeRevocationReason(this.state.lastRevokedReason)) } catch {}
    }
    this.persistState()
    const status = this.publicStatus()
    try { this.onChange?.(status) } catch {}
    return true
  }

  async activate(rawLicenseKey: string, replaceDeviceId?: string): Promise<ActivateResult> {
    if (!this.config.serverUrl) {
      return { ok: false, code: 'SERVER_UNCONFIGURED', error: '未配置授权服务器地址', status: this.publicStatus() }
    }
    if (!Object.keys(this.config.licensePublicKeys).length) {
      return { ok: false, code: 'KEYS_UNCONFIGURED', error: '缺少授权验签公钥配置', status: this.publicStatus() }
    }
    const licenseKey = normalizeLicenseKey(rawLicenseKey)
    if (!licenseKey) {
      return {
        ok: false,
        code: 'INVALID_LICENSE_KEY',
        error: '授权码格式有误，请检查（示例：KAIRO-XXXX-XXXX-XXXX-XXXX）',
        status: this.publicStatus(),
      }
    }
    let localMachineHash: string
    try {
      localMachineHash = this.getMachineHash()
    } catch (err) {
      return {
        ok: false,
        code: 'MACHINE_ID_ERROR',
        error: err instanceof Error ? err.message : '无法读取本机设备指纹',
        status: this.publicStatus(),
      }
    }
    const opScope = replaceDeviceId ? `transfer:${licenseKey}:${replaceDeviceId}` : ''
    const idempotencyKey = opScope ? this.getOrCreateOpKey(opScope) : undefined
    let res: Response
    try {
      res = await this.fetchImpl(`${this.config.serverUrl}/api/v1/license/activate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          licenseKey,
          machineHash: localMachineHash,
          deviceName: this.deviceName,
          ...(replaceDeviceId ? { replaceDeviceId, idempotencyKey } : {}),
        }),
        signal: AbortSignal.timeout(15_000),
      })
    } catch {
      return {
        ok: false,
        code: 'NETWORK_ERROR',
        error: '无法连接授权服务器，请检查本机网络连接后重试',
        status: this.publicStatus(),
      }
    }
    if (opScope && res.status < 500) this.pendingOpKeys.delete(opScope)
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== 'object') {
      return { ok: false, code: 'BAD_RESPONSE', error: '授权服务器返回格式异常', status: this.publicStatus() }
    }
    if (!res.ok || body.ok !== true) {
      return {
        ok: false,
        code: typeof body.code === 'string' ? body.code : `HTTP_${res.status}`,
        error: typeof body.error === 'string' ? body.error : '激活失败，请稍后重试',
        maxDevices: typeof body.maxDevices === 'number' ? body.maxDevices : undefined,
        activeDevices: Array.isArray(body.activeDevices) ? (body.activeDevices as ActiveDeviceChoice[]) : undefined,
        quota: body.quota && typeof body.quota === 'object' ? (body.quota as TransferQuotaInfo) : undefined,
        status: this.publicStatus(),
      }
    }

    const verified = verifySignedEnvelope<LicenseCertPayload>(
      body.certificate,
      'license',
      this.config.licensePublicKeys,
    )
    if (!verified.ok) {
      return {
        ok: false,
        code: verified.error,
        error: `服务端返回的授权证书验签失败（${verified.error}）`,
        status: this.publicStatus(),
      }
    }
    const signedKey = normalizeLicenseKey(verified.payload.licenseKey)
    if (signedKey !== licenseKey) {
      return {
        ok: false,
        code: 'LICENSE_KEY_MISMATCH',
        error: '服务端返回的授权证书与输入的授权码不一致',
        status: this.publicStatus(),
      }
    }
    if (verified.payload.machineHash?.toLowerCase() !== localMachineHash) {
      return {
        ok: false,
        code: 'MACHINE_MISMATCH',
        error: '授权证书机器指纹不匹配，请重试',
        status: this.publicStatus(),
      }
    }
    const bKey = bindingKey(licenseKey, verified.payload.deviceId, localMachineHash)
    if (verified.payload.deviceEpoch <= (this.state.highestRevokedEpoch[bKey] ?? 0)) {
      return {
        ok: false,
        code: 'STALE_EPOCH',
        error: '服务端返回的证书代次过期，请重试',
        status: this.publicStatus(),
      }
    }

    const nextState: StoredLicenseState = {
      ...this.state,
      certificate: body.certificate as SignedEnvelope,
      lastCheckedAt: Date.now(),
      lastCheckStatus: 'valid',
      lastRevokedReason: undefined,
      activeSeats: Array.isArray(body.activeDevices) ? body.activeDevices.length : 1,
      quota: body.quota && typeof body.quota === 'object' ? (body.quota as TransferQuotaInfo) : this.state.quota,
    }
    const prevState = this.state
    this.state = nextState
    const localCheck = this.evaluateLocalCert()
    if (this.config.enforced && !localCheck.valid) {
      this.state = prevState
      return {
        ok: false,
        code: 'LOCAL_VERIFY_FAILED',
        error: localCheck.detail,
        status: this.publicStatus(),
      }
    }

    const saved = this.persistState()
    if (!saved.fileOk) {
      // 持久化失败时必须回滚内存态，防止门禁误开且后续重试跳过后台初始化
      this.state = prevState
      return {
        ok: false,
        code: 'PERSIST_FAILED',
        error: '授权证书写入本地磁盘失败，请检查数据目录权限后重试',
        status: this.publicStatus(),
      }
    }
    const status = this.publicStatus()
    this.onChange?.(status)
    return {
      ok: true,
      mode: typeof body.mode === 'string' ? body.mode : 'activated',
      maxDevices: typeof body.maxDevices === 'number' ? body.maxDevices : verified.payload.maxDevices,
      activeDevices: Array.isArray(body.activeDevices) ? (body.activeDevices as ActiveDeviceChoice[]) : undefined,
      quota: this.state.quota,
      status,
    }
  }

  /**
   * 静默在线核验：严格 Fail-Open！
   * 断网/超时/5xx 绝不吊销本地证书；仅在收到合法 Ed25519 签名吊销回执时才锁定。
   */
  async checkOnline(): Promise<{ ok: boolean, outcome: 'skipped' | 'valid' | 'revoked' | 'offline', status: LicensePublicStatus }> {
    if (!this.config.enforced || !this.config.serverUrl || !this.state.certificate || !this.isLicensed()) {
      return { ok: true, outcome: 'skipped', status: this.publicStatus() }
    }
    let localMachineHash: string
    try { localMachineHash = this.getMachineHash() } catch { return { ok: true, outcome: 'skipped', status: this.publicStatus() } }
    let res: Response
    try {
      res = await this.fetchImpl(`${this.config.serverUrl}/api/v1/license/check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          certificate: this.state.certificate,
          machineHash: localMachineHash,
        }),
        signal: AbortSignal.timeout(10_000),
      })
    } catch {
      this.state.lastCheckedAt = Date.now()
      this.state.lastCheckStatus = 'offline'
      this.persistState()
      return { ok: true, outcome: 'offline', status: this.publicStatus() }
    }
    if (res.status >= 500) {
      this.state.lastCheckedAt = Date.now()
      this.state.lastCheckStatus = 'offline'
      this.persistState()
      return { ok: true, outcome: 'offline', status: this.publicStatus() }
    }
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null
    if (!body) {
      return { ok: true, outcome: 'offline', status: this.publicStatus() }
    }
    if (body.revocation) {
      const revoked = this.applySignedRevocation(body.revocation)
      if (revoked) {
        return { ok: false, outcome: 'revoked', status: this.publicStatus() }
      }
    }
    if (res.ok && body.status === 'valid') {
      this.state.lastCheckedAt = Date.now()
      this.state.lastCheckStatus = 'valid'
      if (typeof body.activeCount === 'number') this.state.activeSeats = body.activeCount
      if (body.quota && typeof body.quota === 'object') this.state.quota = body.quota as TransferQuotaInfo
      this.persistState()
      const status = this.publicStatus()
      this.onChange?.(status)
      return { ok: true, outcome: 'valid', status }
    }
    return { ok: true, outcome: 'offline', status: this.publicStatus() }
  }

  async selfUnbind(): Promise<{ ok: boolean, code?: string, error?: string, quota?: TransferQuotaInfo, status: LicensePublicStatus }> {
    if (!this.config.enforced) {
      return { ok: false, code: 'DEV_MODE', error: '本地开发模式无需解绑', status: this.publicStatus() }
    }
    const evalRes = this.evaluateLocalCert()
    if (!this.config.serverUrl || !this.state.certificate || !evalRes.valid) {
      return { ok: false, code: 'NOT_ACTIVATED', error: '本机当前没有有效授权', status: this.publicStatus() }
    }
    const localMachineHash = evalRes.cert.machineHash
    const opScope = `unbind:${evalRes.cert.licenseKey}:${evalRes.cert.deviceId}:${evalRes.cert.deviceEpoch}`
    const idempotencyKey = this.getOrCreateOpKey(opScope)
    let res: Response
    try {
      res = await this.fetchImpl(`${this.config.serverUrl}/api/v1/license/unbind`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          certificate: this.state.certificate,
          machineHash: localMachineHash,
          idempotencyKey,
        }),
        signal: AbortSignal.timeout(15_000),
      })
    } catch {
      return { ok: false, code: 'NETWORK_ERROR', error: '解绑需要联网通知授权服务器以释放席位，请检查网络后重试', status: this.publicStatus() }
    }
    if (res.status < 500) this.pendingOpKeys.delete(opScope)
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null
    if (!body) return { ok: false, code: 'BAD_RESPONSE', error: '服务器返回异常', status: this.publicStatus() }
    const revokedLocally = body.revocation ? this.applySignedRevocation(body.revocation) : false
    if (!res.ok || body.ok !== true) {
      return {
        ok: false,
        code: typeof body.code === 'string' ? body.code : `HTTP_${res.status}`,
        error: typeof body.error === 'string' ? body.error : '解绑失败',
        quota: body.quota && typeof body.quota === 'object' ? (body.quota as TransferQuotaInfo) : undefined,
        status: this.publicStatus(),
      }
    }
    if (!revokedLocally) {
      return {
        ok: false,
        code: 'MISSING_REVOCATION_RECEIPT',
        error: '服务端未返回合法的签名解绑回执，本地授权状态未确认释放，请稍后重试',
        status: this.publicStatus(),
      }
    }
    if (body.quota && typeof body.quota === 'object') {
      this.state.quota = body.quota as TransferQuotaInfo
      this.persistState()
    }
    return { ok: true, quota: this.state.quota, status: this.publicStatus() }
  }
}
