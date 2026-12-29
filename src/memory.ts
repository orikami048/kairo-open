import type { DatabaseSync } from 'node:sqlite'
import type { Domain, IssueType } from './knowledge.ts'
import type { Store, Task } from './store.ts'
import type { AgentTurnResult } from './codex.ts'
import { extractSubjects, relevance } from './recall.ts'
import { decideMemoryWrite, normalizeFactKey, privateTurn, timeDecay } from './memory-gate.ts'

export { privateTurn } from './memory-gate.ts'

// 本地摘录和原文分开。AI 历史答复绝不作为可召回事实注入上下文；知识库变更通过 knowledge_epochs 自动击穿旧会话与旧摘要。
export const memorySchema = `
CREATE TABLE IF NOT EXISTS chat_owners (
  message_id TEXT PRIMARY KEY, owner TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_items (
  id INTEGER PRIMARY KEY, owner TEXT NOT NULL, scope TEXT, domain TEXT NOT NULL, issue TEXT NOT NULL,
  subjects TEXT NOT NULL, source TEXT NOT NULL, kind TEXT NOT NULL, question TEXT NOT NULL,
  reply TEXT NOT NULL, weight INTEGER NOT NULL, created TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  fact_key TEXT NOT NULL DEFAULT '',
  knowledge_epoch INTEGER NOT NULL DEFAULT 0,
  domain_epochs TEXT NOT NULL DEFAULT '',
  superseded_by INTEGER
);
CREATE INDEX IF NOT EXISTS memory_topic ON memory_items(owner,domain,id DESC);
CREATE INDEX IF NOT EXISTS memory_thread ON memory_items(scope,weight DESC,id DESC);
CREATE UNIQUE INDEX IF NOT EXISTS memory_report ON memory_items(owner,source) WHERE kind='汇报';
CREATE TABLE IF NOT EXISTS memory_heads (
  scope TEXT PRIMARY KEY, owner TEXT NOT NULL, domain TEXT NOT NULL, issue TEXT NOT NULL, subjects TEXT NOT NULL,
  engine TEXT NOT NULL, usage INTEGER NOT NULL, summary TEXT NOT NULL, reason TEXT NOT NULL,
  switches INTEGER NOT NULL, updated TEXT NOT NULL,
  knowledge_epoch INTEGER NOT NULL DEFAULT 0,
  summary_version INTEGER NOT NULL DEFAULT 2
);
CREATE INDEX IF NOT EXISTS memory_owner ON memory_heads(owner,updated DESC);
CREATE TABLE IF NOT EXISTS knowledge_epochs (
  domain TEXT PRIMARY KEY,
  epoch INTEGER NOT NULL DEFAULT 0,
  fingerprint TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);
`

export const TURN_LIMIT = 15
export const INPUT_LIMIT = 64000
const SUMMARY_VERSION = 2
const clip = (s: string, n: number) => s.length <= n ? s : s.slice(0, n - 1) + '…'
const compact = (s: string) => s.replace(/https?:\/\/[^\s，。；]+/gi, '[链接]').replace(/\s+/g, ' ').trim()
const important = /(?:确认|决定|确定|改成|更新为|定为|取消|作废|底价|报价|截止|必须|负责|待办|跟进|计划|目标|下次|明天|周[一二三四五六日]|\d+[年月日万%元])/
const topics = (names: string[]) => names.filter(n => !n.startsWith('员工:'))
const keys = (names: string[]) => (topics(names).length ? topics(names) : [...names]).sort()
const conversationScope = (owner: string, id: string) => `web/${id}/${owner}`

type Item = {
  id: number, subjects: string, question: string, reply: string, created: string, source: string,
  kind: string, domain: Domain, issue: IssueType, weight: number,
  status?: string, fact_key?: string, knowledge_epoch?: number, domain_epochs?: string, current_epoch?: number, superseded_by?: number | null,
}
type Head = {
  scope: string, owner: string, domain: Domain, issue: IssueType, subjects: string, summary: string,
  engine: string, usage: number, reason: string, switches: number, updated: string,
  knowledge_epoch?: number, summary_version?: number,
}
export type Topic = { scope: string, owner: string, domain: Domain, issue: IssueType, subjects: string[] }
export type MemoryView = 'subjects' | 'sessions' | 'history'
export interface MemoryPrepareOptions {
  currentEpoch?: number
  currentEpochs?: Record<string, number>
  hasKnowledge?: boolean
  knowledgeChanged?: boolean
  nowMs?: number
}
const namesOf = (row: { subjects: string }): string[] => JSON.parse(row.subjects)

