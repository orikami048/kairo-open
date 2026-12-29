import { extractSubjects, relevance } from './recall.ts'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export const DOMAINS = ['销售', '财务', '交付', '战略', '综合'] as const
export const ISSUE_TYPES = ['业务讨论', '进度汇报', '资金审批', '新任务派活', '紧急客诉', '卡点求助'] as const
export type Domain = string
export type IssueType = typeof ISSUE_TYPES[number]
export const PROTECTED_KNOWLEDGE_SCOPES = ['私人', '综合', 'memory'] as const

const RESERVED_DOMAIN_NAMES = new Set(['私人', '综合', '全局', '全部', 'auto', 'memory', '记忆文件'])

export function isProtectedKnowledgeScope(scope: string): boolean {
  const clean = typeof scope === 'string' ? scope.trim() : ''
  return clean === '私人' || clean === '综合' || clean.toLowerCase() === 'memory' || clean === '记忆文件'
}

export * from './policy/finance.ts'
export * from './policy/auto-guard.ts'
export * from './policy/emergency.ts'
export * from './policy/intake.ts'

export interface KnowledgeDoc {
  domain: Domain
  title: string
  summary: string
  keyPoints: string[]
  sourceCardId: string
}

const defaultFolders = ['销售', '财务', '综合', '私人']
const REGISTRY_FILE = '.domains.json'

interface DomainRegistry {
  domains: string[]
  knowledgeFolders: string[]
}

export function validFolder(name: string) {
  return typeof name === 'string' && name.length > 0 && name.length <= 32 && name.trim() === name &&
    !/[<>:"/\\|?*\x00-\x1f]|^\.|\.$|\.\./.test(name) &&
    !/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(name) &&
    !/^(memory|记忆文件|全局|全部|auto|__proto__|constructor|prototype)$/i.test(name)
}

function registryPath(baseDir: string) {
  const root = join(baseDir, 'knowledge')
  const path = join(root, REGISTRY_FILE)
  for (const target of [root, path]) {
    if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new InvalidKnowledgePath('拒绝知识库目录链接')
    }
  }
  return path
}

function dedupeFolders(list: readonly string[], allowPrivate: boolean) {
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of list) {
    if (!validFolder(item)) continue
    if (!allowPrivate && item === '私人') continue
    const key = item.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out
}

function normalizeDomains(list: readonly string[]) {
  const out = dedupeFolders(list, false)
  if (!out.includes('综合')) out.push('综合')
  return out
}

function normalizeKnowledgeFolders(list: readonly string[]) {
  const out = dedupeFolders(list, true)
  if (!out.includes('综合')) out.push('综合')
  if (!out.includes('私人')) out.push('私人')
  return out
}

function readRegistry(baseDir: string): DomainRegistry | null {
  const path = registryPath(baseDir)
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat || !stat.isFile()) return null
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<DomainRegistry>
    if (!Array.isArray(parsed.domains) || !Array.isArray(parsed.knowledgeFolders)) return null
    return {
      domains: normalizeDomains(parsed.domains.filter((x): x is string => typeof x === 'string')),
      knowledgeFolders: normalizeKnowledgeFolders(parsed.knowledgeFolders.filter((x): x is string => typeof x === 'string')),
    }
  } catch {
    return null
  }
}

function writeRegistry(baseDir: string, registry: DomainRegistry) {
  const path = registryPath(baseDir)
  const root = dirname(path)
  mkdirSync(root, { recursive: true })
  const data: DomainRegistry = {
    domains: normalizeDomains(registry.domains),
    knowledgeFolders: normalizeKnowledgeFolders(registry.knowledgeFolders),
  }
  const temp = join(root, randomUUID() + '.tmp')
  try {
    writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    renameSync(temp, path)
  } finally { rmSync(temp, { force: true }) }
}

function insertBeforeGeneral(list: string[], name: string) {
  if (list.some(item => item.toLowerCase() === name.toLowerCase())) return list
  const idx = list.indexOf('综合')
  if (idx >= 0) return [...list.slice(0, idx), name, ...list.slice(idx)]
  return [...list, name]
}

function safeDirectory(baseDir: string, domain: string) {
  if (!validFolder(domain)) throw new InvalidKnowledgePath('非法业务线名称，请使用 1–32 个字符，避开路径符号和保留名称')
  const root = join(baseDir, 'knowledge')
  const dir = join(root, domain)
  for (const path of [root, dir]) {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new InvalidKnowledgePath('拒绝知识库目录链接')
  }
  return dir
}

