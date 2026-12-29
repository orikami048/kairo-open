import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { ENGINES, type Engine } from '../codex.ts'
import { resolveAppDir } from '../paths.ts'
import {
  MAX_CUSTOM_KNOWLEDGE_BYTES,
  MAX_CUSTOM_KNOWLEDGE_DOCS,
  MAX_CUSTOM_RULES_BYTES,
  SPECIALIST_ID_RE,
  SPECIALIST_KNOWLEDGE_FILES,
  SPECIALIST_KNOWLEDGE_LABELS,
  specialistManifestSchema,
  type SpecialistConfig,
  type SpecialistDetail,
  type SpecialistKnowledgeDoc,
  type SpecialistKnowledgeFileName,
  type SpecialistManifest,
  type SpecialistProfile,
  type SpecialistSummary,
} from './types.ts'

export interface LoadedSpecialistDefinition {
  manifest: SpecialistManifest
  role: string
  workflow: string
  dir: string
  manifestHash: string
}

const CUSTOM_DOC_HINT = '自定义知识文档（如公司合同模板、内部制度、常用条款等；可自由编辑与删除，上限 64 KB，仅本专业助手隔离可见）。'
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i
const ATTACHMENT_TTL_MS = 24 * 60 * 60 * 1000
const MANAGED_IMAGE_RE = /^img_[a-f0-9]{24}\.(?:png|jpg|webp|gif)$/

function sliceUtf16Safe(str: string, maxLen: number): string {
  if (str.length <= maxLen) return str
  let end = Math.max(0, maxLen)
  if (end > 0) {
    const code = str.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end--
  }
  return str.slice(0, end)
}

function assertNoSymlinkSegments(rootDir: string, targetPath: string): void {
  const root = resolve(rootDir)
  const target = resolve(targetPath)
  const rel = relative(root, target)
  if (rel.startsWith('..') || rel === '' && target !== root) {
    throw new Error('专业助手目录路径越界，已拦截')
  }
  let current = root
  const rootStat = lstatSync(current, { throwIfNoEntry: false })
  if (rootStat && rootStat.isSymbolicLink()) {
    throw new Error('专业助手数据根目录包含不安全符号链接，已拦截')
  }
  if (!rel) return
  for (const seg of rel.split(/[\\/]+/).filter(Boolean)) {
    current = join(current, seg)
    const st = lstatSync(current, { throwIfNoEntry: false })
    if (!st) break
    if (st.isSymbolicLink()) {
      throw new Error('检测到符号链接或目录重解析点，已拒绝访问')
    }
  }
}

function safeReadRegularUtf8(rootDir: string, filePath: string): string {
  try {
    assertNoSymlinkSegments(rootDir, filePath)
    const st = lstatSync(filePath, { throwIfNoEntry: false })
    if (!st || st.isSymbolicLink() || !st.isFile() || st.nlink > 1) return ''
    return readFileSync(filePath, 'utf8')
  } catch {
    return ''
  }
}

function sha256Hex(parts: readonly string[]): string {
  const h = createHash('sha256')
  for (const part of parts) {
    h.update(part)
    h.update('\0')
  }
  return h.digest('hex')
}

function ownerPartitionKey(owner: string, accountId: string): string {
  const rawOwner = (owner || 'local').trim()
  const rawAccount = (accountId || 'local').trim()
  return sha256Hex([rawOwner, rawAccount]).slice(0, 24)
}