function parseDomainEpochs(raw?: string): Record<string, number> | undefined {
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out: Record<string, number> = {}
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'number' && Number.isFinite(v)) out[k] = v
      }
      return Object.keys(out).length ? out : undefined
    }
  } catch {}
  return undefined
}

// 较长的原文保留开头与关键句，防止金额或截止日在末尾被截掉。
function digest(s: string, limit: number) {
  if (s.length <= limit) return s
  const lines = s.split(/(?<=[。！？；])/)
  const tail = lines.slice(1).filter(line => important.test(line)).join('') || s
  const first = Math.floor(limit * 0.4)
  return s.slice(0, first) + '…' + tail.slice(-(limit - first - 1))
}

// 彻底切断 AI 自毒化循环：讨论轮次只保留老板原话，不回传旧 AI 回复；员工汇报仅携带结构化验真状态。
function excerpt(row: Item, short = false, currentEpoch?: number, currentEpochs?: Record<string, number>) {
  const savedEpochs = parseDomainEpochs(row.domain_epochs)
  let stale = typeof currentEpoch === 'number' && currentEpoch > 0 && (row.knowledge_epoch ?? 0) < currentEpoch
  if (!stale && savedEpochs && currentEpochs) {
    for (const [d, ep] of Object.entries(savedEpochs)) {
      if ((currentEpochs[d] ?? 0) > ep) {
        stale = true
        break
      }
    }
  }
  return {
    time: row.created,
    source: row.source,
    kind: row.kind,
    text: digest(row.question, short ? 200 : 360),
    ...(row.kind === '汇报' && row.reply ? { verifyStatus: row.reply } : {}),
    ...(stale ? { beforeKnowledgeUpdate: true } : {}),
  }
}

function matches(requested: string[], available: string[]) {
  // 查客户时不能只靠共享员工命中另一位客户。跨客户合并讨论只在明确询问双方时返回。
  const wanted = keys(requested)
  if (!wanted.length) return !available.length
  if (!wanted.some(key => available.includes(key))) return false
  return topics(available).every(key => !wanted.some(w => w.split(':')[0] === key.split(':')[0]) || wanted.includes(key))
}

function ensureMemoryMigrations(db: DatabaseSync) {
  const itemCols = new Set((db.prepare('PRAGMA table_info(memory_items)').all() as Array<{ name: string }>).map(c => c.name))
  if (!itemCols.has('status')) db.exec("ALTER TABLE memory_items ADD COLUMN status TEXT NOT NULL DEFAULT 'active'")
  if (!itemCols.has('fact_key')) db.exec("ALTER TABLE memory_items ADD COLUMN fact_key TEXT NOT NULL DEFAULT ''")
  if (!itemCols.has('knowledge_epoch')) db.exec('ALTER TABLE memory_items ADD COLUMN knowledge_epoch INTEGER NOT NULL DEFAULT 0')
  if (!itemCols.has('domain_epochs')) db.exec("ALTER TABLE memory_items ADD COLUMN domain_epochs TEXT NOT NULL DEFAULT ''")
  if (!itemCols.has('superseded_by')) db.exec('ALTER TABLE memory_items ADD COLUMN superseded_by INTEGER')

  const headCols = new Set((db.prepare('PRAGMA table_info(memory_heads)').all() as Array<{ name: string }>).map(c => c.name))
  if (!headCols.has('knowledge_epoch')) db.exec('ALTER TABLE memory_heads ADD COLUMN knowledge_epoch INTEGER NOT NULL DEFAULT 0')
  if (!headCols.has('summary_version')) db.exec('ALTER TABLE memory_heads ADD COLUMN summary_version INTEGER NOT NULL DEFAULT 1')

  db.exec(`CREATE TABLE IF NOT EXISTS knowledge_epochs (
    domain TEXT PRIMARY KEY,
    epoch INTEGER NOT NULL DEFAULT 0,
    fingerprint TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  )`)
}

