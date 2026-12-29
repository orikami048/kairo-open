import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import {
  appliesTo,
  listKnowledge,
  loadDomainKnowledge,
  loadScopedMemory,
  readKnowledgeFile,
  validFolder,
} from './knowledge.ts'
import type { Domain, IssueType } from './knowledge.ts'
import { INPUT_LIMIT, privateTurn } from './memory.ts'
import type { Topic } from './memory.ts'
import type { PendingCard, Store } from './store.ts'
import type { Engine } from './codex.ts'

export function computeDomainKnowledgeFingerprint(store: Store, domain: Domain): { fingerprint: string, hasDocs: boolean } {
  const hash = createHash('sha256')
  const files = listKnowledge(store.baseDir, domain).sort()
  let hasDocs = false
  for (const file of files) {
    const content = readKnowledgeFile(store.baseDir, domain, file).trim()
    if (!content) continue
    // 忽略纯默认占位 README（如仅有标题与一句提示），避免空骨架误触发屏蔽讨论
    const isPlaceholder = file.toLowerCase() === 'readme.md' && content.length < 80
    if (!isPlaceholder) hasDocs = true
    let mtime = ''
    try { mtime = String(Math.floor(statSync(join(store.baseDir, 'knowledge', domain, file)).mtimeMs)) } catch {}
    hash.update(`doc:${file}\0${mtime}\0${content}\0`)
  }
  const activeTags = store.listTagsWithAging()
    .filter(t => t.active && (t.domain === domain || t.domain === '全局'))
    .map(t => `${t.id}:${t.domain}:${t.issueType}:${t.content}`)
    .sort()
  for (const line of activeTags) hash.update(`tag:${line}\0`)
  return { fingerprint: hasDocs || activeTags.length ? hash.digest('hex').slice(0, 32) : '', hasDocs }
}

export interface BusinessContextInput {
  store: Store
  owner: string
  domain: Domain
  issueType: IssueType
  question: string
  engine: Engine
  topic?: Topic
  inherit?: boolean
  cardSubjects?: string[]
  conversationId?: string
  secondaryDomains?: readonly Domain[]
  sourceMessageId?: string
  previous?: PendingCard
  memoryInputLimit?: number
  knowledgeMaxChars?: number
  nowMs?: number
}

type ConversationKnowledge = {
  epochs: Record<string, number>
  fp: string
  changedAt: number
}

function readConversationKnowledge(value: string | undefined): ConversationKnowledge | undefined {
  if (!value) return
  try {
    const prev = JSON.parse(value) as ConversationKnowledge
    if (prev?.epochs && typeof prev.epochs === 'object' && !Array.isArray(prev.epochs)
      && Object.entries(prev.epochs).every(([d, epoch]) => validFolder(d) && Number.isInteger(epoch))) return prev
  } catch { /* 旧记录无法解析时重新建立基线 */ }
}