function atomicWriteUtf8(targetPath: string, content: string, rootDir?: string): void {
  const dir = resolve(targetPath, '..')
  if (rootDir) assertNoSymlinkSegments(rootDir, targetPath)
  mkdirSync(dir, { recursive: true })
  if (rootDir) assertNoSymlinkSegments(rootDir, targetPath)
  const existing = lstatSync(targetPath, { throwIfNoEntry: false })
  if (existing && (existing.isSymbolicLink() || !existing.isFile() || existing.nlink > 1)) {
    throw new Error('目标文件为链接或非普通文件，已拒绝覆盖')
  }
  const tmp = `${targetPath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, content, 'utf8')
  renameSync(tmp, targetPath)
}

function safeReadUtf8(filePath: string): string {
  try {
    return existsSync(filePath) ? readFileSync(filePath, 'utf8') : ''
  } catch {
    return ''
  }
}

function fileMtimeMs(filePath: string): number {
  try {
    return statSync(filePath, { throwIfNoEntry: false })?.mtimeMs ?? 0
  } catch {
    return 0
  }
}

export function isValidKnowledgeFileName(name: string): name is SpecialistKnowledgeFileName {
  return (SPECIALIST_KNOWLEDGE_FILES as readonly string[]).includes(name)
}

export function isValidCustomKnowledgeFileName(name: string): boolean {
  if (!name || name.length < 4 || name.length > 64) return false
  if (!name.endsWith('.md')) return false
  if (isValidKnowledgeFileName(name)) return false
  if (name.startsWith('.') || name.includes('..')) return false
  if (/[\\/:*?"<>|\x00-\x1f\x7f]/.test(name)) return false
  const stem = name.slice(0, -3)
  if (!stem.trim() || stem !== stem.trim() || stem.endsWith('.')) return false
  if (WINDOWS_RESERVED_NAME_RE.test(stem)) return false
  return true
}

export function isValidAnyKnowledgeFileName(name: string): boolean {
  return isValidKnowledgeFileName(name) || isValidCustomKnowledgeFileName(name)
}

export function normalizeCustomKnowledgeFileName(rawTitle: string): string {
  const raw = String(rawTitle || '').trim()
  if (!raw) throw new Error('请输入有效的文档名称')
  if (/[\\/\x00-\x1f\x7f]/.test(raw) || raw.includes('..')) {
    throw new Error('文档名称不能包含路径分隔符、.. 或非法字符')
  }
  const cleaned = sliceUtf16Safe(
    raw
      .replace(/\.md$/i, '')
      .replace(/[:*?"<>|]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^\.+|\.+$/g, ''),
    56,
  ).trim()
  if (!cleaned) throw new Error('请输入有效的文档名称')
  if (cleaned.includes('..') || WINDOWS_RESERVED_NAME_RE.test(cleaned)) {
    throw new Error('文档名称包含系统保留字或非法字符，请换一个名称')
  }
  const fileName = `${cleaned}.md`
  if (isValidKnowledgeFileName(fileName)) {
    throw new Error('该名称与内置核心档案重名，请换一个文档名称')
  }
  if (!isValidCustomKnowledgeFileName(fileName)) {
    throw new Error('文档名称格式无效')
  }
  return fileName
}

export function renderProfileMarkdown(manifest: SpecialistManifest, answers: Record<string, string>): string {
  const lines = [
    `# ${manifest.name} · 公司画像`,
    '',
    `> 更新时间：${new Date().toISOString().slice(0, 10)} · 状态：已由老板建档（仅本专业助手隔离可见）`,
    '',
  ]
  for (const q of manifest.onboarding.questions) {
    const val = (answers[q.id] || '').trim()
    lines.push(`- **${q.label}**：${val || '（暂未填写）'}`)
  }
  lines.push('')
  return lines.join('\n')
}

export function resolveSpecialistsDir(appDir?: string): string {
  const candidates = [
    ...(appDir ? [join(resolve(appDir), 'specialists')] : []),
    join(resolveAppDir(), 'specialists'),
  ]
  for (const dir of candidates) {
    if (existsSync(dir)) return dir
  }
  return candidates[0]
}

export class SpecialistRegistry {
  private readonly baseDir: string
  private readonly definitions = new Map<string, LoadedSpecialistDefinition>()
  private readonly orderedIds: string[] = []

  constructor(baseDir: string, specialistsDir?: string) {
    this.baseDir = resolve(baseDir)
    const sourceDir = specialistsDir ? resolve(specialistsDir) : resolveSpecialistsDir()
    this.loadDefinitions(sourceDir)
  }

  private loadDefinitions(sourceDir: string): void {
    if (!existsSync(sourceDir)) return
    const entries = readdirSync(sourceDir, { withFileTypes: true })
      .filter(e => e.isDirectory() && SPECIALIST_ID_RE.test(e.name))
      .sort((a, b) => a.name.localeCompare(b.name))

    // 优先保证内置法务、财务在最前面，其余声明式扩展包按字母排序
    const priorityOrder = ['cn-legal', 'cn-finance']
    entries.sort((a, b) => {
      const ia = priorityOrder.indexOf(a.name)
      const ib = priorityOrder.indexOf(b.name)
      if (ia >= 0 || ib >= 0) return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib)
      return a.name.localeCompare(b.name)
    })