export class BusinessMemory {
  private readonly db: DatabaseSync
  private current?: Topic & { updated: string }

  constructor(db: DatabaseSync) {
    this.db = db
    ensureMemoryMigrations(db)
  }

  getKnowledgeEpoch(domain: Domain): number {
    const row = this.db.prepare('SELECT epoch FROM knowledge_epochs WHERE domain=?').get(domain) as { epoch?: number } | undefined
    return row?.epoch ?? 0
  }

  getAllKnowledgeEpochs(): Record<string, number> {
    const rows = this.db.prepare('SELECT domain, epoch FROM knowledge_epochs').all() as Array<{ domain: string, epoch: number }>
    const map: Record<string, number> = {}
    for (const r of rows) map[r.domain] = r.epoch
    return map
  }

  getConversationHead(owner: string, conversationId: string): { domain: Domain, issue: IssueType, subjects: string[], updated: string } | undefined {
    const row = this.db.prepare('SELECT domain,issue,subjects,updated FROM memory_heads WHERE scope=? AND owner=?')
      .get(conversationScope(owner, conversationId), owner) as Pick<Head, 'domain' | 'issue' | 'subjects' | 'updated'> | undefined
    return row && { ...row, subjects: namesOf(row) }
  }

  // 自动指纹比对：无论通过网页、MCP、卡片还是直接改硬盘 Markdown 文件，变动都会立刻递增 epoch 并切断旧模型会话。
  syncKnowledgeEpoch(domain: Domain, fingerprint: string, now = new Date().toISOString()) {
    const existing = this.db.prepare('SELECT epoch, fingerprint, updated_at FROM knowledge_epochs WHERE domain=?')
      .get(domain) as { epoch: number, fingerprint: string, updated_at: string } | undefined
    if (!existing) {
      const initial = fingerprint ? 1 : 0
      this.db.prepare('INSERT INTO knowledge_epochs(domain, epoch, fingerprint, updated_at) VALUES (?,?,?,?)')
        .run(domain, initial, fingerprint, now)
      return { epoch: initial, changed: false, updatedAt: now }
    }
    if (existing.fingerprint === fingerprint) {
      return { epoch: existing.epoch, changed: false, updatedAt: existing.updated_at }
    }
    const next = existing.epoch + 1
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('UPDATE knowledge_epochs SET epoch=?, fingerprint=?, updated_at=? WHERE domain=?')
        .run(next, fingerprint, now, domain)
      // 立即清除该业务线下所有旧模型会话，防止续接旧对话里缓存的过期知识
      this.db.prepare('DELETE FROM sessions WHERE scope_key IN (SELECT scope FROM memory_heads WHERE domain=?)').run(domain)
      this.db.prepare('DELETE FROM sessions WHERE instr(scope_key, ?) > 0').run(`:${domain}:`)
      // 桌面窗口的 CLI 也可能缓存了此前挂载的副业务线。
      this.db.prepare(`DELETE FROM sessions WHERE scope_key GLOB 'web/*' AND EXISTS (
        SELECT 1 FROM runtime_meta r, json_each(CASE WHEN json_valid(r.value) THEN r.value END, '$.epochs') e
        WHERE r.key='conv-kb:' || sessions.scope_key AND e.key=? AND e.value<?
      )`).run(domain, next)
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
    return { epoch: next, changed: true, updatedAt: now }
  }

  excludeBySource(owner: string, source: string) {
    if (!owner || !source) return 0
    const affected = this.db.prepare("SELECT DISTINCT scope FROM memory_items WHERE owner=? AND source=? AND kind='讨论' AND status='active'")
      .all(owner, source) as Array<{ scope: string | null }>
    const res = this.db.prepare("UPDATE memory_items SET status='excluded' WHERE owner=? AND source=? AND kind='讨论' AND status='active'")
      .run(owner, source)
    const allEpochs = this.getAllKnowledgeEpochs()
    for (const { scope } of affected) {
      if (!scope) continue
      const head = this.db.prepare('SELECT domain FROM memory_heads WHERE scope=?').get(scope) as { domain?: Domain } | undefined
      const summary = JSON.stringify(this.summarize(scope, {
        currentEpoch: head?.domain ? (allEpochs[head.domain] ?? 0) : undefined,
        currentEpochs: allEpochs,
      }))
      this.db.prepare('UPDATE memory_heads SET summary=?, summary_version=? WHERE scope=?')
        .run(summary, SUMMARY_VERSION, scope)
    }
    return Number(res.changes ?? 0)
  }

