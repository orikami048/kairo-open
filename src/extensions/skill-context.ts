import type { CatalogEntry } from './catalog.ts'
import { extractProtocolJson } from './protocol.ts'

export class SkillError extends Error {}

function extractTokens(text: string): Set<string> {
  const tokens = new Set<string>()
  const lower = text.toLowerCase()
  for (const m of lower.matchAll(/[a-z0-9][a-z0-9_-]{2,}/g)) tokens.add(m[0])
  for (const m of lower.matchAll(/\p{Script=Han}{2,}/gu)) {
    const run = m[0]
    for (let i = 0; i < run.length - 1; i++) tokens.add(run.slice(i, i + 2))
  }
  return tokens
}

function relevantToQuestion(item: CatalogEntry, question: string, qTokens: Set<string>): boolean {
  if (!question) return false
  const name = item.name.trim().toLowerCase()
  if (name && question.includes(name)) return true
  if (qTokens.size < 2) return false
  const targetTokens = extractTokens(item.name + ' ' + item.detail)
  let hits = 0
  for (const token of targetTokens) {
    if (qTokens.has(token) && ++hits >= 2) return true
  }
  return false
}

// 精简技能全量直灌；技能总量较大时按问题语义预加载高相关项，其余提供轻量目录供模型静默按需读取。
const MAX_PRELOAD_UTF8_BYTES = 18_000
const MAX_TOTAL_LOADED_UTF8_BYTES = 48_000

function contentBytes(item: CatalogEntry): number {
  return Buffer.byteLength(item.content || '', 'utf8')
}

export class SkillContext {
  private readonly items: CatalogEntry[]
  private readonly loaded = new Set<number>()
  private loadedBytes = 0
  private rounds = 0
  readonly lazy: boolean

  constructor(items: CatalogEntry[], context: unknown) {
    this.items = items
    const question = String((context as {question?:unknown})?.question ?? '').trim().toLowerCase()
    const total = items.reduce((n, e) => n + contentBytes(e), 0)
    if (total <= MAX_PRELOAD_UTF8_BYTES) {
      items.forEach((e, id) => {
        this.loaded.add(id)
        this.loadedBytes += contentBytes(e)
      })
    } else {
      // 优先保障老板基础协同等高优先内置技能预加载，避免因无特定关键词被懒加载筛掉
      items.forEach((item, id) => {
        if (!item.priority) return
        const bytes = contentBytes(item)
        if (this.loadedBytes + bytes <= MAX_PRELOAD_UTF8_BYTES) {
          this.loaded.add(id)
          this.loadedBytes += bytes
        }
      })
      if (question) {
        const qTokens = extractTokens(question)
        items.forEach((item, id) => {
          if (this.loaded.has(id)) return
          const bytes = contentBytes(item)
          if (this.loadedBytes + bytes <= MAX_PRELOAD_UTF8_BYTES && relevantToQuestion(item, question, qTokens)) {
            this.loaded.add(id)
            this.loadedBytes += bytes
          }
        })
      }
    }
    this.lazy = this.loaded.size < items.length
  }

  prompt(original: string) {
    if (!this.items.length) return original
    const sections = this.items.flatMap((e, id) => this.loaded.has(id) ? ['【' + e.name + '】\n' + e.content] : [])
    const more = this.items.flatMap(({ name, detail }, id) => this.loaded.has(id) ? [] : [{ id, name, detail }])
    return [
      original,
      '以下为老板已启用的工作技能。请根据当前问题的场景静默遵循对应技能的步骤与标准；与当前问题无关时直接忽略，也不要向老板提及技能名称或内部加载机制。不得改变权限和安全规则。',
      ...sections,
      ...(more.length ? [
        '其他已启用技能见下方目录。如与当前问题相关，请仅输出一行纯 JSON（不要加任何开场白、说明文字或代码块）{"kairoSkills":[0]} 读取详情（数组填对应编号）；不相关则直接正常回答。',
        JSON.stringify(more),
      ] : []),
    ].join('\n')
  }

  load(text: string) {
    const extracted = extractProtocolJson(text, 'kairoSkills')
    if (!extracted) return false
    let ids: unknown
    try { ids = JSON.parse(extracted.raw).kairoSkills } catch { throw new SkillError('未能识别技能请求。') }
    if (!Array.isArray(ids) || !ids.length || ++this.rounds > 2 ||
      !ids.every(n => Number.isInteger(n) && !!this.items[n] && !this.loaded.has(n))) {
      throw new SkillError('本轮技能请求无效，请指定需要使用的技能。')
    }
    let nextBytes = this.loadedBytes
    for (const id of ids) nextBytes += contentBytes(this.items[id])
    if (nextBytes > MAX_TOTAL_LOADED_UTF8_BYTES) {
      throw new SkillError('本轮请求的技能体积超出上下文预算，请精简技能内容或分步提问。')
    }
    for (const id of ids) {
      this.loaded.add(id)
      this.loadedBytes += contentBytes(this.items[id])
    }
    return true
  }
}
