import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { verifySignedEnvelope } from './license.ts'
import { compareSemver, SEMVER_RE } from './updater.ts'
import { parseStructuredYamlPrompt } from './yaml-prompt.ts'
import { check, HttpError } from './web/http.ts'
import { loadFeishuMcpUpdate, type FeishuMcpPlugin } from './extensions/feishu-mcp-loader.ts'
import type { ExtensionHost, PreinstalledMcp } from './extensions/host.ts'
import type { Store } from './store.ts'

const api = '/api/v1/catalog'
const feishu = 'feishu-mcp'
const proofKey = 'catalog:manifest:' + feishu
const skillLimits = { maxRawBytes: 32 * 1024, maxBodyChars: 8000 }
const maxPluginBytes = 8 * 1024 * 1024
const idSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{1,48}$/)
const version = z.string().regex(SEMVER_RE).refine(value => {
  const parts = value.split('+')[0].replace('-', '.').split('.')
  return parts.every(part => !/^0\d+$/.test(part) && (!/^\d+$/.test(part) || Number.isSafeInteger(+part)))
})
const itemSchema = z.object({
  id: idSchema, kind: z.enum(['skill', 'mcp']), name: z.string().trim().min(1).max(80).regex(/^[^\r\n\0]+$/), version,
  minKairoVersion: version, description: z.string().max(240), category: z.string().optional(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/), sizeBytes: z.number().int().positive(), downloadPath: z.string(),
})
export type OfficialCatalogItem = z.infer<typeof itemSchema>
const manifestSchema = z.object({
  schemaVersion: z.literal(1), updatedAt: z.number().int().nonnegative(),
  items: z.array(itemSchema.refine(i => i.downloadPath === api + '/download/' + i.id + '/' + i.version)).max(100),
}).refine(m => new Set(m.items.map(i => i.id)).size === m.items.length)
const envelopeSchema = z.object({
  format: z.literal('kairo-ed25519-v1'), kind: z.literal('catalog'), kid: z.string().min(1),
  payload: z.string(), signature: z.string().min(1),
})
const installedSchema = itemSchema.pick({ id: true, kind: true, name: true, version: true, sha256: true })
  .extend({ installedAt: z.number().int(), filePath: z.string() })
type Installed = z.infer<typeof installedSchema>
type Manifest = z.infer<typeof manifestSchema> & { envelope: z.infer<typeof envelopeSchema>, verified: boolean }

interface Options {
  store: Store
  host: ExtensionHost
  connection: Omit<PreinstalledMcp, 'plugin'>
  bundled: FeishuMcpPlugin | null
  currentVersion: string
  serverUrl: string
  publicKeys: Readonly<Record<string, string>>
  fetchImpl?: typeof fetch
}

// 路径只由校验过的 ID 和版本生成，不信任 installed.json 内的 filePath 或目录联接。
function catalogPath(base: string, ...parts: string[]) {
  let path = base
  for (const part of ['catalog', ...parts]) {
    path = join(path, part)
    check(!lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink(), '官方市场目录不支持符号链接')
  }
  return path
}

function itemPath(base: string, item: Pick<Installed, 'id' | 'version' | 'kind'>) {
  return item.kind === 'skill' ? catalogPath(base, 'skills', item.id + '.yaml')
    : catalogPath(base, 'plugins', item.id, item.version, 'index.mjs')
}

export function readInstalled(base: string): Record<string, Installed> {
  const path = catalogPath(base, 'installed.json')
  const items: Record<string, Installed> = Object.create(null)
  if (!existsSync(path)) return items
  const parsed = z.record(idSchema, installedSchema).safeParse(JSON.parse(readFileSync(path, 'utf8')).items)
  check(parsed.success, '官方市场安装记录异常')
  for (const [id, record] of Object.entries(parsed.data)) {
    check(id === record.id, '官方市场安装记录异常')
    items[id] = { ...record, filePath: itemPath(base, record) }
  }
  return items
}

function writeAtomic(path: string, data: string | Buffer) {
  mkdirSync(dirname(path), { recursive: true })
  const temp = path + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temp, data, { flag: 'wx' })
    renameSync(temp, path)
  } finally { rmSync(temp, { force: true }) }
}

function checkHash(data: Buffer, sha256: string) {
  check(createHash('sha256').update(data).digest('hex') === sha256, '文件 SHA-256 校验失败')
}

function decodeText(bytes: Buffer) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
  catch { throw new HttpError(400, '官方市场文件不是有效的 UTF-8 文本') }
}

function parseJson(text: string) {
  try { return JSON.parse(text) }
  catch { throw new HttpError(400, '官方市场清单格式错误') }
}