  topic(owner: string, domain: Domain, issue: IssueType, question: string, auto = true, cardSubjects?: string[], conversation?: string): Topic {
    const webScope = conversation && conversationScope(owner, conversation)
    let subjects = extractSubjects(question)
    if (!subjects.length) {
      const followUp = !cardSubjects && /^(?:那|他|她|它|这个|这家|该客户|该项目|刚才|接着|继续|再说|还有呢|底价呢|进展呢|然后呢)/.test(question)
      const inheritDomain = auto && domain === '综合'
      if (followUp || (conversation && inheritDomain)) {
        // 以收到消息的顺序解析指代，避免 B 还在推演时“底价呢”落到上一个 A。
        const current = this.current?.owner === owner && (webScope ? this.current.scope === webScope : !this.current.scope.startsWith('web/')) ? this.current : undefined
        const last = current ?? (conversation ? this.getConversationHead(owner, conversation)
          : this.db.prepare("SELECT * FROM memory_heads WHERE owner=? AND scope NOT GLOB 'web/*' ORDER BY updated DESC,rowid DESC LIMIT 1")
            .get(owner) as Head | undefined)
        if (last && conversation && inheritDomain) domain = last.domain
        if (followUp && last && (inheritDomain || domain === last.domain) && Date.now() - Date.parse(last.updated) < 3600000) {
          domain = last.domain
          subjects = typeof last.subjects === 'string' ? JSON.parse(last.subjects) : last.subjects
          if (issue === '业务讨论') issue = last.issue
        }
      }
      if (cardSubjects) subjects = cardSubjects
    } else if (auto && domain === '综合') {
      const lines = this.db.prepare(`SELECT DISTINCT m.domain FROM memory_items m JOIN json_each(m.subjects) j
        WHERE m.owner=? AND m.status='active' AND j.value=? LIMIT 2`).all(owner, keys(subjects)[0])
      if (lines.length === 1) domain = lines[0].domain as Domain
    }
    const scope = webScope || [owner, domain, issue, ...keys(subjects)].join(':')
    const topic = { owner, domain, issue, subjects, scope }
    if (!privateTurn(question)) this.current = { ...topic, updated: new Date().toISOString() }
    return topic
  }

  report(owner: string, t: Task, fullText: string) {
    if (privateTurn(compact(fullText))) {
      this.db.prepare("DELETE FROM memory_items WHERE owner=? AND source=? AND kind='汇报'").run(owner, t.id)
      return
    }
    const body = t.ownerName === t.ownerOpenId ? t.stateCard.replace(t.ownerOpenId, '员工') : t.stateCard
    const names = extractSubjects(fullText)
    if (t.ownerName && t.ownerName !== t.ownerOpenId) names.push('员工:' + t.ownerName.toUpperCase())
    const statement = clip(compact(body.replace(/\n(?:verified|unverified_claim|blocked|in_progress) · 证据 \d+ 项$/, '')), 900)
    const epoch = this.getKnowledgeEpoch(t.domain)
    const factKey = normalizeFactKey(names, statement)
    this.db.prepare(`INSERT INTO memory_items(owner,domain,issue,subjects,source,kind,question,reply,weight,created,status,fact_key,knowledge_epoch)
      VALUES (?,?,?,?,?,'汇报',?,?,1,?,'active',?,?) ON CONFLICT(owner,source) WHERE kind='汇报' DO UPDATE SET
      subjects=excluded.subjects, question=excluded.question, reply=excluded.reply, created=excluded.created,
      status='active', fact_key=excluded.fact_key, knowledge_epoch=excluded.knowledge_epoch`)
      .run(owner, t.domain, t.issueType, JSON.stringify([...new Set(names)]), t.id, statement, t.verifyStatus, new Date().toISOString(), factKey, epoch)
  }

  private isRowStale(row: Item, currentEpoch?: number, currentEpochs?: Record<string, number>): boolean {
    if (typeof currentEpoch === 'number' && currentEpoch > 0 && (row.knowledge_epoch ?? 0) < currentEpoch) return true
    const saved = parseDomainEpochs(row.domain_epochs)
    if (saved && currentEpochs) {
      for (const [d, ep] of Object.entries(saved)) {
        if ((currentEpochs[d] ?? 0) > ep) return true
      }
    }
    return false
  }