function syncContextKnowledge(input: BusinessContextInput, topic: Topic, routedDomains: Domain[]) {
  const { store, conversationId } = input
  const key = conversationId && 'conv-kb:' + topic.scope
  const prev = key ? readConversationKnowledge(store.getMeta(key)) : undefined
  // CLI 可能仍记得此前挂载过的业务线。继续检查其版本，但只加载本轮路由的正文和标签。
  const tracked = new Set([...routedDomains, ...Object.keys(prev?.epochs ?? {})])
  const domainEpochs: Record<string, number> = {}
  const domainUpdatedAt: Record<string, number> = {}
  const domainsWithDocs = new Set<Domain>()
  const composite = createHash('sha256')
  const now = input.nowMs ?? Date.now()
  const syncTime = new Date(now).toISOString()
  for (const d of tracked) {
    const { fingerprint, hasDocs } = computeDomainKnowledgeFingerprint(store, d)
    const { epoch, updatedAt } = store.memory.syncKnowledgeEpoch(d, fingerprint, syncTime)
    domainEpochs[d] = epoch
    domainUpdatedAt[d] = Date.parse(updatedAt)
    if (hasDocs) domainsWithDocs.add(d)
    if (routedDomains.includes(d)) composite.update(JSON.stringify([d, fingerprint, epoch]))
  }

  // 路由增减、主副互换都可能改变复合指纹，只有窗口已用过的知识版本递增才切断续接。
  const compositeFp = composite.digest('hex').slice(0, 32)
  const changedDomains = prev ? Object.keys(prev.epochs).filter(d => domainEpochs[d] > prev.epochs[d]) : []
  const knowledgeChanged = changedDomains.length > 0
  const maxRoutedUpdatedAt = Math.max(0, ...routedDomains.map(d => Number.isFinite(domainUpdatedAt[d]) ? domainUpdatedAt[d] : 0))
  const knowledgeUpdatedAt = Math.max(
    prev?.changedAt ?? 0,
    ...changedDomains.map(d => domainUpdatedAt[d]),
    ...(!prev ? [maxRoutedUpdatedAt] : []),
  )
  const routedEpochs: Record<string, number> = {}
  for (const d of routedDomains) routedEpochs[d] = domainEpochs[d]
  if (knowledgeChanged) store.clearSession(topic.scope)
  if (key && (!prev || knowledgeChanged || compositeFp !== prev.fp)) {
    store.setMeta(key, JSON.stringify({ epochs: domainEpochs, fp: compositeFp, changedAt: knowledgeUpdatedAt }), now)
  }
  return { knowledgeEpoch: domainEpochs[topic.domain], domainEpochs: routedEpochs, allDomainEpochs: domainEpochs, domainsWithDocs, knowledgeChanged, knowledgeUpdatedAt }
}

type RecentMessage = {
  role: 'boss' | 'assistant'
  domain?: Domain
  time: string
  text: string
  untrustedHistory?: true
  beforeKnowledgeUpdate?: true
}

function listConversationMessagesBefore(
  store: Store,
  owner: string,
  conversationId: string,
  sourceMessageId?: string,
) {
  if (!sourceMessageId) return store.listChatMessages(30, owner, conversationId)
  // 直接按 SQLite rowid 严格截取本轮之前的历史消息，即使排队超过 30 条也绝不泄露未来消息
  const rows = store.db.prepare(`SELECT m.id,m.sender,m.channel,m.domain,m.text,m.card_id cardId,m.created_at createdAt
    FROM chat_messages m
    JOIN web_conversation_messages w ON m.id=w.message_id
    WHERE w.conversation_id=?
      AND NOT EXISTS (SELECT 1 FROM chat_owners WHERE message_id=m.id AND owner<>?)
      AND m.rowid < COALESCE((SELECT rowid FROM chat_messages WHERE id=?), -1)
    ORDER BY m.rowid DESC LIMIT 30`).all(conversationId, owner, sourceMessageId) as Array<{
    id: string, sender: 'boss' | 'assistant' | 'system', channel: 'feishu' | 'web',
    domain: Domain | null, text: string, cardId: string | null, createdAt: string,
  }>
  return rows.reverse()
}

function recentConversationMessages(input: BusinessContextInput, knowledgeUpdatedAt: number) {
  const { store, owner, conversationId, sourceMessageId } = input
  const recent: RecentMessage[] = []
  if (!conversationId) return recent
  const messages = listConversationMessagesBefore(store, owner, conversationId, sourceMessageId)
  // 先正向过滤掉「私密/不要记录」轮次及其紧邻的 AI 回复，避免 privateTurn 通过短期历史回流
  const safeMessages = []
  let skipNextAssistant = false
  for (const m of messages) {
    if (m.sender === 'system') continue
    if (m.sender === 'boss') {
      if (privateTurn(m.text)) {
        skipNextAssistant = true
        continue
      }
      skipNextAssistant = false
      safeMessages.push(m)
    } else if (m.sender === 'assistant') {
      if (skipNextAssistant) {
        skipNextAssistant = false
        continue
      }
      safeMessages.push(m)
    }
  }
  let remaining = 4200
  for (let i = safeMessages.length - 1; i >= 0 && recent.length < 8 && remaining > 0; i--) {
    const m = safeMessages[i]
    const text = m.text.trim().slice(0, Math.min(600, remaining))
    if (!text) continue
    remaining -= text.length
    recent.unshift({
      role: m.sender === 'boss' ? 'boss' : 'assistant',
      ...(m.domain ? { domain: m.domain } : {}),
      time: m.createdAt,
      text,
      ...(m.sender === 'assistant' ? { untrustedHistory: true } : {}),
      ...(knowledgeUpdatedAt > 0 && Date.parse(m.createdAt) < knowledgeUpdatedAt ? { beforeKnowledgeUpdate: true } : {}),
    })
  }
  return recent
}