    for (const entry of entries) {
      const dir = join(sourceDir, entry.name)
      const manifestPath = join(dir, 'manifest.json')
      if (!existsSync(manifestPath)) continue
      try {
        const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown
        const manifest = specialistManifestSchema.parse(raw)
        if (manifest.id !== entry.name) continue
        const role = readFileSync(join(dir, manifest.roleFile), 'utf8').trim()
        const workflow = readFileSync(join(dir, manifest.workflowFile), 'utf8').trim()
        if (!role || !workflow) continue
        const manifestHash = sha256Hex([JSON.stringify(manifest), role, workflow]).slice(0, 16)
        this.definitions.set(manifest.id, { manifest, role, workflow, dir, manifestHash })
        this.orderedIds.push(manifest.id)
      } catch {
        // 单个无效声明包不阻断主程序启动
      }
    }
  }

  has(id: string): boolean {
    return this.definitions.has(id)
  }

  definition(id: string): LoadedSpecialistDefinition | undefined {
    return this.definitions.get(id)
  }

  ids(): string[] {
    return [...this.orderedIds]
  }

  private dataDir(owner: string, accountId: string, id: string): string {
    return join(this.baseDir, 'data', 'specialists', ownerPartitionKey(owner, accountId), id)
  }

  private configPath(owner: string, accountId: string, id: string): string {
    return join(this.dataDir(owner, accountId, id), 'config.json')
  }

  private profilePath(owner: string, accountId: string, id: string): string {
    return join(this.dataDir(owner, accountId, id), 'profile.json')
  }

  private customRulesPath(owner: string, accountId: string, id: string): string {
    return join(this.dataDir(owner, accountId, id), 'custom-rules.md')
  }

  private knowledgeDir(owner: string, accountId: string, id: string): string {
    return join(this.dataDir(owner, accountId, id), 'knowledge')
  }

  private attachmentsDir(owner: string, accountId: string, id: string): string {
    return join(this.dataDir(owner, accountId, id), 'attachments')
  }

  private knowledgePath(owner: string, accountId: string, id: string, file: string): string {
    if (!isValidAnyKnowledgeFileName(file)) throw new Error('不支持的知识包文件名')
    return join(this.knowledgeDir(owner, accountId, id), file)
  }

  private bumpConfigRevision(owner: string, accountId: string, id: string): void {
    const cfg = this.readConfig(owner, accountId, id)
    atomicWriteUtf8(
      this.configPath(owner, accountId, id),
      JSON.stringify({ ...cfg, revision: cfg.revision + 1, updatedAt: Date.now() }, null, 2) + '\n',
    )
  }

  private reconcileProfileAfterDocChange(
    owner: string,
    accountId: string,
    id: string,
    opts: { clearProfileAnswers?: boolean, changedFile?: string } = {},
  ): void {
    const prev = this.readProfile(owner, accountId, id)
    const docs = this.readKnowledgeDocs(owner, accountId, id)
    const totalFilled = docs.filter(d => d.content.trim().length > 0).length
    const hasLearnedDocs = docs.some(
      d => (d.name === '02-地区与行业法规政策.md' || d.name === '03-红线审查清单.md') && d.content.trim().length > 0,
    )
    const next: SpecialistProfile = {
      ...prev,
      updatedAt: Date.now(),
    }
    if (opts.clearProfileAnswers) {
      next.answers = {}
      delete next.localDocsPath
    }
    if (!hasLearnedDocs && (opts.changedFile === '02-地区与行业法规政策.md' || opts.changedFile === '03-红线审查清单.md' || totalFilled === 0)) {
      delete next.learnedAt
      delete next.learningEngine
      delete next.verifiedSourcesCount
      delete next.verifiedAt
      delete next.redactedCount
      delete next.degradedWarning
      if (next.sourceMode !== 'manual') delete next.sourceMode
    }
    if (totalFilled === 0) {
      next.status = 'new'
      delete next.lastError
      delete next.sourceMode
    } else if (next.status === 'new') {
      next.status = 'ready'
    }
    atomicWriteUtf8(this.profilePath(owner, accountId, id), JSON.stringify(next, null, 2) + '\n')
  }

  private defaultConfig(def: LoadedSpecialistDefinition): SpecialistConfig {
    return {
      enabled: false,
      pinned: false,
      engine: def.manifest.defaultEngine,
      optionalMcpIds: [],
      starterPrompts: [...def.manifest.starterPrompts],
      revision: 1,
      updatedAt: 0,
    }
  }

  readConfig(owner: string, accountId: string, id: string): SpecialistConfig {
    const def = this.definitions.get(id)
    if (!def) throw new Error(`未找到专业助手：${id}`)
    const fallback = this.defaultConfig(def)
    const raw = safeReadUtf8(this.configPath(owner, accountId, id))
    if (!raw) return fallback
    try {
      const parsed = JSON.parse(raw) as Partial<SpecialistConfig>
      const engine = parsed.engine && (ENGINES as readonly string[]).includes(parsed.engine) ? parsed.engine : fallback.engine
      const optionalMcpIds = Array.isArray(parsed.optionalMcpIds)
        ? [...new Set(parsed.optionalMcpIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map(x => x.trim()))].slice(0, 16)
        : fallback.optionalMcpIds
      const starterPrompts = Array.isArray(parsed.starterPrompts)
        ? parsed.starterPrompts.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map(x => x.trim().slice(0, 200)).slice(0, 8)
        : fallback.starterPrompts
      return {
        enabled: parsed.enabled === true,
        pinned: parsed.enabled === true && parsed.pinned === true,
        engine,
        optionalMcpIds,
        starterPrompts: starterPrompts.length ? starterPrompts : fallback.starterPrompts,
        revision: Number.isInteger(parsed.revision) && (parsed.revision as number) >= 1 ? (parsed.revision as number) : 1,
        updatedAt: typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0,
      }
    } catch {
      return fallback
    }
  }

  readProfile(owner: string, accountId: string, id: string): SpecialistProfile {
    const raw = safeReadUtf8(this.profilePath(owner, accountId, id))
    if (!raw) return { status: 'new', answers: {}, updatedAt: 0 }
    try {
      const parsed = JSON.parse(raw) as Partial<SpecialistProfile>
      const validStatuses = new Set(['new', 'onboarding', 'learning', 'ready', 'error'])
      const answers: Record<string, string> = {}
      if (parsed.answers && typeof parsed.answers === 'object' && !Array.isArray(parsed.answers)) {
        for (const [k, v] of Object.entries(parsed.answers)) {
          if (typeof v === 'string') answers[k] = v.slice(0, 500)
        }
      }
      return {
        status: typeof parsed.status === 'string' && validStatuses.has(parsed.status)
          ? parsed.status as SpecialistProfile['status']
          : 'new',
        answers,
        ...(typeof parsed.localDocsPath === 'string' && parsed.localDocsPath.trim() ? { localDocsPath: parsed.localDocsPath.trim().slice(0, 512) } : {}),
        ...(typeof parsed.learnedAt === 'number' ? { learnedAt: parsed.learnedAt } : {}),
        ...(parsed.learningEngine && (ENGINES as readonly string[]).includes(parsed.learningEngine) ? { learningEngine: parsed.learningEngine } : {}),
        ...(parsed.sourceMode ? { sourceMode: parsed.sourceMode } : {}),
        ...(typeof parsed.verifiedSourcesCount === 'number' ? { verifiedSourcesCount: parsed.verifiedSourcesCount } : {}),
        ...(typeof parsed.verifiedAt === 'string' && parsed.verifiedAt ? { verifiedAt: parsed.verifiedAt.slice(0, 32) } : {}),
        ...(typeof parsed.redactedCount === 'number' ? { redactedCount: parsed.redactedCount } : {}),
        ...(typeof parsed.degradedWarning === 'string' && parsed.degradedWarning ? { degradedWarning: parsed.degradedWarning.slice(0, 400) } : {}),
        ...(typeof parsed.lastError === 'string' && parsed.lastError ? { lastError: parsed.lastError.slice(0, 400) } : {}),
        updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
      }
    } catch {
      return { status: 'new', answers: {}, updatedAt: 0 }
    }
  }

  readKnowledgeDocs(owner: string, accountId: string, id: string): SpecialistKnowledgeDoc[] {
    const root = this.baseDir
    const builtinDocs: SpecialistKnowledgeDoc[] = SPECIALIST_KNOWLEDGE_FILES.map(name => {
      const meta = SPECIALIST_KNOWLEDGE_LABELS[name]
      const filePath = this.knowledgePath(owner, accountId, id, name)
      const content = safeReadRegularUtf8(root, filePath)
      return {
        name,
        title: meta.title,
        hint: meta.hint,
        maxBytes: meta.maxBytes,
        content,
        bytes: Buffer.byteLength(content, 'utf8'),
        updatedAt: content ? fileMtimeMs(filePath) : 0,
        builtin: true,
      }
    })

    const dir = this.knowledgeDir(owner, accountId, id)
    const customDocs: SpecialistKnowledgeDoc[] = []
    if (existsSync(dir)) {
      try {
        assertNoSymlinkSegments(root, dir)
        const names = readdirSync(dir)
          .filter(entry => isValidCustomKnowledgeFileName(entry))
          .sort((a, b) => a.localeCompare(b, 'zh-CN'))
        for (const name of names) {
          const filePath = join(dir, name)
          try {
            const st = lstatSync(filePath)
            if (st.isSymbolicLink() || !st.isFile() || st.nlink > 1) continue
          } catch {
            continue
          }
          const content = safeReadRegularUtf8(root, filePath)
          if (!content.trim()) continue
          customDocs.push({
            name,
            title: name.slice(0, -3),
            hint: CUSTOM_DOC_HINT,
            maxBytes: MAX_CUSTOM_KNOWLEDGE_BYTES,
            content,
            bytes: Buffer.byteLength(content, 'utf8'),
            updatedAt: fileMtimeMs(filePath),
            builtin: false,
          })
          if (customDocs.length >= MAX_CUSTOM_KNOWLEDGE_DOCS) break
        }
      } catch {
        // 忽略符号链接或目录枚举异常
      }
    }

    return [...builtinDocs, ...customDocs]
  }

  readCustomRules(owner: string, accountId: string, id: string): string {
    return safeReadRegularUtf8(this.baseDir, this.customRulesPath(owner, accountId, id))
  }

  fingerprint(owner: string, accountId: string, id: string): string {
    const def = this.definitions.get(id)
    if (!def) return ''
    const cfg = this.readConfig(owner, accountId, id)
    const docs = this.readKnowledgeDocs(owner, accountId, id)
    const customRules = this.readCustomRules(owner, accountId, id)
    return sha256Hex([
      owner || 'local',
      accountId || 'local',
      id,
      def.manifestHash,
      cfg.engine,
      String(cfg.revision),
      cfg.optionalMcpIds.join(','),
      customRules,
      ...docs.map(d => `${d.name}:${d.content}`),
    ]).slice(0, 32)
  }

  list(owner: string, accountId: string, countConversations: (specialistId: string) => number): SpecialistSummary[] {
    return this.orderedIds.map(id => {
      const def = this.definitions.get(id)!
      const cfg = this.readConfig(owner, accountId, id)
      const profile = this.readProfile(owner, accountId, id)
      const docs = this.readKnowledgeDocs(owner, accountId, id)
      const knowledgeFilled = docs.filter(d => d.builtin && d.content.trim().length > 0).length
      const customKnowledgeCount = docs.filter(d => !d.builtin && d.content.trim().length > 0).length
      const totalFilled = knowledgeFilled + customKnowledgeCount
      const status = profile.status === 'new' && totalFilled > 0
        ? 'ready'
        : profile.status === 'ready' && totalFilled === 0
          ? 'new'
          : profile.status
      return {
        id: def.manifest.id,
        name: def.manifest.name,
        shortName: def.manifest.shortName,
        badge: def.manifest.badge,
        icon: def.manifest.icon,
        accent: def.manifest.accent,
        description: def.manifest.description,
        enabled: cfg.enabled,
        pinned: cfg.pinned,
        engine: cfg.engine,
        status,
        conversationCount: countConversations(id),
        knowledgeFilled,
        knowledgeTotal: SPECIALIST_KNOWLEDGE_FILES.length,
        customKnowledgeCount,
        revision: cfg.revision,
      }
    })
  }

  detail(owner: string, accountId: string, id: string, conversationCount: number): SpecialistDetail {
    const def = this.definitions.get(id)
    if (!def) throw new Error(`未找到专业助手：${id}`)
    const cfg = this.readConfig(owner, accountId, id)
    const profile = this.readProfile(owner, accountId, id)
    const knowledge = this.readKnowledgeDocs(owner, accountId, id)
    const customRules = this.readCustomRules(owner, accountId, id)
    const knowledgeFilled = knowledge.filter(d => d.builtin && d.content.trim().length > 0).length
    const customKnowledgeCount = knowledge.filter(d => !d.builtin && d.content.trim().length > 0).length
    const totalFilled = knowledgeFilled + customKnowledgeCount
    const status = profile.status === 'new' && totalFilled > 0
      ? 'ready'
      : profile.status === 'ready' && totalFilled === 0
        ? 'new'
        : profile.status
    return {
      id: def.manifest.id,
      name: def.manifest.name,
      shortName: def.manifest.shortName,
      badge: def.manifest.badge,
      icon: def.manifest.icon,
      accent: def.manifest.accent,
      description: def.manifest.description,
      disclaimer: def.manifest.disclaimer,
      capabilities: [...def.manifest.capabilities],
      reviewScopes: [...def.manifest.reviewScopes],
      defaultEngine: def.manifest.defaultEngine,
      defaultStarterPrompts: [...def.manifest.starterPrompts],
      starterPrompts: [...cfg.starterPrompts],
      optionalMcpIds: [...cfg.optionalMcpIds],
      onboarding: def.manifest.onboarding,
      enabled: cfg.enabled,
      pinned: cfg.pinned,
      engine: cfg.engine,
      status,
      profile,
      role: def.role,
      workflow: def.workflow,
      customRules,
      knowledge,
      conversationCount,
      knowledgeFilled,
      knowledgeTotal: SPECIALIST_KNOWLEDGE_FILES.length,
      customKnowledgeCount,
      revision: cfg.revision,
      fingerprint: this.fingerprint(owner, accountId, id),
    }
  }

  updateConfig(
    owner: string,
    accountId: string,
    id: string,
    patch: {
      enabled?: boolean
      pinned?: boolean
      engine?: Engine
      optionalMcpIds?: string[]
      starterPrompts?: string[]
      customRules?: string
    },
  ): { config: SpecialistConfig, disabledNow: boolean } {
    const def = this.definitions.get(id)
    if (!def) throw new Error(`未找到专业助手：${id}`)
    const prev = this.readConfig(owner, accountId, id)
    const enabled = patch.enabled !== undefined ? Boolean(patch.enabled) : prev.enabled
    const pinned = !enabled
      ? false
      : patch.pinned !== undefined
        ? Boolean(patch.pinned)
        : (patch.enabled === true && !prev.enabled ? true : prev.pinned)
    const engine = patch.engine !== undefined
      ? ((ENGINES as readonly string[]).includes(patch.engine) ? patch.engine : prev.engine)
      : prev.engine
    const optionalMcpIds = patch.optionalMcpIds !== undefined
      ? [...new Set(patch.optionalMcpIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map(x => x.trim()))].slice(0, 16)
      : prev.optionalMcpIds
    const starterPrompts = patch.starterPrompts !== undefined
      ? patch.starterPrompts.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map(x => x.trim().slice(0, 200)).slice(0, 8)
      : prev.starterPrompts

    if (patch.customRules !== undefined) {
      const cleaned = patch.customRules.replace(/\r\n/g, '\n').trim()
      if (Buffer.byteLength(cleaned, 'utf8') > MAX_CUSTOM_RULES_BYTES) {
        throw new Error(`补充规则不能超过 ${MAX_CUSTOM_RULES_BYTES / 1024} KB`)
      }
      const target = this.customRulesPath(owner, accountId, id)
      assertNoSymlinkSegments(this.baseDir, target)
      if (!cleaned) {
        rmSync(target, { force: true })
      } else {
        atomicWriteUtf8(target, cleaned + '\n', this.baseDir)
      }
    }

    const next: SpecialistConfig = {
      enabled,
      pinned,
      engine,
      optionalMcpIds,
      starterPrompts: starterPrompts.length ? starterPrompts : [...def.manifest.starterPrompts],
      revision: prev.revision + 1,
      updatedAt: Date.now(),
    }
    atomicWriteUtf8(this.configPath(owner, accountId, id), JSON.stringify(next, null, 2) + '\n')
    return { config: next, disabledNow: prev.enabled && !next.enabled }
  }

  writeKnowledgeDoc(
    owner: string,
    accountId: string,
    id: string,
    file: string,
    content: string,
  ): SpecialistKnowledgeDoc {
    const def = this.definitions.get(id)
    if (!def) throw new Error(`未找到专业助手：${id}`)
    if (!isValidAnyKnowledgeFileName(file)) throw new Error('不支持的知识包文件名')
    const builtin = isValidKnowledgeFileName(file)
    const meta = builtin
      ? SPECIALIST_KNOWLEDGE_LABELS[file]
      : { title: file.slice(0, -3), hint: CUSTOM_DOC_HINT, maxBytes: MAX_CUSTOM_KNOWLEDGE_BYTES }
    const normalized = content.replace(/\r\n/g, '\n').trimEnd()
    const target = this.knowledgePath(owner, accountId, id, file)
    assertNoSymlinkSegments(this.baseDir, target)

    if (!normalized.trim()) {
      rmSync(target, { force: true })
      this.reconcileProfileAfterDocChange(owner, accountId, id, {
        clearProfileAnswers: file === '01-公司画像.md',
        changedFile: file,
      })
      this.bumpConfigRevision(owner, accountId, id)
      return {
        name: file,
        title: meta.title,
        hint: meta.hint,
        maxBytes: meta.maxBytes,
        content: '',
        bytes: 0,
        updatedAt: 0,
        builtin,
      }
    }

    if (!builtin && !existsSync(target)) {
      const existingCustom = this.readKnowledgeDocs(owner, accountId, id).filter(d => !d.builtin)
      if (existingCustom.length >= MAX_CUSTOM_KNOWLEDGE_DOCS) {
        throw new Error(`自定义知识文档最多保存 ${MAX_CUSTOM_KNOWLEDGE_DOCS} 份，请先删除旧文档`)
      }
    }

    const bytes = Buffer.byteLength(normalized + '\n', 'utf8')
    if (bytes > meta.maxBytes) {
      throw new Error(`「${meta.title}」内容超过 ${(meta.maxBytes / 1024).toFixed(0)} KB 上限`)
    }
    atomicWriteUtf8(target, normalized + '\n', this.baseDir)
    this.reconcileProfileAfterDocChange(owner, accountId, id, { changedFile: file })
    // 同步递增配置版本号，确保任何在用会话指纹立刻刷新
    this.bumpConfigRevision(owner, accountId, id)
    return {
      name: file,
      title: meta.title,
      hint: meta.hint,
      maxBytes: meta.maxBytes,
      content: normalized + '\n',
      bytes,
      updatedAt: fileMtimeMs(target),
      builtin,
    }
  }

  createCustomKnowledgeDoc(
    owner: string,
    accountId: string,
    id: string,
    rawTitle: string,
    content?: string,
    opts: { autoRename?: boolean } = {},
  ): SpecialistKnowledgeDoc {
    const def = this.definitions.get(id)
    if (!def) throw new Error(`未找到专业助手：${id}`)
    let file = normalizeCustomKnowledgeFileName(rawTitle)
    const dir = this.knowledgeDir(owner, accountId, id)
    assertNoSymlinkSegments(this.baseDir, dir)
    if (existsSync(join(dir, file))) {
      if (!opts.autoRename) {
        throw new Error(`已存在同名知识文档「${file.slice(0, -3)}」，请换一个名称或直接编辑原文档`)
      }
      const stem = sliceUtf16Safe(file.slice(0, -3), 48).trim()
      let found = ''
      for (let idx = 2; idx <= 30; idx++) {
        const candidate = `${stem} (${idx}).md`
        if (isValidCustomKnowledgeFileName(candidate) && !existsSync(join(dir, candidate))) {
          found = candidate
          break
        }
      }
      if (!found) throw new Error('同名知识文档过多，请先清理后再上传')
      file = found
    }
    const body = content && content.trim() ? content : `# ${file.slice(0, -3)}\n\n`
    return this.writeKnowledgeDoc(owner, accountId, id, file, body)
  }

  deleteKnowledgeDoc(
    owner: string,
    accountId: string,
    id: string,
    file: string,
  ): { deleted: boolean, builtin: boolean } {
    const def = this.definitions.get(id)
    if (!def) throw new Error(`未找到专业助手：${id}`)
    if (!isValidAnyKnowledgeFileName(file)) throw new Error('不支持的知识包文件名')
    const builtin = isValidKnowledgeFileName(file)
    const target = this.knowledgePath(owner, accountId, id, file)
    assertNoSymlinkSegments(this.baseDir, target)
    const existed = existsSync(target)
    rmSync(target, { force: true })
    this.reconcileProfileAfterDocChange(owner, accountId, id, {
      clearProfileAnswers: file === '01-公司画像.md',
      changedFile: file,
    })
    this.bumpConfigRevision(owner, accountId, id)
    return { deleted: existed, builtin }
  }

  resetKnowledgePack(owner: string, accountId: string, id: string): void {
    const def = this.definitions.get(id)
    if (!def) throw new Error(`未找到专业助手：${id}`)
    const dir = this.knowledgeDir(owner, accountId, id)
    if (existsSync(dir)) {
      assertNoSymlinkSegments(this.baseDir, dir)
      for (const entry of readdirSync(dir)) {
        if (isValidAnyKnowledgeFileName(entry)) {
          const full = join(dir, entry)
          const st = lstatSync(full, { throwIfNoEntry: false })
          if (st && !st.isSymbolicLink() && st.isFile()) {
            rmSync(full, { force: true })
          }
        }
      }
    }
    const customRulesTarget = this.customRulesPath(owner, accountId, id)
    assertNoSymlinkSegments(this.baseDir, customRulesTarget)
    rmSync(customRulesTarget, { force: true })
    const fresh: SpecialistProfile = { status: 'new', answers: {}, updatedAt: Date.now() }
    atomicWriteUtf8(this.profilePath(owner, accountId, id), JSON.stringify(fresh, null, 2) + '\n', this.baseDir)
    this.bumpConfigRevision(owner, accountId, id)
  }

  saveChatImageAttachment(
    owner: string,
    accountId: string,
    id: string,
    buf: Buffer,
    ext: '.png' | '.jpg' | '.webp' | '.gif',
  ): string {
    const def = this.definitions.get(id)
    if (!def) throw new Error(`未找到专业助手：${id}`)
    const dir = this.attachmentsDir(owner, accountId, id)
    assertNoSymlinkSegments(this.baseDir, dir)
    mkdirSync(dir, { recursive: true })
    assertNoSymlinkSegments(this.baseDir, dir)
    const now = Date.now()
    try {
      for (const entry of readdirSync(dir)) {
        if (!MANAGED_IMAGE_RE.test(entry)) continue
        const full = join(dir, entry)
        try {
          const st = lstatSync(full)
          if (!st.isSymbolicLink() && st.isFile() && now - st.mtimeMs > ATTACHMENT_TTL_MS) {
            rmSync(full, { force: true })
          }
        } catch {}
      }
    } catch {}
    const hash = createHash('sha256').update(buf).digest('hex').slice(0, 24)
    const filePath = join(dir, `img_${hash}${ext}`)
    assertNoSymlinkSegments(this.baseDir, filePath)
    const existing = lstatSync(filePath, { throwIfNoEntry: false })
    if (existing && (existing.isSymbolicLink() || !existing.isFile() || existing.nlink > 1)) {
      throw new Error('附件存储路径异常，已拒绝写入')
    }
    if (!existing) writeFileSync(filePath, buf)
    return filePath
  }

  saveQuickProfile(
    owner: string,
    accountId: string,
    id: string,
    answers: Record<string, string>,
    localDocsPath?: string,
  ): SpecialistProfile {
    const def = this.definitions.get(id)
    if (!def) throw new Error(`未找到专业助手：${id}`)
    const cleanAnswers: Record<string, string> = {}
    for (const q of def.manifest.onboarding.questions) {
      const val = typeof answers[q.id] === 'string' ? answers[q.id].trim().slice(0, 500) : ''
      if (val) cleanAnswers[q.id] = val
    }
    const cleanLocal = typeof localDocsPath === 'string' ? localDocsPath.trim().slice(0, 512) : ''
    const hasAnswers = Object.keys(cleanAnswers).length > 0
    if (!hasAnswers) {
      // 全部清空时直接删除 01-公司画像.md，绝不写入满是「（暂未填写）」的假模板；localDocsPath 仅保存在本地 profile.json
      this.deleteKnowledgeDoc(owner, accountId, id, '01-公司画像.md')
      if (cleanLocal) {
        return this.updateProfileMeta(owner, accountId, id, { localDocsPath: cleanLocal })
      }
      return this.readProfile(owner, accountId, id)
    }
    const prev = this.readProfile(owner, accountId, id)
    const next: SpecialistProfile = {
      ...prev,
      status: 'ready',
      answers: cleanAnswers,
      ...(cleanLocal ? { localDocsPath: cleanLocal } : { localDocsPath: undefined }),
      sourceMode: prev.sourceMode ?? 'manual',
      updatedAt: Date.now(),
    }
    atomicWriteUtf8(this.profilePath(owner, accountId, id), JSON.stringify(next, null, 2) + '\n', this.baseDir)
    // 严格遵守“仅作本地画像备注，绝不上传或外发”承诺：不把 localDocsPath 写入进入模型请求的 01-公司画像.md
    const md = renderProfileMarkdown(def.manifest, cleanAnswers)
    this.writeKnowledgeDoc(owner, accountId, id, '01-公司画像.md', md)
    return next
  }

  updateProfileMeta(
    owner: string,
    accountId: string,
    id: string,
    patch: Partial<SpecialistProfile>,
  ): SpecialistProfile {
    const def = this.definitions.get(id)
    if (!def) throw new Error(`未找到专业助手：${id}`)
    const prev = this.readProfile(owner, accountId, id)
    const next: SpecialistProfile = {
      ...prev,
      ...patch,
      updatedAt: Date.now(),
    }
    atomicWriteUtf8(this.profilePath(owner, accountId, id), JSON.stringify(next, null, 2) + '\n')
    return next
  }
}