export function parseOfficialSkill(bytes: Buffer, sha256: string) {
  checkHash(bytes, sha256)
  check(bytes.length <= skillLimits.maxRawBytes, '技能文件超过 32 KiB')
  return parseStructuredYamlPrompt(decodeText(bytes), skillLimits)
}

function removeFile(record: Installed) {
  rmSync(record.filePath, { force: true })
  if (record.kind === 'mcp') {
    try { rmdirSync(dirname(record.filePath)) } catch { /* 只清理空版本目录 */ }
  }
}

export class OfficialCatalog {
  private readonly opts: Options
  private readonly base: string
  private cache?: { expires: number, pending: Promise<Manifest> }
  private changing = false
  private activeVersion?: string

  constructor(opts: Options) {
    this.opts = opts
    this.base = opts.store.baseDir
  }

  private parseManifest(raw: unknown): Manifest {
    const result = envelopeSchema.safeParse(raw)
    check(result.success, '官方市场清单格式错误')
    const envelope = result.data
    const keys = this.opts.publicKeys
    const signed = Object.keys(keys).length ? verifySignedEnvelope(envelope, 'catalog', keys) : null
    if (signed) {
      check(signed.ok && Buffer.from(envelope.signature, 'base64url').toString('base64url') === envelope.signature,
        '官方市场签名验证失败，请检查发布公钥')
    }
    // 仅在源码模式未配置公钥时，允许从未验证的清单导入纯文本技能。
    const manifest = manifestSchema.safeParse(signed ? signed.payload : parseJson(envelope.payload))
    check(manifest.success, '官方市场清单格式错误')
    return { ...manifest.data, envelope, verified: signed?.ok === true }
  }

  private async request(path: string, limit: number) {
    const fetchImpl = this.opts.fetchImpl ?? fetch
    try {
      const res = await fetchImpl(this.opts.serverUrl + path, { redirect: 'error', signal: AbortSignal.timeout(20_000) })
      if (!res.ok || !res.body) throw new HttpError(502, '官方市场请求失败，请稍后重试')
      const chunks: Uint8Array[] = []
      let size = 0
      for await (const chunk of res.body) {
        size += chunk.length
        check(size <= limit, '官方市场文件大小超出限制')
        chunks.push(chunk)
      }
      return Buffer.concat(chunks)
    } catch (err) {
      if (err instanceof HttpError) throw err
      throw new HttpError(502, '无法连接官方市场，请检查网络后重试')
    }
  }

  private manifest(refresh = false) {
    if (!refresh && this.cache && Date.now() < this.cache.expires) return this.cache.pending
    const pending = this.request(api, 2 * 1024 * 1024).then(bytes => {
      const data = parseJson(decodeText(bytes))
      check(data?.ok === true, '官方市场清单不可用')
      return this.parseManifest(data.manifest)
    }).catch(err => {
      if (this.cache?.pending === pending) this.cache = undefined
      throw err
    })
    this.cache = { expires: Date.now() + 60_000, pending }
    return pending
  }

  private status(item: OfficialCatalogItem, local?: Installed) {
    const isFeishu = item.kind === 'mcp' && item.id === feishu
    const bundledVersion = isFeishu ? this.opts.bundled?.version : undefined
    const installedVersion = isFeishu ? this.activeVersion ?? bundledVersion : local?.version
    const hasUpdate = !!installedVersion && compareSemver(item.version, installedVersion) > 0
    const blockedReason = item.kind !== 'mcp' || (installedVersion && !hasUpdate) ? undefined
      : !isFeishu ? '暂不支持' : !Object.keys(this.opts.publicKeys).length ? '缺少发布公钥' : undefined
    return {
      ...item, bundledVersion, installedVersion, installed: !!installedVersion, downloaded: !!local,
      hasUpdate, blockedReason,
      compatible: compareSemver(this.opts.currentVersion, item.minKairoVersion) >= 0,
    }
  }

  async list(refresh = false) {
    const { items, updatedAt, verified } = await this.manifest(refresh)
    const local = readInstalled(this.base)
    return { ok: true, updatedAt, verified, items: items.map(item => this.status(item, local[item.id])) }
  }

  private async loadPlugin(manifest: Manifest, item: OfficialCatalogItem, bytes: Buffer) {
    check(manifest.verified, '未配置发布公钥，无法安装 MCP 插件')
    check(item.id === feishu && item.kind === 'mcp', '当前版本暂不支持此 MCP 插件')
    check(this.status(item).compatible, '需升级 Kairo')
    checkHash(bytes, item.sha256)
    check(bytes.length === item.sizeBytes && bytes.length <= maxPluginBytes, '插件大小校验失败')
    const plugin = await loadFeishuMcpUpdate(itemPath(this.base, item), item.version, bytes, this.opts.bundled?.version)
      .catch(() => null)
    check(plugin, '飞书 MCP 版本或接口不兼容')
    return plugin
  }

