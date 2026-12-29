import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Domain, IssueType } from '../knowledge.ts'
import type { MemoryTag } from './types.ts'
import type { Store } from '../store.ts'

export class TagsRepository {
  private readonly store: Pick<Store, 'baseDir'>

  constructor(store: Pick<Store, 'baseDir'>) { this.store = store }

  private get tagsPath() { return join(this.store.baseDir, 'memory', 'tags.json') }

  private tags(): MemoryTag[] {
    return existsSync(this.tagsPath) ? JSON.parse(readFileSync(this.tagsPath, 'utf8').replace(/^\uFEFF/, '')) : []
  }

  private writeTags(tags: MemoryTag[]) {
    mkdirSync(dirname(this.tagsPath), { recursive: true })
    const temp = this.tagsPath + '.tmp'
    writeFileSync(temp, JSON.stringify(tags, null, 2) + '\n')
    renameSync(temp, this.tagsPath)
  }

  resolveScopedTags(domain: Domain, issueType: IssueType) {
    const tags = this.tags().filter(t => t.active)
    return [[domain, issueType], [domain, '通用'], ['全局', issueType], ['全局', '通用']]
      .flatMap(([d, i]) => tags.filter(t => t.domain === d && t.issueType === i))
  }

  addTag(input: Pick<MemoryTag, 'domain' | 'issueType' | 'content'> & Partial<MemoryTag>) {
    const tags = this.tags()
    const now = new Date().toISOString()
    const { reviewDays: _legacyReviewDays, ...rest } = input
    const tag: MemoryTag = { id: randomUUID(), createdAt: now, updatedAt: now, active: true, ...rest }
    if (tags.some(t => t.id === tag.id)) throw new Error('标签 ID 重复')
    this.writeTags([...tags, tag])
    return tag
  }

  updateTag(id: string, patch: string | Partial<Omit<MemoryTag, 'id'>>) {
    const tags = this.tags()
    const tag = tags.find(t => t.id === id)
    if (!tag) return false
    if (typeof patch === 'string') {
      tag.content = patch
    } else {
      const { reviewDays: _legacyReviewDays, ...rest } = patch
      Object.assign(tag, rest)
    }
    tag.updatedAt = new Date().toISOString()
    this.writeTags(tags)
    return true
  }

  deleteTag(id: string) {
    const tags = this.tags()
    const remaining = tags.filter(t => t.id !== id)
    if (remaining.length === tags.length) return false
    this.writeTags(remaining)
    return true
  }

  renameTagDomain(from: Domain, to: Domain) {
    const tags = this.tags()
    let changed = 0
    for (const tag of tags) {
      if (tag.domain === from) {
        tag.domain = to
        changed++
      }
    }
    if (changed > 0) this.writeTags(tags)
    return changed
  }

  listTagsWithAging(_now = new Date()) {
    // 长期规则全自动永久有效，取消 90 天人工复查提醒，减少老板操作负担
    return this.tags().map(t => ({
      ...t, needsReview: false,
    }))
  }
}
