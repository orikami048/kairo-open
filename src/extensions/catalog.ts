import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { parse } from 'smol-toml'
import { z } from 'zod'
import { ENGINES } from '../codex.ts'
import type { Engine } from '../codex.ts'
import { LOCAL_BOSS_ID, type Store } from '../store.ts'
import { parseOfficialSkill, readInstalled } from '../official-catalog.ts'
import { legacyBossSkillKey } from './boss-skills.ts'
import { FEISHU_MCP_PLUGIN_ID, type FeishuMcpAccount, type FeishuMcpPlugin } from './feishu-mcp-loader.ts'
import { check } from '../web/http.ts'
import {
  BOSS_COLLABORATION_DESCRIPTION,
  BOSS_COLLABORATION_ID,
  BOSS_COLLABORATION_NAME,
  DEFAULT_BOSS_COLLABORATION_YAML,
  validateBossCollaborationYaml,
} from './builtin-templates.ts'

export interface Selection { skills: string[], mcp: string[] }
export interface ExtensionPaths { codex: string, skills: string[] }
export type SkillOrigin = 'chat' | 'import' | 'local' | 'official'
export type ExtensionGroup = 'my' | 'local' | 'mcp'

const envKey = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
const label = z.string().trim().min(1).max(80).regex(/^[\p{L}\p{N}_. ()（）·-]+$/u)
const command = z.string().trim().min(1).max(1024).regex(/^[^\0\r\n]+$/)
const serverSchema = z.object({
  command: command.optional(), args: z.array(z.string().max(4096)).max(100).optional(),
  cwd: command.optional(), env_vars: z.array(envKey).optional(),
  env: z.record(envKey, z.string()).optional(),
  url: z.string().max(2048).optional(), bearer_token_env_var: envKey.optional(),
  http_headers: z.record(z.string(), z.string()).optional(),
  env_http_headers: z.record(z.string(), envKey).optional(),
  enabled_tools: z.array(z.string()).optional(), disabled_tools: z.array(z.string()).optional(),
  enabled: z.boolean().optional(), type: z.enum(['http','stdio','streamable-http']).optional(),
}).refine(v => {
  if (v.enabled === false || !!v.command === !!v.url) return false
  if (!v.url) return true
  try {
    const url = new URL(v.url)
    return !url.username && !url.password && !url.hash &&
      (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
  } catch { return false }
})
export type ServerConfig = z.infer<typeof serverSchema>
export interface CatalogEntry {
  id: string
  kind: 'skills' | 'mcp'
  name: string
  source: string
  detail: string
  imported?: boolean
  origin?: 'chat' | 'import'
  catalogId?: string
  priority?: boolean
  updatedAt?: number
  content?: string
  server?: ServerConfig
  path?: string
}

export interface CatalogEntryDto {
  id: string
  kind: 'skills' | 'mcp'
  name: string
  source: string
  detail: string
  imported: boolean
  origin: SkillOrigin
  catalogId?: string
  group: ExtensionGroup
  enabled: boolean
  editable: boolean
  removable: boolean
  preinstalled?: boolean
  inspectable?: boolean
  updatedAt?: number
}

function file(path: string, max: number) {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > max) throw Error('文件无效或过大')
  return readFileSync(path, 'utf8').replace(/^\uFEFF/, '')
}

function key(...parts: unknown[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0,32)
}