export class InvalidKnowledgePath extends Error {}

function documentPath(baseDir: string, scope: string, filename: string) {
  if (typeof filename !== 'string' || !filename.endsWith('.md') || filename.length <= 3 ||
      filename.includes('..') || /[<>:"/\\|?*\x00-\x1f]/.test(filename) ||
      /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *\./i.test(filename) ||
      (scope === 'memory' && !['decisions.md', 'declined.md'].includes(filename))) {
    throw new InvalidKnowledgePath('非法文档路径')
  }
  const dir = scope === 'memory' ? join(baseDir, scope) : safeDirectory(baseDir, scope)
  const path = resolve(dir, filename)
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink() || (stat && (!stat.isFile() || stat.nlink > 1))) {
    throw new InvalidKnowledgePath('拒绝文档链接')
  }
  return path
}

export function readKnowledgeFile(baseDir: string, scope: string, filename: string) {
  return readFileSync(documentPath(baseDir, scope, filename), 'utf8')
}

export function writeKnowledgeFile(baseDir: string, scope: string, filename: string, content: string) {
  const path = documentPath(baseDir, scope, filename)
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true })
  const temp = join(dir, randomUUID() + '.tmp')
  try {
    writeFileSync(temp, content, { flag: 'wx', mode: 0o600 })
    renameSync(temp, path)
  } finally { rmSync(temp, { force: true }) }
  return path
}

function date() {
  return new Date().toLocaleDateString('sv-SE')
}

export function saveKnowledgeDoc(baseDir: string, doc: KnowledgeDoc) {
  const dir = safeDirectory(baseDir, doc.domain)
  mkdirSync(dir, { recursive: true })
  const title = doc.title.replace(/[.<>:"/\\|?*\x00-\x1f]+/g, '-').slice(0, 80).trim() || '讨论'
  const body = [`# ${doc.title}`, '', doc.summary, '', ...doc.keyPoints.map(k => '- ' + k), '', `来源卡片 ${doc.sourceCardId}`, ''].join('\n')
  const stem = join(dir, `${date()}-${title}`)
  for (let i = 1; ; i++) {
    const path = stem + (i === 1 ? '' : '-' + i) + '.md'
    try {
      writeFileSync(path, body, { flag: 'wx' })
      return path
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    }
  }
}

export function listKnowledge(baseDir: string, domain: string) {
  const dir = safeDirectory(baseDir, domain)
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true })
    .filter(f => f.isFile() && /\.md$/i.test(f.name) && !/^readme\.md$/i.test(f.name))
    .map(f => f.name).sort().reverse()
}

export function listBusinessDomains(baseDir: string): string[] {
  const registry = readRegistry(baseDir)
  let domains = registry ? [...registry.domains] : [...DOMAINS]
  const root = join(baseDir, 'knowledge')
  const entries = lstatSync(root, { throwIfNoEntry: false })?.isDirectory()
    ? readdirSync(root, { withFileTypes: true }) : []
  for (const entry of entries) {
    if (!entry.isDirectory() || !validFolder(entry.name) || entry.name === '私人') continue
    if (domains.some(d => d.toLowerCase() === entry.name.toLowerCase())) continue
    if (listKnowledge(baseDir, entry.name).length > 0) {
      domains = insertBeforeGeneral(domains, entry.name)
    }
  }
  return normalizeDomains(domains)
}

export function knowledgeIndex(baseDir: string) {
  const root = join(baseDir, 'knowledge')
  const entries = lstatSync(root, { throwIfNoEntry: false })?.isDirectory()
    ? readdirSync(root, { withFileTypes: true }) : []
  const registry = readRegistry(baseDir)
  const baseFolders = registry ? registry.knowledgeFolders : defaultFolders
  const folders = new Map(baseFolders.map(name => [name, listKnowledge(baseDir, name)]))
  const seen = new Set(baseFolders.map(name => name.toLowerCase()))
  for (const entry of entries) {
    if (!entry.isDirectory() || !validFolder(entry.name) || seen.has(entry.name.toLowerCase())) continue
    const files = listKnowledge(baseDir, entry.name)
    if (files.length) {
      folders.set(entry.name, files)
      seen.add(entry.name.toLowerCase())
    }
  }
  return Object.fromEntries(folders)
}