  private summarize(scope: string, opts: { currentEpoch?: number, currentEpochs?: Record<string, number>, dropPreEpoch?: boolean } = {}) {
    // 同一窗口可跨业务线，摘录需与自身业务线及该轮所有已挂载副业务线的版本比较。
    const perDomain = scope.startsWith('web/') && (opts.currentEpoch !== undefined || opts.currentEpochs !== undefined)
    const args: (string | number)[] = [scope]
    let query = perDomain
      ? `SELECT m.*, coalesce(k.epoch,0) AS current_epoch FROM memory_items m
         LEFT JOIN knowledge_epochs k ON k.domain=m.domain WHERE m.scope=? AND m.status='active'`
      : "SELECT * FROM memory_items WHERE scope=? AND status='active'"
    if (opts.dropPreEpoch && opts.currentEpoch) {
      if (perDomain) query += ' AND m.knowledge_epoch >= coalesce(k.epoch,0)'
      else {
        query += ' AND knowledge_epoch >= ?'
        args.push(opts.currentEpoch)
      }
    }
    const allEpochs = opts.currentEpochs ?? this.getAllKnowledgeEpochs()
    const recent = this.db.prepare(`${query} ORDER BY id DESC LIMIT 4`).all(...args) as Item[]
    const facts = this.db.prepare(`${query} AND weight>0 ORDER BY weight DESC,id DESC LIMIT 12`)
      .all(...args) as Item[]
    const first = this.db.prepare(`${query} ORDER BY id LIMIT 1`).get(...args) as Item | undefined
    const byId = new Map<number, Item>()
    const used = new Set<string>()
    for (const item of [...recent, ...(first ? [first] : []), ...facts]) {
      if (opts.dropPreEpoch && this.isRowStale(item, item.current_epoch ?? opts.currentEpoch, allEpochs)) continue
      const dedupeKey = item.fact_key || item.question
      if (used.has(dedupeKey)) continue
      byId.set(item.id, item)
      used.add(dedupeKey)
      if (byId.size === 9) break
    }
    return [...byId.values()].sort((a, b) => a.id - b.id).map(row => excerpt(row, true, row.current_epoch ?? opts.currentEpoch, allEpochs))
  }

  private recall(t: Topic, question: string, skip: Set<string>, opts: MemoryPrepareOptions = {}) {
    const scored: { score: number, row: Item }[] = []
    const seenFacts = new Set<string>()
    const query = clip(question, 240)
    const nowMs = opts.nowMs ?? Date.now()
    const currentEpoch = opts.currentEpoch ?? this.getKnowledgeEpoch(t.domain)
    const allEpochs = opts.currentEpochs ?? this.getAllKnowledgeEpochs()
    const dropPreEpochGeneral = !!opts.hasKnowledge && currentEpoch > 0 && !t.subjects.length
    const rows = this.db.prepare(`SELECT * FROM memory_items WHERE owner=? AND domain=?
      AND status='active' AND superseded_by IS NULL
      AND (subjects='[]')=? ORDER BY id DESC`).iterate(t.owner, t.domain, Number(!t.subjects.length))
    for (const item of rows) {
      const row = item as Item
      if (skip.has(row.source) || !matches(t.subjects, namesOf(row))) continue
      // 知识库已更新时，屏蔽更新前的无主体通用政策闲聊（包括其挂载的副业务线已更新），确保旧讨论压不倒新文档
      if (dropPreEpochGeneral && this.isRowStale(row, currentEpoch, allEpochs)) continue
      const dedupeKey = row.fact_key || row.question
      if (seenFacts.has(dedupeKey)) continue
      const rawScore = relevance(query, row.question) + (t.subjects.length ? 10 : 0)
      if (!rawScore) continue
      seenFacts.add(dedupeKey)
      const decay = timeDecay(row.created, nowMs)
      const score = (rawScore + row.weight) * decay
      scored.push({ score, row })
      scored.sort((a, b) => b.score - a.score || b.row.id - a.row.id)
      if (scored.length > 5) scored.pop()
    }
    return scored.map(({ row }) => excerpt(row, false, currentEpoch, allEpochs))
  }