function unquoteYaml(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (typeof parsed === 'string') return parsed
    } catch {}
  }
  return trimmed.replace(/^['"]|['"]$/g, '')
}

function firstMeaningfulLine(body: string): string {
  for (const line of body.split(/\r?\n/)) {
    const clean = line.replace(/^#+\s*/, '').replace(/^[-*]\s+/, '').trim()
    if (clean) return clean
  }
  return ''
}

export function skillInfo(content: string, fallback: string) {
  const match = content.match(/^---\r?\n([\s\S]+?)\r?\n---(?:\r?\n|$)/)
  const front = match?.[1] || ''
  const body = match ? content.slice(match[0].length) : content
  const rawName = front.match(/^name:\s*(.+)$/m)?.[1]
  const name = (rawName ? unquoteYaml(rawName) : '') || fallback
  const rawDesc = front.match(/^description:[ \t]*(.*(?:\r?\n[ \t]+.*)*)/m)?.[1]?.trim()
    .replace(/^[>|][-+]?/, '').trim()
  const desc = rawDesc ? unquoteYaml(rawDesc).replace(/\s+/g, ' ').trim() : ''
  const detail = desc || firstMeaningfulLine(body) || '按需使用技能说明中的步骤'
  return { name: name.slice(0, 80), detail: detail.slice(0, 170) }
}

export function splitSkillMarkdown(content: string, fallbackName: string): { name: string, trigger: string, body: string } {
  const match = content.match(/^---\r?\n([\s\S]+?)\r?\n---(?:\r?\n|$)/)
  const info = skillInfo(content, fallbackName)
  const body = (match ? content.slice(match[0].length) : content).trim()
  return { name: info.name, trigger: info.detail, body }
}

export function formatSkillMarkdown(name: string, trigger: string, body: string): string {
  const safeName = name.trim().replace(/[\r\n]+/g, ' ').slice(0, 80)
  const safeTrigger = trigger.trim().replace(/[\r\n]+/g, ' ').slice(0, 170)
  const cleanBody = body.trim()
  return `---\nname: ${JSON.stringify(safeName)}\ndescription: ${JSON.stringify(safeTrigger)}\n---\n\n${cleanBody}\n`
}

export function localPaths(base: string): ExtensionPaths {
  const codex = process.env.CODEX_HOME || join(homedir(), '.codex')
  return { codex, skills: [join(codex,'skills'), join(homedir(),'.agents','skills'), join(base,'skills')] }
}

const MAX_SKILLS = 24
const MAX_MCP = 8

export interface BossCollaborationDto {
  id: string
  name: string
  description: string
  format: 'yaml'
  enabled: boolean
  customized: boolean
  yaml: string
  defaultYaml: string
  revision: string
  owner: string
  warning?: string
  updatedAt?: number
}

interface BossCollaborationRecord {
  enabled?: boolean
  yaml?: string
  updatedAt?: number
}

interface FeishuRegistration {
  meta: FeishuMcpPlugin['meta']
  version: string
  identity: () => Omit<FeishuMcpAccount, 'appSecret'>
  onDisable: (owner: string) => void
}

export class ExtensionCatalog {
  private readonly store: Store
  private readonly paths: ExtensionPaths
  private readonly defaultBossCollaboration: boolean
  private feishu?: FeishuRegistration
  private readonly scopedBuiltins = new Map<string, { id: string, name: string, source: string, detail: string, version: string }>()

  constructor(store: Store, paths = localPaths(store.baseDir), opts: { defaultBossCollaboration?: boolean } = {}) {
    this.store = store
    this.paths = paths
    this.defaultBossCollaboration = Boolean(opts.defaultBossCollaboration)
  }

  registerFeishuMcp(registration?: FeishuRegistration) {
    this.feishu = registration
  }

  registerScopedBuiltinMcp(meta: { id: string, name: string, source: string, detail: string, version: string }) {
    this.scopedBuiltins.set(meta.id, meta)
  }

  listAvailableSpecialistMcps(owner: string) {
    const base = this.view(owner).entries
      .filter(e => e.group === 'mcp')
      .map(({ id, name, source, detail, preinstalled }) => ({
        id, name, source, detail, preinstalled: !!preinstalled,
      }))
    const seen = new Set(base.map(m => m.id))
    for (const builtin of this.scopedBuiltins.values()) {
      if (seen.has(builtin.id)) continue
      base.push({
        id: builtin.id,
        name: builtin.name,
        source: builtin.source,
        detail: builtin.detail,
        preinstalled: true,
      })
    }
    return base
  }

  // 以实际模型会话为单位绑定配置，避免另一会话先刷新指纹后放行本会话的旧指令。
  sessionFingerprint(owner: string, engine: Engine, sessionId: string, save?: string) {
    const name = 'ext-fingerprint:' + key(owner, engine, sessionId)
    const previous = this.store.getMeta(name)
    if (save !== undefined && save !== previous) this.store.setMeta(name, save)
    return previous
  }

  private bossCollabKey(owner: string) {
    return 'extensions:boss-collab:' + key(owner)
  }

  private readBossCollabRecord(owner: string): BossCollaborationRecord {
    const raw = this.store.getMeta(this.bossCollabKey(owner))
    if (!raw) return {}
    try {
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
      const rec = parsed as Record<string, unknown>
      return {
        ...(typeof rec.enabled === 'boolean' ? { enabled: rec.enabled } : {}),
        ...(typeof rec.yaml === 'string' ? { yaml: rec.yaml } : {}),
        ...(typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? { updatedAt: rec.updatedAt } : {}),
      }
    } catch {
      return {}
    }
  }

  private saveBossCollabRecord(owner: string, record: BossCollaborationRecord) {
    this.store.setMeta(this.bossCollabKey(owner), JSON.stringify(record))
  }

  private resolveBossCollaboration(owner: string) {
    const rec = this.readBossCollabRecord(owner)
    const enabled = typeof rec.enabled === 'boolean' ? rec.enabled : this.defaultBossCollaboration
    let yaml = DEFAULT_BOSS_COLLABORATION_YAML.trim()
    let renderedText = validateBossCollaborationYaml(DEFAULT_BOSS_COLLABORATION_YAML).renderedText
    let customized = false
    let warning: string | undefined

    if (typeof rec.yaml === 'string' && rec.yaml.trim()) {
      try {
        const parsed = validateBossCollaborationYaml(rec.yaml)
        yaml = parsed.rawYaml.trim()
        renderedText = parsed.renderedText
        customized = yaml !== DEFAULT_BOSS_COLLABORATION_YAML.trim()
      } catch (err) {
        warning = err instanceof Error ? `自定义 YAML 无效，已临时回退默认版本（${err.message}）` : '自定义 YAML 无效，已临时回退默认版本'
      }
    }

    const revision = key(owner, enabled, yaml)
    return {
      dto: {
        id: BOSS_COLLABORATION_ID,
        name: BOSS_COLLABORATION_NAME,
        description: BOSS_COLLABORATION_DESCRIPTION,
        format: 'yaml' as const,
        enabled,
        customized,
        yaml,
        defaultYaml: DEFAULT_BOSS_COLLABORATION_YAML.trim(),
        revision,
        owner,
        ...(warning ? { warning } : {}),
        updatedAt: rec.updatedAt,
      } satisfies BossCollaborationDto,
      renderedText,
    }
  }

  getBossCollaboration(owner: string): BossCollaborationDto {
    return this.resolveBossCollaboration(owner).dto
  }

  private assertOwnerAndRevision(owner: string, currentRevision: string, opts?: { expectedOwner?: string, expectedRevision?: string }) {
    if (opts?.expectedOwner && opts.expectedOwner !== owner) {
      const err = new Error('当前老板账号已切换，请刷新页面后再编辑') as Error & { status?: number }
      err.status = 409
      throw err
    }
    if (opts?.expectedRevision && opts.expectedRevision !== currentRevision) {
      const err = new Error('技能内容已被更新，请刷新后再保存') as Error & { status?: number }
      err.status = 409
      throw err
    }
  }

  toggleBossCollaboration(owner: string, enabled: boolean, opts?: { expectedOwner?: string, expectedRevision?: string }) {
    const current = this.resolveBossCollaboration(owner).dto
    this.assertOwnerAndRevision(owner, current.revision, opts)
    const rec = this.readBossCollabRecord(owner)
    this.saveBossCollabRecord(owner, { ...rec, enabled, updatedAt: Date.now() })
    return this.getBossCollaboration(owner)
  }

  updateBossCollaboration(owner: string, rawYaml: unknown, opts?: { expectedOwner?: string, expectedRevision?: string }) {
    const current = this.resolveBossCollaboration(owner).dto
    this.assertOwnerAndRevision(owner, current.revision, opts)
    check(typeof rawYaml === 'string', 'YAML 内容必须为字符串')
    const parsed = validateBossCollaborationYaml(rawYaml)
    const rec = this.readBossCollabRecord(owner)
    const isDefault = parsed.rawYaml.trim() === DEFAULT_BOSS_COLLABORATION_YAML.trim()
    this.saveBossCollabRecord(owner, {
      enabled: typeof rec.enabled === 'boolean' ? rec.enabled : current.enabled,
      ...(isDefault ? {} : { yaml: parsed.rawYaml }),
      updatedAt: Date.now(),
    })
    return this.getBossCollaboration(owner)
  }

  resetBossCollaboration(owner: string, opts?: { expectedOwner?: string, expectedRevision?: string }) {
    const current = this.resolveBossCollaboration(owner).dto
    this.assertOwnerAndRevision(owner, current.revision, opts)
    const rec = this.readBossCollabRecord(owner)
    this.saveBossCollabRecord(owner, {
      enabled: typeof rec.enabled === 'boolean' ? rec.enabled : current.enabled,
      updatedAt: Date.now(),
    })
    return this.getBossCollaboration(owner)
  }

  private imports(owner: string): CatalogEntry[] {
    return JSON.parse(this.store.getMeta('extensions:imports:' + key(owner)) || '[]')
  }

  private saveImports(owner: string, entries: CatalogEntry[]) {
    this.store.setMeta('extensions:imports:' + key(owner), JSON.stringify(entries))
  }

  private globalKey(owner: string) {
    return 'extensions:global:' + key(owner)
  }

  private readGlobalSelection(owner: string): Selection {
    const raw = this.store.getMeta(this.globalKey(owner))
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as Partial<Selection>
        return {
          skills: Array.isArray(parsed.skills) ? parsed.skills.filter((s): s is string => typeof s === 'string') : [],
          mcp: Array.isArray(parsed.mcp) ? parsed.mcp.filter((s): s is string => typeof s === 'string') : [],
        }
      } catch {
        return { skills: [], mcp: [] }
      }
    }
    // 一次性平滑迁移：合并旧版按助手（Codex / AGY / WorkBuddy）各自保存的选择到全局通用配置
    const mergedSkills = new Set<string>()
    const mergedMcp = new Set<string>()
    let foundLegacy = false
    for (const engine of ENGINES) {
      const legacyRaw = this.store.getMeta('extensions:defaults:' + key(owner, engine))
      if (!legacyRaw) continue
      foundLegacy = true
      try {
        const parsed = JSON.parse(legacyRaw) as Partial<Selection>
        for (const id of parsed.skills ?? []) if (typeof id === 'string' && mergedSkills.size < MAX_SKILLS) mergedSkills.add(id)
        for (const id of parsed.mcp ?? []) if (typeof id === 'string' && mergedMcp.size < MAX_MCP) mergedMcp.add(id)
      } catch {}
    }
    // 旧版未记录时默认开启，不能视为用户已授权新插件。只接受同一应用、同一老板显式开启的记录。
    const account = this.feishu?.identity()
    if (account && (account.bossOpenId || LOCAL_BOSS_ID) === owner && mergedMcp.size < MAX_MCP &&
        this.store.getMeta(legacyBossSkillKey('feishu-docs', account)) === '1') {
      mergedMcp.add(FEISHU_MCP_PLUGIN_ID)
      foundLegacy = true
    }
    const migrated: Selection = { skills: [...mergedSkills], mcp: [...mergedMcp] }
    if (foundLegacy) this.writeGlobalSelection(owner, migrated)
    return migrated
  }

  private writeGlobalSelection(owner: string, selected: Selection) {
    const value = JSON.stringify(selected)
    const previous = this.store.getMeta(this.globalKey(owner))
    if (previous === value) return
    const disabled = previous && !selected.mcp.includes(FEISHU_MCP_PLUGIN_ID) &&
      this.readGlobalSelection(owner).mcp.includes(FEISHU_MCP_PLUGIN_ID)
    // 即使在两轮间关闭后又重新开启，也不能恢复关闭前的模型会话。
    this.store.setMeta('ext-revision:' + key(owner), randomUUID())
    this.store.setMeta(this.globalKey(owner), value)
    if (disabled) this.feishu?.onDisable(owner)
  }

  // 与本机技能一样在每次读取时重扫，不缓存失效的内容或授权。
  private scanOfficialSkills(entries: CatalogEntry[], warnings: string[]) {
    const dir = join(this.store.baseDir, 'catalog', 'skills')
    if (!existsSync(dir)) return
    try {
      const installed = readInstalled(this.store.baseDir)
      for (const file of readdirSync(dir, { withFileTypes: true })) {
        if (!file.isFile() || !file.name.endsWith('.yaml')) continue
        const catalogId = file.name.slice(0, -5)
        const record = installed[catalogId]
        if (record?.kind !== 'skill') continue
        try {
          check(lstatSync(record.filePath).size <= 32 * 1024)
          const { renderedText } = parseOfficialSkill(readFileSync(record.filePath), record.sha256)
          entries.push({
            id: key('catalog', catalogId), catalogId, kind: 'skills', name: record.name, source: '官方市场',
            detail: '官方技能 · v' + record.version, content: renderedText, updatedAt: record.installedAt,
          })
        } catch { warnings.push('部分官方技能校验失败，已跳过。') }
      }
    } catch { warnings.push('官方技能目录不可读。') }
  }

  reloadOfficialSkill(owner: string, catalogId: string, action: 'install' | 'update' | 'uninstall') {
    const id = key('catalog', catalogId)
    if (action === 'install') this.toggle(owner, id, true)
    if (action === 'uninstall') this.deselect(owner, id)
    // 更新沿用原开关，下一次 view / resolveActive 自动读取新内容。
  }

  private scan(owner: string) {
    const entries = this.imports(owner)
    const warnings: string[] = []
    this.scanOfficialSkills(entries, warnings)
    if (this.feishu) {
      const { id, name, source, detail } = this.feishu.meta
      entries.unshift({ id, kind: 'mcp', name, source, detail })
    }
    for (const root of new Set(this.paths.skills)) {
      if (!existsSync(root)) continue
      try {
        for (const dir of readdirSync(root,{withFileTypes:true}).slice(0,500)) {
          if (dir.name.startsWith('.')) continue
          if (!dir.isDirectory()) {
            // 本机技能常用 Windows 目录联接指向 D 盘。仅用户技能根目录可使用，项目目录不跟随链接。
            if (!dir.isSymbolicLink() || !this.paths.skills.slice(0,2).includes(root)) continue
            try {
              const target = realpathSync(join(root, dir.name))
              if (target.startsWith('\\\\') || !lstatSync(target).isDirectory()) continue
            } catch { continue }
          }
          const path = join(root, dir.name, 'SKILL.md')
          if (!existsSync(path)) continue
          try {
            const content = file(path, 96 * 1024)
            if (!content.trim()) continue
            const source = root === this.paths.skills[0] ? 'Codex' : root === this.paths.skills[1] ? '共享技能' : '项目技能'
            entries.push({id:key(path,content), kind:'skills', source, ...skillInfo(content, dir.name), content, path})
          } catch { warnings.push('部分技能不可读或超过 96 KB，已跳过。') }
        }
      } catch { warnings.push('部分技能目录不可读。') }
    }
    const path = join(this.paths.codex, 'config.toml')
    if (existsSync(path)) {
      try {
        const config = parse(file(path, 2 * 1024 * 1024))
        for (const [name,raw] of Object.entries(config.mcp_servers ?? {})) {
          const parsed = serverSchema.safeParse(raw)
          if (!label.safeParse(name).success || !parsed.success) {
            warnings.push('已跳过停用或格式不支持的 MCP。')
            continue
          }
          const server = parsed.data
          entries.push({id:key('codex',name,server), kind:'mcp',source:'Codex', name, server,
            detail:server.url ? 'Streamable HTTP' : '本机进程 · stdio'})
        }
      } catch { warnings.push('未能读取 Codex 的 MCP 配置。') }
    }
    return {entries, warnings:[...new Set(warnings)]}
  }

  view(owner: string) {
    const { entries, warnings } = this.scan(owner)
    const selected = this.readGlobalSelection(owner)
    for (const kind of ['skills','mcp'] as const) {
      selected[kind] = selected[kind].filter(id => entries.some(e => e.id === id && e.kind === kind))
    }
    const dtoList: CatalogEntryDto[] = entries.map(e => ({
      id: e.id,
      kind: e.kind,
      name: e.name,
      source: e.source,
      detail: e.detail,
      imported: !!e.imported,
      origin: e.catalogId ? 'official' : e.imported ? (e.origin ?? 'import') : 'local',
      ...(e.catalogId ? { catalogId: e.catalogId } : {}),
      group: e.kind === 'mcp' ? 'mcp' : e.imported || e.catalogId ? 'my' : 'local',
      enabled: selected[e.kind].includes(e.id),
      editable: e.kind === 'skills' && !!e.imported,
      removable: !!e.imported,
      ...(e.id === FEISHU_MCP_PLUGIN_ID ? { preinstalled: true, inspectable: true } : {}),
      updatedAt: e.updatedAt,
    }))
    return { owner, selected, entries: dtoList, bossCollaboration: this.getBossCollaboration(owner), warnings }
  }

  save(owner: string, input: unknown) {
    const id = z.string().regex(/^[a-f0-9]{32}$/)
    const parsed = z.object({
      skills: z.array(id).max(MAX_SKILLS),
      mcp: z.array(z.union([id, z.literal(FEISHU_MCP_PLUGIN_ID)])).max(MAX_MCP),
    }).strict().safeParse(input)
    check(parsed.success, `最多同时启用 ${MAX_SKILLS} 个技能和 ${MAX_MCP} 个 MCP`)
    const selected = parsed.data
    const { entries } = this.scan(owner)
    for (const kind of ['skills','mcp'] as const) {
      check(new Set(selected[kind]).size === selected[kind].length &&
        selected[kind].every(id => entries.some(e => e.kind === kind && e.id === id)), '扩展列表已变化，请刷新后重新选择')
    }
    this.writeGlobalSelection(owner, selected)
    return this.view(owner)
  }

  toggle(owner: string, id: string, enabled: boolean) {
    const { entries } = this.scan(owner)
    const target = entries.find(e => e.id === id)
    check(target, '找不到该技能或工具，请刷新后重试')
    const selected = this.readGlobalSelection(owner)
    // 顺手清理已失效条目，避免失效项占用额度
    for (const kind of ['skills', 'mcp'] as const) {
      selected[kind] = selected[kind].filter(x => entries.some(e => e.id === x && e.kind === kind))
    }
    const list = selected[target.kind]
    if (enabled) {
      if (!list.includes(id)) {
        const limit = target.kind === 'skills' ? MAX_SKILLS : MAX_MCP
        check(list.length < limit, target.kind === 'skills' ? `最多同时启用 ${MAX_SKILLS} 个技能` : `最多同时启用 ${MAX_MCP} 个 MCP`)
        list.push(id)
      }
    } else {
      selected[target.kind] = list.filter(x => x !== id)
    }
    this.writeGlobalSelection(owner, selected)
    return this.view(owner)
  }

  add(owner: string, kind: unknown, name: unknown, value: unknown, opts: { enable?: boolean, origin?: 'chat' | 'import' } = {}) {
    const entries = this.imports(owner)
    const title = label.safeParse(name)
    check(title.success && entries.length < 100,'名称需为 1 至 80 个常用字符，最多保存 100 项')
    check(!entries.some(e => e.name === title.data && e.kind === kind),'同名技能或工具已存在')
    const origin = opts.origin ?? 'import'
    const base = {
      id: key(randomUUID()),
      name: title.data,
      source: origin === 'chat' ? '对话沉淀' : '本地导入',
      imported: true as const,
      origin,
      updatedAt: Date.now(),
    }
    if (kind === 'skills') {
      check(typeof value === 'string' && value.trim() && value.length <= 64000, '请输入有效的技能说明，最多 64000 字')
      entries.push({...base, kind, content: value, detail: skillInfo(value, base.name).detail})
    } else {
      const parsed = serverSchema.safeParse(value)
      check(kind === 'mcp' && parsed.success,'请提供 stdio 启动命令或 HTTPS / 本机 HTTP 地址')
      const server = parsed.data
      check(!server.env && !server.http_headers && !(server.url && new URL(server.url).search),
        '请使用环境变量引用凭据，勿直接填写密钥或带参数的网址')
      entries.push({...base, kind, server, detail: server.url ? 'Streamable HTTP' : '本机进程 · stdio'})
    }
    this.saveImports(owner, entries)
    if (opts.enable) {
      try { this.toggle(owner, base.id, true) } catch { /* 达到上限时仍保留已导入条目 */ }
    }
    return base.id
  }

  upsertMySkill(owner: string, input: { name: string, trigger: string, body: string, origin?: 'chat' | 'import' }) {
    const title = label.safeParse(input.name)
    check(title.success, '技能名称需为 1 至 80 个常用字符')
    const cleanBody = String(input.body ?? '').trim()
    check(cleanBody.length >= 4 && cleanBody.length <= 60000, '技能步骤内容需为 4 至 60000 字')
    const cleanTrigger = String(input.trigger ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 170)
      || `当涉及「${title.data}」相关任务时自动启用`
    const markdown = formatSkillMarkdown(title.data, cleanTrigger, cleanBody)
    const entries = this.imports(owner)
    const existing = entries.find(e => e.kind === 'skills' && e.name.trim().toLowerCase() === title.data.toLowerCase())
    const origin = input.origin ?? 'chat'
    let id: string
    let updated = false
    if (existing) {
      existing.name = title.data
      existing.detail = cleanTrigger
      existing.content = markdown
      existing.updatedAt = Date.now()
      this.saveImports(owner, entries)
      id = existing.id
      updated = true
    } else {
      check(entries.length < 100, '自定义技能数量已达上限（100 项）')
      id = key(randomUUID())
      entries.push({
        id,
        kind: 'skills',
        name: title.data,
        source: origin === 'chat' ? '对话沉淀' : '本地导入',
        detail: cleanTrigger,
        imported: true,
        origin,
        updatedAt: Date.now(),
        content: markdown,
      })
      this.saveImports(owner, entries)
    }
    let enabled = true
    try { this.toggle(owner, id, true) } catch { enabled = false }
    return { id, name: title.data, trigger: cleanTrigger, updated, enabled }
  }

  getMySkill(owner: string, id: string) {
    const entry = this.imports(owner).find(e => e.id === id && e.kind === 'skills')
    check(entry && entry.content, '找不到该自定义技能')
    const selected = this.readGlobalSelection(owner)
    const split = splitSkillMarkdown(entry.content, entry.name)
    return {
      id: entry.id,
      name: entry.name,
      trigger: split.trigger,
      body: split.body,
      content: entry.content,
      source: entry.source,
      origin: entry.origin ?? 'import',
      enabled: selected.skills.includes(entry.id),
      updatedAt: entry.updatedAt,
    }
  }

  updateMySkill(owner: string, id: string, input: { name?: unknown, trigger?: unknown, body?: unknown, content?: unknown }) {
    const entries = this.imports(owner)
    const entry = entries.find(e => e.id === id && e.kind === 'skills')
    check(entry, '仅可编辑自己创建的技能')
    const nextName = input.name !== undefined ? label.safeParse(input.name) : label.safeParse(entry.name)
    check(nextName.success, '技能名称需为 1 至 80 个常用字符')
    check(!entries.some(e => e.id !== id && e.kind === 'skills' && e.name.trim().toLowerCase() === nextName.data.toLowerCase()), '同名技能已存在')
    let nextContent: string
    if (typeof input.content === 'string') {
      check(input.content.trim() && input.content.length <= 64000, '请输入有效的技能说明，最多 64000 字')
      nextContent = input.content
    } else {
      const current = splitSkillMarkdown(entry.content ?? '', entry.name)
      const trigger = typeof input.trigger === 'string' ? input.trigger.trim() : current.trigger
      const body = typeof input.body === 'string' ? input.body.trim() : current.body
      check(body.length >= 1 && body.length <= 60000, '请输入技能执行说明，最多 60000 字')
      nextContent = formatSkillMarkdown(nextName.data, trigger || `当涉及「${nextName.data}」相关任务时自动启用`, body)
    }
    entry.name = nextName.data
    entry.content = nextContent
    entry.detail = skillInfo(nextContent, nextName.data).detail
    entry.updatedAt = Date.now()
    this.saveImports(owner, entries)
    return this.view(owner)
  }

  remove(owner: string, id: string) {
    const entries = this.imports(owner)
    check(entries.some(e => e.id === id),'仅可移除自己创建的技能或手动添加的 MCP')
    this.saveImports(owner, entries.filter(e => e.id !== id))
    this.deselect(owner, id)
  }

  private deselect(owner: string, id: string) {
    const selected = this.readGlobalSelection(owner)
    const nextSkills = selected.skills.filter(x => x !== id)
    const nextMcp = selected.mcp.filter(x => x !== id)
    if (nextSkills.length !== selected.skills.length || nextMcp.length !== selected.mcp.length) {
      this.writeGlobalSelection(owner, { skills: nextSkills, mcp: nextMcp })
    }
  }

  createConversation(owner: string, engine: Engine, text: string) {
    return this.store.createConversation(owner, engine, text)
  }

  resolveActive(owner: string, opts: { allowMcp: boolean }) {
    const selected = this.readGlobalSelection(owner)
    const { entries } = this.scan(owner)
    const find = (id: string) => entries.find(e => e.id === id)
    const collab = this.resolveBossCollaboration(owner)
    const builtinSkills: CatalogEntry[] = collab.dto.enabled
      ? [{
          id: 'builtin:' + BOSS_COLLABORATION_ID,
          kind: 'skills',
          name: BOSS_COLLABORATION_NAME,
          source: '内置技能',
          detail: BOSS_COLLABORATION_DESCRIPTION,
          priority: true,
          content: collab.renderedText,
        }]
      : []
    const userSkills = selected.skills.map(find).filter((e): e is CatalogEntry => !!e?.content)
    const skills = [...builtinSkills, ...userSkills]
    const servers = opts.allowMcp
      ? selected.mcp.map(find).filter((e): e is CatalogEntry & { server: ServerConfig } => !!e?.server)
      : []
    const feishuMcp = !!this.feishu && selected.mcp.includes(FEISHU_MCP_PLUGIN_ID)
    const fingerprint = key(
      owner, opts.allowMcp, this.store.getMeta('ext-revision:' + key(owner)),
      feishuMcp ? [this.feishu?.version, this.feishu?.meta, this.feishu?.identity()] : null,
      skills.map(s => [s.id, s.content ? key(s.content) : '']),
      servers.map(s => s.id),
    )
    return { skills, servers, feishuMcp, nativePaths: entries.flatMap(e => e.path ? [e.path] : []), fingerprint }
  }

  resolveScopedMcp(owner: string, allowedMcpIds: readonly string[]) {
    const allowed = new Set(allowedMcpIds)
    const { entries } = this.scan(owner)
    const servers = entries.filter((e): e is CatalogEntry & { server: ServerConfig } =>
      e.kind === 'mcp' && !!e.server && allowed.has(e.id),
    )
    const feishuMcp = !!this.feishu && allowed.has(FEISHU_MCP_PLUGIN_ID)
    const builtinIds = [...this.scopedBuiltins.values()]
      .filter(b => allowed.has(b.id))
      .map(b => [b.id, b.version] as const)
    const fingerprint = key(
      'scoped-mcp',
      owner,
      feishuMcp ? [this.feishu?.version, this.feishu?.meta, this.feishu?.identity()] : null,
      builtinIds,
      servers.map(s => [s.id, key(s.server)]),
    )
    return {
      skills: [] as CatalogEntry[],
      servers,
      feishuMcp,
      builtinIds: builtinIds.map(([id]) => id),
      nativePaths: [] as string[],
      fingerprint,
    }
  }
}