export function createBusinessDomain(baseDir: string, rawName: string) {
  const name = typeof rawName === 'string' ? rawName.trim() : ''
  if (!validFolder(name)) {
    throw new InvalidKnowledgePath('非法业务线名称，请使用 1–32 个字符，避开路径符号和保留名称')
  }
  if (RESERVED_DOMAIN_NAMES.has(name) || RESERVED_DOMAIN_NAMES.has(name.toLowerCase())) {
    throw new InvalidKnowledgePath(`「${name}」为系统保留名称，不能作为自定义业务线创建`)
  }
  const currentDomains = listBusinessDomains(baseDir)
  const currentFolders = Object.keys(knowledgeIndex(baseDir))
  const existing = currentDomains.find(d => d.toLowerCase() === name.toLowerCase())
    ?? currentFolders.find(d => d.toLowerCase() === name.toLowerCase())
  if (existing) throw new InvalidKnowledgePath(`业务线「${existing}」已存在`)
  const dir = safeDirectory(baseDir, name)
  mkdirSync(dir, { recursive: true })
  const domains = insertBeforeGeneral(currentDomains, name)
  const knowledgeFolders = insertBeforeGeneral(currentFolders, name)
  writeRegistry(baseDir, { domains, knowledgeFolders })
  return { name, domains: listBusinessDomains(baseDir), knowledge: knowledgeIndex(baseDir) }
}

export function renameBusinessDomain(baseDir: string, rawFrom: string, rawTo: string) {
  const from = typeof rawFrom === 'string' ? rawFrom.trim() : ''
  const to = typeof rawTo === 'string' ? rawTo.trim() : ''
  if (!from || !to) throw new InvalidKnowledgePath('原名称和新名称不能为空')
  if (isProtectedKnowledgeScope(from)) {
    throw new InvalidKnowledgePath(`「${from}」为系统保护目录，不可重命名`)
  }
  if (!validFolder(from) || !validFolder(to)) {
    throw new InvalidKnowledgePath('非法业务线名称，请使用 1–32 个字符，避开路径符号和保留名称')
  }
  if (RESERVED_DOMAIN_NAMES.has(to) || RESERVED_DOMAIN_NAMES.has(to.toLowerCase())) {
    throw new InvalidKnowledgePath(`「${to}」为系统保留名称，不可使用`)
  }
  const currentDomains = listBusinessDomains(baseDir)
  const currentFolders = Object.keys(knowledgeIndex(baseDir))
  const actualFrom = currentDomains.find(d => d === from)
    ?? currentFolders.find(d => d === from)
    ?? currentDomains.find(d => d.toLowerCase() === from.toLowerCase())
    ?? currentFolders.find(d => d.toLowerCase() === from.toLowerCase())
  if (!actualFrom) throw new InvalidKnowledgePath(`业务线「${from}」不存在`)
  if (actualFrom === to) {
    return { from: actualFrom, to, domains: currentDomains, knowledge: knowledgeIndex(baseDir) }
  }
  const sameCaseInsensitive = actualFrom.toLowerCase() === to.toLowerCase()
  if (!sameCaseInsensitive) {
    const clash = currentDomains.find(d => d.toLowerCase() === to.toLowerCase())
      ?? currentFolders.find(d => d.toLowerCase() === to.toLowerCase())
    if (clash) throw new InvalidKnowledgePath(`业务线「${clash}」已存在`)
  }
  const fromDir = safeDirectory(baseDir, actualFrom)
  const toDir = safeDirectory(baseDir, to)
  if (existsSync(fromDir)) {
    if (sameCaseInsensitive) {
      const tempDir = join(baseDir, 'knowledge', `.rename-${randomUUID()}`)
      renameSync(fromDir, tempDir)
      renameSync(tempDir, toDir)
    } else {
      if (existsSync(toDir)) throw new InvalidKnowledgePath(`目标目录「${to}」已存在`)
      renameSync(fromDir, toDir)
    }
  } else if (currentFolders.includes(actualFrom)) {
    mkdirSync(toDir, { recursive: true })
  }
  const domains = currentDomains.includes(actualFrom)
    ? currentDomains.map(d => (d === actualFrom ? to : d))
    : insertBeforeGeneral(currentDomains, to)
  const knowledgeFolders = currentFolders.includes(actualFrom)
    ? currentFolders.map(d => (d === actualFrom ? to : d))
    : currentFolders
  writeRegistry(baseDir, { domains, knowledgeFolders })
  return { from: actualFrom, to, domains: listBusinessDomains(baseDir), knowledge: knowledgeIndex(baseDir) }
}