  private switchPlugin(plugin?: FeishuMcpPlugin) {
    this.activeVersion = plugin?.version
    const current = plugin ?? this.opts.bundled
    this.opts.host.reloadFeishuMcp(current ? { ...this.opts.connection, plugin: current } : undefined)
  }

  async restoreFeishuMcp() {
    // 启动不联网。安装记录只能定位文件，授权执行必须重新核验原始签名清单。
    try {
      const local = readInstalled(this.base)[feishu]
      if (!local || local.kind !== 'mcp') return
      const manifest = this.parseManifest(JSON.parse(this.opts.store.getMeta(proofKey) || 'null'))
      const item = manifest.items.find(i => i.id === feishu && i.version === local.version && i.sha256 === local.sha256)
      if (!manifest.verified || !item || item.sizeBytes > maxPluginBytes || lstatSync(local.filePath).size !== item.sizeBytes) return
      this.switchPlugin(await this.loadPlugin(manifest, item, readFileSync(local.filePath)))
    } catch { /* 缺失、签名失效、篡改或不兼容时保留内置版 */ }
  }

  async install(owner: string, id: string) {
    check(!this.changing, '有其他市场操作正在进行，请稍后重试')
    this.changing = true
    try {
      const manifest = await this.manifest()
      const item = manifest.items.find(i => i.id === id)
      check(item, '未找到该官方扩展')
      const items = readInstalled(this.base)
      const previous = items[id]
      const status = this.status(item, previous)
      check(status.compatible, '需升级 Kairo 至 ' + item.minKairoVersion + ' 或更高版本')
      check(!previous || previous.kind === item.kind, '扩展类型已变化，请先卸载')
      if (item.kind === 'mcp') {
        check(manifest.verified, '未配置发布公钥，无法安装 MCP 插件')
        check(id === feishu, '当前版本暂不支持此 MCP 插件')
      }
      check(!status.installed || status.hasUpdate, '已安装当前或更高版本')
      const limit = item.kind === 'skill' ? skillLimits.maxRawBytes : maxPluginBytes
      check(item.sizeBytes <= limit, '扩展文件过大')
      const bytes = await this.request(item.downloadPath, limit)
      let plugin: FeishuMcpPlugin | undefined
      if (item.kind === 'skill') {
        parseOfficialSkill(bytes, item.sha256)
        check(bytes.length === item.sizeBytes, '文件大小校验失败')
      } else plugin = await this.loadPlugin(manifest, item, bytes)

      const { kind, name, version, sha256 } = item
      const filePath = itemPath(this.base, item)
      check(!existsSync(filePath) || previous?.filePath === filePath,
        '目标文件已存在。源码开发请将 KAIRO_DATA_DIR 指向独立数据目录')
      const index = catalogPath(this.base, 'installed.json')
      const oldBytes = previous?.filePath === filePath && existsSync(filePath) ? readFileSync(filePath) : undefined
      const oldProof = plugin && this.opts.store.getMeta(proofKey)
      const record = { id, kind, name, version, sha256, installedAt: Date.now(), filePath }
      writeAtomic(filePath, bytes)
      try {
        if (plugin) this.opts.store.setMeta(proofKey, JSON.stringify(manifest.envelope))
        writeAtomic(index, JSON.stringify({ items: { ...items, [id]: record } }))
        if (plugin) this.switchPlugin(plugin)
        else this.opts.host.catalog.reloadOfficialSkill(owner, id, previous ? 'update' : 'install')
      } catch (err) {
        if (oldBytes) writeAtomic(filePath, oldBytes)
        else removeFile(record)
        if (plugin) this.opts.store.setMeta(proofKey, oldProof ?? '')
        writeAtomic(index, JSON.stringify({ items }))
        throw err
      }
      if (previous && previous.filePath !== filePath) removeFile(previous)
      return this.status(item, record)
    } finally { this.changing = false }
  }

  uninstall(owner: string, id: string) {
    check(!this.changing, '有其他市场操作正在进行，请稍后重试')
    const items = readInstalled(this.base)
    const record = items[id]
    check(record, '未安装下载版扩展')
    delete items[id]
    const index = catalogPath(this.base, 'installed.json')
    writeAtomic(index, JSON.stringify({ items }))
    try { removeFile(record) } catch (err) {
      writeAtomic(index, JSON.stringify({ items: { ...items, [id]: record } }))
      throw err
    }
    if (record.kind === 'skill') this.opts.host.catalog.reloadOfficialSkill(owner, id, 'uninstall')
    else if (id === feishu) {
      this.opts.store.setMeta(proofKey, '')
      this.switchPlugin()
    }
  }
}