  prepare(store: Store, t: Topic, engine: string, question: string, limit = INPUT_LIMIT, opts: MemoryPrepareOptions = {}) {
    const head = this.db.prepare('SELECT * FROM memory_heads WHERE scope=?').get(t.scope) as Head | undefined
    const id = store.session(t.scope)
    const currentEpoch = opts.currentEpoch ?? this.getKnowledgeEpoch(t.domain)
    const currentEpochs = opts.currentEpochs ?? this.getAllKnowledgeEpochs()
    const epochChanged = opts.knowledgeChanged || (head?.domain === t.domain && currentEpoch > 0 && (head.knowledge_epoch ?? 0) !== currentEpoch)
    const reason = epochChanged ? '知识库已更新'
      : !head ? ''
      : head.engine !== engine ? '切换执行器'
      : head.usage >= limit ? '用量达到阈值'
      : !id && engine === 'default' ? '重新开启会话' : ''
    const dropPreEpoch = !!opts.hasKnowledge && currentEpoch > 0 && !t.subjects.length
    const needsRebuild = epochChanged || (!!head && ((head.summary_version ?? 1) < SUMMARY_VERSION || dropPreEpoch))
    const handover: ReturnType<typeof excerpt>[] = !head ? []
      : needsRebuild ? this.summarize(t.scope, { currentEpoch, currentEpochs, dropPreEpoch })
      : JSON.parse(head.summary)
    const archive = this.recall(t, question, new Set(handover.map(item => item.source)), { ...opts, currentEpoch, currentEpochs })
    return {
      reason,
      resume: reason || (!head && engine !== 'default') ? undefined : id,
      memory: { subjects: t.subjects, handover, archive },
    }
  }