export function deleteBusinessDomain(baseDir: string, rawName: string) {
  const name = typeof rawName === 'string' ? rawName.trim() : ''
  if (!name) throw new InvalidKnowledgePath('请指定要删除的业务线名称')
  if (isProtectedKnowledgeScope(name)) {
    throw new InvalidKnowledgePath(`「${name}」为系统保护目录，不可删除`)
  }
  if (!validFolder(name)) {
    throw new InvalidKnowledgePath('非法业务线名称')
  }
  const currentDomains = listBusinessDomains(baseDir)
  const currentFolders = Object.keys(knowledgeIndex(baseDir))
  const actualName = currentDomains.find(d => d === name)
    ?? currentFolders.find(d => d === name)
    ?? currentDomains.find(d => d.toLowerCase() === name.toLowerCase())
    ?? currentFolders.find(d => d.toLowerCase() === name.toLowerCase())
  if (!actualName) throw new InvalidKnowledgePath(`业务线「${name}」不存在`)
  const dir = safeDirectory(baseDir, actualName)
  const deletedFiles = existsSync(dir) && lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()
    ? listKnowledge(baseDir, actualName).length : 0
  if (existsSync(dir)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
  const domains = currentDomains.filter(d => d !== actualName)
  const knowledgeFolders = currentFolders.filter(d => d !== actualName)
  writeRegistry(baseDir, { domains, knowledgeFolders })
  return { name: actualName, deletedFiles, domains: listBusinessDomains(baseDir), knowledge: knowledgeIndex(baseDir) }
}

export function deleteKnowledgeFile(baseDir: string, scope: string, filename: string) {
  if (scope === 'memory' || scope === '记忆文件') {
    throw new InvalidKnowledgePath('记忆文件不可删除')
  }
  const path = documentPath(baseDir, scope, filename)
  if (!existsSync(path)) throw new InvalidKnowledgePath('文档不存在')
  rmSync(path, { force: false })
}

export function renameKnowledgeFile(baseDir: string, scope: string, filename: string, rawTitle: string) {
  if (scope === 'memory' || scope === '记忆文件') {
    throw new InvalidKnowledgePath('记忆文件不可重命名')
  }
  const stripped = (typeof rawTitle === 'string' ? rawTitle.trim() : '').replace(/\.md$/i, '').trim()
  if (!stripped || stripped.length > 80) {
    throw new InvalidKnowledgePath('文档名称需为 1–80 个字符')
  }
  const clean = stripped.replace(/[.<>:"/\\|?*\x00-\x1f]+/g, '-').trim()
  if (!clean) throw new InvalidKnowledgePath('文档名称无效')
  const oldPath = documentPath(baseDir, scope, filename)
  if (!existsSync(oldPath)) throw new InvalidKnowledgePath('文档不存在')
  const nextFile = clean + '.md'
  const newPath = documentPath(baseDir, scope, nextFile)
  if (nextFile === filename) return { scope, file: filename }
  const sameCaseInsensitive = nextFile.toLowerCase() === filename.toLowerCase()
  if (!sameCaseInsensitive && existsSync(newPath)) {
    throw new InvalidKnowledgePath(`同名文档「${nextFile}」已存在`)
  }
  if (sameCaseInsensitive) {
    const temp = join(dirname(oldPath), randomUUID() + '.tmp')
    renameSync(oldPath, temp)
    renameSync(temp, newPath)
  } else {
    renameSync(oldPath, newPath)
  }
  return { scope, file: nextFile }
}

export function createKnowledgeFile(baseDir: string, scope: string, title: string, initialContent?: string) {
  const dir = safeDirectory(baseDir, scope)
  const stem = date() + '-' + title.replace(/[.<>:"/\\|?*\x00-\x1f]+/g, '-')
  const content = typeof initialContent === 'string' ? initialContent : '# ' + title + '\n\n'
  mkdirSync(dir, { recursive: true })
  const registry = readRegistry(baseDir)
  if (registry) {
    let changed = false
    let domains = registry.domains
    let knowledgeFolders = registry.knowledgeFolders
    if (scope !== '私人' && !domains.some(d => d.toLowerCase() === scope.toLowerCase())) {
      domains = insertBeforeGeneral(domains, scope)
      changed = true
    }
    if (!knowledgeFolders.some(d => d.toLowerCase() === scope.toLowerCase())) {
      knowledgeFolders = insertBeforeGeneral(knowledgeFolders, scope)
      changed = true
    }
    if (changed) writeRegistry(baseDir, { domains, knowledgeFolders })
  }
  for (let n = 1; ; n++) {
    const file = stem + (n === 1 ? '' : '-' + n) + '.md'
    try {
      writeFileSync(documentPath(baseDir, scope, file), content, { flag: 'wx', mode: 0o600 })
      return { scope, file, content }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
}

// 指定对象的规则与资料只在相关讨论中使用。一般性规则仍按业务和问题类型加载。
export function appliesTo(text: string, subjects: string[]) {
  const keys = extractSubjects(text).filter(k => !k.startsWith('员工:'))
  return keys.every(key => subjects.includes(key))
}

export function loadDomainKnowledge(baseDir: string, domain: Domain, maxChars = 4000,
  context?: { question: string, subjects: string[] }) {
  const docs: { file: string, text: string, score: number, mtimeMs: number }[] = []
  for (const file of listKnowledge(baseDir, domain)) {
    const raw = readKnowledgeFile(baseDir, domain, file).trim()
    if (!raw) continue
    if (context && !appliesTo(raw, context.subjects)) continue
    let mtimeMs = 0
    try { mtimeMs = lstatSync(documentPath(baseDir, domain, file)).mtimeMs } catch {}
    const updated = mtimeMs ? new Date(mtimeMs).toISOString().slice(0, 10) : ''
    const header = updated ? `[知识库 · ${file} · 更新 ${updated}]\n` : `[知识库 · ${file}]\n`
    docs.push({
      file,
      text: (header + raw).slice(0, maxChars),
      score: context ? relevance(context.question.slice(0, 240), file + '\n' + raw.slice(0, 2500)) : 0,
      mtimeMs,
    })
  }
  return docs
    .sort((a, b) => b.score - a.score || b.mtimeMs - a.mtimeMs)
    .map(doc => doc.text)
    .join('\n\n')
    .slice(0, Math.max(0, maxChars))
}

function appendMemory(baseDir: string, file: string, domain: Domain, item: string, sourceCardId: string) {
  const path = documentPath(baseDir, 'memory', file)
  const dir = join(baseDir, 'memory')
  mkdirSync(dir, { recursive: true })
  const marker = `（来源卡片 ${sourceCardId}）`
  const line = `- [${date()} | ${domain}] ${item.replace(/[\r\n]+/g, ' ')} ${marker}`
  const lines = existsSync(path) ? readFileSync(path, 'utf8').split('\n') : []
  const index = lines.findIndex(l => l.trimEnd().endsWith(marker))
  if (index < 0) appendFileSync(path, '\n' + line + '\n')
  else {
    lines[index] = line
    writeFileSync(path, lines.join('\n'))
  }
}

export function appendDecision(baseDir: string, domain: Domain, rule: string, sourceCardId: string) {
  appendMemory(baseDir, 'decisions.md', domain, rule, sourceCardId)
}

export function appendDeclined(baseDir: string, domain: Domain, item: string, sourceCardId: string) {
  appendMemory(baseDir, 'declined.md', domain, item, sourceCardId)
}

export function loadScopedMemory(baseDir: string, file: 'decisions.md' | 'declined.md', domain: Domain, maxChars = 1000, subjects?: string[]) {
  const path = documentPath(baseDir, 'memory', file)
  if (!existsSync(path)) return ''
  const scoped = readFileSync(path, 'utf8').split(/\r?\n/).filter(line => {
    const match = line.match(/^\s*-\s*`?\[[^|\]]+\|\s*([^\]]+)\]`?/)
    if (subjects && !appliesTo(line, subjects)) return false
    return match ? match[1].trim() === '全局' || match[1].trim() === domain : false
  })
  return scoped.reverse().join('\n').slice(0, Math.max(0, maxChars))
}