// 统一上下文装配器（BossDesk 与 InterviewDesk 共用）：
// 1) 自动扫描知识库哈希并同步 epoch（改文档立刻生效并切断旧会话）；
// 2) 知识库拥有独立高优预算；
// 3) 情景记忆永不包含旧 AI 回复，并在知识更新后自动压制旧通用讨论。
export function buildBusinessContext(input: BusinessContextInput) {
  const { store, owner, engine, question, previous } = input
  const topic = input.topic ?? store.memory.topic(
    owner,
    input.domain,
    input.issueType,
    question,
    input.inherit ?? true,
    input.cardSubjects ?? previous?.payload.subjects,
    input.conversationId,
  )
  const { domain, issue: issueType } = topic
  const routedDomains = [...new Set([domain, ...(input.secondaryDomains ?? [])].filter(d => d?.trim()))].slice(0, 3)
  const secondaryDomains = routedDomains.slice(1)
  const { knowledgeEpoch, domainEpochs, allDomainEpochs, domainsWithDocs, knowledgeChanged, knowledgeUpdatedAt } = syncContextKnowledge(input, topic, routedDomains)
  const retrieval = { question, subjects: topic.subjects }
  const primary = loadDomainKnowledge(store.baseDir, domain, input.knowledgeMaxChars ?? 4000, retrieval)
  const supplements: string[] = []
  for (const d of secondaryDomains) {
    if (!domainsWithDocs.has(d)) continue
    const text = loadDomainKnowledge(store.baseDir, d, 1600, retrieval)
    if (text.trim()) supplements.push(`【补充参考业务线：${d}】\n${text}`)
  }
  const knowledge = [primary, ...supplements].filter(Boolean).join('\n\n')
  const hasKnowledge = (domainsWithDocs.has(domain) && primary.trim().length > 0) || supplements.length > 0
  const plan = store.memory.prepare(store, topic, engine, question, input.memoryInputLimit ?? INPUT_LIMIT, {
    currentEpoch: knowledgeEpoch,
    currentEpochs: { ...store.memory.getAllKnowledgeEpochs(), ...allDomainEpochs },
    hasKnowledge,
    knowledgeChanged,
    nowMs: input.nowMs,
  })
  const scopedTags = routedDomains.flatMap(d => store.resolveScopedTags(d, issueType))
  const tags = [...new Map(scopedTags.map(tag => [tag.id, tag])).values()]
    .filter(tag => appliesTo(tag.content, topic.subjects))
  const decisions = loadScopedMemory(store.baseDir, 'decisions.md', domain, 1000, topic.subjects)
  const declined = loadScopedMemory(store.baseDir, 'declined.md', domain, 1000, topic.subjects)
  const recentMessages = recentConversationMessages(input, knowledgeUpdatedAt)
  const contextData = {
    domain,
    ...(secondaryDomains.length ? { secondaryDomains } : {}),
    issueType,
    question,
    knowledge,
    tags,
    decisions,
    declined,
    previous: previous?.payload,
    memory: plan.memory,
    ...(recentMessages.length ? { recentMessages } : {}),
  }
  return { topic, plan, tags, knowledge, hasKnowledge, knowledgeEpoch, domainEpochs, decisions, declined, contextData,
    routedDomains, recentMessages, knowledgeChanged }
}

// 上下文超限重试：优先裁剪历史记忆与旧决策，绝不截断官方知识库。
export function shrinkContextForRetry(built: ReturnType<typeof buildBusinessContext>) {
  return {
    ...built.contextData,
    decisions: built.decisions.slice(0, 400),
    declined: built.declined.slice(0, 400),
    ...(built.recentMessages.length ? {
      recentMessages: built.recentMessages.slice(-2).map(m => ({ ...m, text: m.text.slice(0, 240) })),
    } : {}),
    memory: {
      subjects: built.plan.memory.subjects,
      handover: built.plan.memory.handover.slice(-2),
      archive: [],
    },
  }
}