  commit(store: Store, t: Topic, source: string, question: string, reply: string, result: AgentTurnResult,
    engine: string, reason: string, pendingRule = false, knowledgeEpoch?: number,
    opts?: { domainEpochs?: Record<string, number>, forceExclude?: boolean }) {
    const now = new Date().toISOString()
    const { scope, owner, domain, issue } = t
    const names = JSON.stringify(t.subjects)
    const usage = Math.max(0, Math.ceil((result.usage?.input || 0) + (result.usage?.output || 0)))
    const allCurrentEpochs = this.getAllKnowledgeEpochs()
    const epoch = knowledgeEpoch ?? allCurrentEpochs[domain] ?? 0
    // 并发防护：若本轮执行期间任意已挂载业务线知识库已更新，严禁把旧 CLI 会话写回 sessions
    const startEpochs = opts?.domainEpochs
    let staleDuringRun = false
    if (startEpochs) {
      for (const [d, startEp] of Object.entries(startEpochs)) {
        if ((allCurrentEpochs[d] ?? 0) > startEp) {
          staleDuringRun = true
          break
        }
      }
    } else if ((allCurrentEpochs[domain] ?? 0) > epoch) {
      staleDuringRun = true
    }
    const effectiveReason = staleDuringRun ? '知识库已更新' : reason
    const domainEpochsJson = startEpochs && Object.keys(startEpochs).length ? JSON.stringify(startEpochs) : ''
    const decision = decideMemoryWrite({ question, reply, pendingRule })
    const excluded = Boolean(opts?.forceExclude) || decision !== 'episode'
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (effectiveReason || !result.sessionId || excluded || staleDuringRun)
        this.db.prepare('DELETE FROM sessions WHERE scope_key=?').run(scope)
      if (!excluded) {
        if (result.sessionId && !staleDuringRun) store.rememberSession(scope, result.sessionId)
        const storedQuestion = digest(compact(question), 1600)
        const factKey = normalizeFactKey(t.subjects, storedQuestion)
        const inserted = this.db.prepare(`INSERT INTO memory_items(owner,scope,domain,issue,subjects,source,kind,question,reply,weight,created,status,fact_key,knowledge_epoch,domain_epochs)
          VALUES(?,?,?,?,?,?,'讨论',?,'',?,?,'active',?,?,?)`).run(
            owner, scope, domain, issue, names, source, storedQuestion,
            important.test(question) ? 2 : 0, now, factKey, epoch, domainEpochsJson,
          )
        const newId = Number(inserted.lastInsertRowid)
        // 同范围同业务线重复提问自动替代旧条目，防止跨业务线重复提问误覆盖另一条
        if (factKey && newId > 0) {
          this.db.prepare(`UPDATE memory_items SET status='superseded', superseded_by=?
            WHERE owner=? AND scope=? AND domain=? AND kind='讨论' AND status='active' AND fact_key=? AND id<>?`)
            .run(newId, owner, scope, domain, factKey, newId)
        }
        const summary = JSON.stringify(this.summarize(scope, { currentEpoch: epoch, currentEpochs: allCurrentEpochs }))
        this.db.prepare(`INSERT INTO memory_heads(scope,owner,domain,issue,subjects,engine,usage,summary,reason,switches,updated,knowledge_epoch,summary_version)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(scope) DO UPDATE SET domain=excluded.domain, issue=excluded.issue,
          subjects=excluded.subjects, engine=excluded.engine, usage=excluded.usage,
          summary=excluded.summary, reason=CASE WHEN excluded.reason='' THEN reason ELSE excluded.reason END,
          switches=switches+excluded.switches, updated=excluded.updated,
          knowledge_epoch=excluded.knowledge_epoch, summary_version=excluded.summary_version`)
          .run(scope, owner, domain, issue, names, engine, usage, summary, effectiveReason, Number(!!effectiveReason), now, epoch, SUMMARY_VERSION)
      }
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  browse(owner: string, view: MemoryView, q = '', offset = 0, subject = '', domain = '') {
    const size = 20
    const page = (rows: Record<string, unknown>[]) => ({ rows: rows.slice(0, size), more: rows.length > size })
    if (view === 'history') {
      // 旧库没有身份列。仅在本机手动搜索中展示，绝不回填给模型。
      return page(this.db.prepare(`SELECT m.id,m.sender,m.text,m.domain,m.created_at created,m.channel,o.owner IS NULL legacy
        FROM chat_messages m LEFT JOIN chat_owners o ON m.id=o.message_id
        WHERE (o.owner IS NULL OR o.owner=?) AND instr(lower(m.text),lower(?))>0
        ORDER BY m.created_at DESC,m.rowid DESC LIMIT ? OFFSET ?`).all(owner, q, size + 1, offset))
    }
    if (view === 'sessions') {
      const rows = this.db.prepare(`SELECT h.domain,h.issue,h.subjects,h.engine,h.usage,h.summary,h.reason,h.switches,h.updated,
        coalesce(s.turn_count,0) turns FROM memory_heads h LEFT JOIN sessions s ON h.scope=s.scope_key
        WHERE h.owner=? AND instr(lower(h.domain||h.issue||h.subjects||h.summary),lower(?))>0
        ORDER BY h.updated DESC,h.rowid DESC LIMIT ? OFFSET ?`).all(owner, q, size + 1, offset)
      return page(rows.map(r => ({ ...r, subjects: JSON.parse(String(r.subjects)), summary: JSON.parse(String(r.summary)) })))
    }
    if (subject) {
      return page(this.db.prepare(`SELECT m.source,m.domain,m.issue,m.kind,m.question,m.reply,m.created
        FROM memory_items m JOIN json_each(m.subjects) j
        WHERE m.owner=? AND m.status='active' AND m.domain=? AND j.value=? AND instr(lower(m.question||m.reply),lower(?))>0
        ORDER BY m.created DESC,m.id DESC LIMIT ? OFFSET ?`).all(owner, domain, subject, q, size + 1, offset))
    }
    return page(this.db.prepare(`WITH grouped AS (
      SELECT j.value subject,m.domain,m.question,m.created,
      count(*) OVER (PARTITION BY j.value,m.domain) total,
      row_number() OVER (PARTITION BY j.value,m.domain ORDER BY m.created DESC,m.id DESC) pos
      FROM memory_items m JOIN json_each(m.subjects) j WHERE m.owner=? AND m.status='active' AND instr(lower(j.value||m.domain),lower(?))>0)
      SELECT subject,domain,question,created,total FROM grouped WHERE pos=1
      ORDER BY created DESC,subject,domain LIMIT ? OFFSET ?`).all(owner, q, size + 1, offset))
  }
}
