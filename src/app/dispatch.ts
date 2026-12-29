import { createHash, randomUUID } from 'node:crypto'
import type {
  DispatchCardAction, DispatchCardRenderer, DispatchDraftRecord, DispatchInboundResult, DispatchIntent,
  DispatchPrepareResult, DispatchRecord, DispatchReplyMatch, DispatchServiceContract, DispatchSnapshot,
  DispatchTargetRecord, ResolvedDispatchTarget,
} from '../dispatch/contracts.ts'
import type { CardResponse, DeliveryResult, IncomingMessage } from '../feishu.ts'
import type { Outbox, OutboxItem } from '../outbox.ts'
import type { Store, StaffMessageKind } from '../store.ts'
import type { DispatchScope } from '../store/dispatch.ts'
import {
  addWorkingMinutes, classifyDispatchReply, dispatchExcerpt, formatBossDispatchNotice,
  isPureDispatchAck, isWorkingTime, normalizeAlias,
} from '../policy/dispatch.ts'

export interface DispatchServiceDeps {
  store: Store
  outbox: Outbox
  clock: () => number
  getOwnerOpenId: () => string
  getAccountId: () => string
  getFinanceOpenId: () => string
  getFinanceName: () => string
  isActive: () => boolean
  renderer: DispatchCardRenderer
  deliverOutboxItem: (item: OutboxItem, ignoreSchedule?: boolean) => Promise<DeliveryResult>
  recordStaffInbound?: (employeeOpenId: string, text: string, opts?: { id?: string, kind?: StaffMessageKind, domain?: string }) => void
  recordStaffOutbound?: (employeeOpenId: string, text: string, opts?: { id?: string, kind?: StaffMessageKind, domain?: string }) => void
  recordBossChat?: (channel: 'feishu' | 'web', text: string) => void
  onStateChange?: (reason: string) => void
}

type Source = Parameters<DispatchServiceContract['prepare']>[1]
type Progress = Parameters<DispatchServiceContract['recordSubstantialProgress']>[0]
type Update = Progress & { statusOverride?: 'acknowledged', note?: boolean, claim?: boolean }
type Effect = Extract<OutboxItem['effectType'], `dispatch_${string}`>
const warning = (content = '操作无效或协同已结束'): CardResponse => ({ toast: { type: 'warning', content } })
function success(content: string, data?: unknown): CardResponse {
  const result: CardResponse = { toast: { type: 'success', content } }
  if (data) result.card = { type: 'raw', data } as CardResponse['card']
  return result
}
function finished(mode: DispatchRecord['mode'], t: DispatchTargetRecord) {
  return t.status === 'completed' || (mode === 'ack' && t.status === 'acknowledged')
    || (mode === 'collect' && t.status === 'replied')
}

export class DispatchService implements DispatchServiceContract {
  private readonly deps: DispatchServiceDeps
  private readonly scope: DispatchScope
  private readonly patches = new Map<string, Promise<void>>()
  constructor(deps: DispatchServiceDeps) {
    this.deps = deps
    this.scope = { ownerOpenId: deps.getOwnerOpenId(), accountId: deps.getAccountId() }
    // Retries may be delivered by the background Outbox worker after a restart.
    deps.outbox.onReminderAccepted = item => this.acceptReminder(item, item.remoteId ?? '')
  }
  private get repo() { return this.deps.store.dispatch }
  private active() {
    return this.deps.isActive() && !!this.scope.ownerOpenId && !!this.scope.accountId &&
      this.scope.ownerOpenId === this.deps.getOwnerOpenId() && this.scope.accountId === this.deps.getAccountId()
  }

  prepare(intent: DispatchIntent, source: Source): DispatchPrepareResult {
    const resolved: ResolvedDispatchTarget[] = []
    const ambiguous: DispatchDraftRecord['ambiguous'] = []
    const unresolved: string[] = []
    if (!this.active() || !intent.targets.length) return { status: 'unresolved', unresolved: intent.targets, ambiguous }
    const staff = this.repo.staff().filter(p => p.employeeOpenId !== this.scope.ownerOpenId)
    const finance = this.deps.getFinanceOpenId()?.trim()
    const financeName = this.deps.getFinanceName()?.trim() || '财务'
    for (const query of new Set(intent.targets.map(q => q.trim()))) {
      const key = normalizeAlias(query)
      if (!key || query === this.scope.ownerOpenId) { unresolved.push(query); continue }
      const direct = staff.find(p => p.employeeOpenId === query)
      if (direct || /^ou_[\w-]+$/.test(query) || query === finance) {
        resolved.push({ query, employeeOpenId: query, displayName: direct?.displayName ?? (query === finance ? financeName : query), matchedVia: 'direct' })
        continue
      }
      if (finance && finance !== this.scope.ownerOpenId && (key === '财务' || key === normalizeAlias(financeName))) {
        resolved.push({ query, employeeOpenId: finance, displayName: financeName, matchedVia: 'finance_role' })
        continue
      }
      const alias = this.repo.alias(this.scope, key)
      if (alias) {
        const person = staff.find(p => p.employeeOpenId === alias.employeeOpenId)
        resolved.push({ query, employeeOpenId: alias.employeeOpenId, displayName: person?.displayName ?? query, matchedVia: 'alias' })
        continue
      }
      const exact = staff.filter(p => normalizeAlias(p.displayName) === key)
      if (exact.length === 1) {
        resolved.push({ query, ...exact[0], matchedVia: 'exact_name' })
        continue
      }
      const candidates = exact.length ? exact : staff.filter(p => {
        const name = normalizeAlias(p.displayName)
        return name && (name.includes(key) || key.includes(name))
      })
      const placeholderCandidates = !candidates.length
        ? staff.filter(p => /^(?:员工[A-Za-z0-9一二三四五六七八九十]+|ou_[\w-]+)$/.test(p.displayName.trim())).slice(0, 4)
        : []
      const suggested = candidates.length ? candidates : placeholderCandidates
      if (suggested.length) ambiguous.push({ query, candidates: suggested.map(p => ({
        ...p, ...(suggested.length > 1 && { hint: '尾号 ' + p.employeeOpenId.slice(-6) }),
      })) })
      else unresolved.push(query)
    }
    if (unresolved.length) return { status: 'unresolved', unresolved, ambiguous }
    if (!ambiguous.length) return { status: 'ready', resolved }
    const draft: DispatchDraftRecord = {
      ...this.scope, draftId: randomUUID(), sourceChannel: source.channel, sourceMessageId: source.messageId,
      sourceConversationId: source.conversationId ?? '', intent, resolved, ambiguous, unresolved, createdAt: this.deps.clock(),
    }
    this.repo.saveDraft(draft)
    return { status: 'needs_confirmation', draft }
  }

  listActive(limit = 50) { return this.active() ? this.repo.list(this.scope, true, limit) : [] }
  listAll(limit = 50) { return this.active() ? this.repo.list(this.scope, false, limit) : [] }
  listByEmployee(employeeOpenId: string, active = false, limit = 50) {
    return this.active() ? this.repo.listByEmployee(this.scope, employeeOpenId, active, limit) : []
  }
  activeSummary() {
    return this.active()
      ? this.repo.activeSummary(this.scope)
      : { activeCount: 0, blockedCount: 0, byEmployee: {} as Record<string, { active: number, pending: number, blocked: number }>, signature: '0|0|0' }
  }
  getSnapshot(id: string, events = false) { return this.active() ? this.repo.get(this.scope, id, events) : undefined }

  private enqueue(items: OutboxItem[], d: DispatchRecord, type: Effect, payload: Record<string, unknown>, t?: DispatchTargetRecord) {
    const { item, created } = this.deps.outbox.enqueue({
      ownerId: d.ownerOpenId, accountId: d.accountId, provider: 'feishu', aggregateId: d.id, aggregateVersion: d.version,
      effectKey: [type,d.id,t?.id ?? '',d.version,
        type === 'dispatch_card_patch' ? d.bossCardMessageId : ''].join(':'),
      effectType: type, recipientId: t?.employeeOpenId ?? d.ownerOpenId,
      payload: { dispatchId: d.id, version: d.version, ...(t && { targetId: t.id, employeeOpenId: t.employeeOpenId }), ...payload },
    })
    if (created) items.push(item)
  }

  private patch(items: OutboxItem[], s: DispatchSnapshot) {
    const d = s.dispatch
    this.deps.outbox.cancelByAggregate(d.id, ['dispatch_card_patch'], '已有更新的进度', d.version)
    this.enqueue(items, d, 'dispatch_card_patch', {
      messageId: d.bossCardMessageId, bossCardMessageId: d.bossCardMessageId, card: this.deps.renderer.renderBossProgressCard(s),
    })
  }

  private notice(items: OutboxItem[], s: DispatchSnapshot, kind: string, t?: DispatchTargetRecord, extra?: string) {
    const text = formatBossDispatchNotice(kind, s, t, extra)
    s.dispatch.lastNotifiedVersion = s.dispatch.version
    this.repo.event(s, 'boss_notified', t?.id, '', text)
    this.enqueue(items, s.dispatch, 'dispatch_boss_notice', { text, kind, targetId: t?.id })
  }

  private async deliver(item: OutboxItem) {
    const id = item.aggregateId
    const s = this.getSnapshot(id)
    if (!s || (s.dispatch.status === 'cancelled' && item.effectType !== 'dispatch_card_patch')) return
    const targetId = String(item.payload.targetId ?? '')
    const t = s.targets.find(x => x.id === targetId)
    if (item.effectType === 'dispatch_card_patch' && (item.aggregateVersion !== s.dispatch.version || !s.dispatch.bossCardMessageId)) return
    if (item.effectType === 'dispatch_remind' && t?.status !== 'pending') return
    const result = await this.deps.deliverOutboxItem(item)
    if (!this.active()) return
    if (result.status !== 'accepted') {
      if (item.effectType === 'dispatch_send' && result.status !== 'retryable')
        this.onTargetDeliveryFailed(id, targetId, result.status === 'unknown' ? 'unknown' : 'failed')
      return
    }
    const remote = result.remoteId ?? ''
    if (item.effectType === 'dispatch_boss_card') this.onBossCardSent(id, remote)
    if (item.effectType === 'dispatch_send') this.onTargetSent(id, targetId, remote)
    if (item.effectType === 'dispatch_remind') this.acceptReminder(item, remote)
    if (item.effectType === 'dispatch_send' || item.effectType === 'dispatch_remind')
      this.deps.recordStaffOutbound?.(item.recipientId, String(item.payload.text), { id: item.id, kind: 'boss_reply' })
    if (item.effectType === 'dispatch_boss_notice') this.deps.recordBossChat?.(s.dispatch.sourceChannel, String(item.payload.text))
  }

  private async flush(items: OutboxItem[]) {
    if (!this.active() || !items.length) return
    this.deps.onStateChange?.('dispatch')
    await Promise.all(items.map(async item => {
      if (item.effectType !== 'dispatch_card_patch') return this.deliver(item)
      const id = item.aggregateId
      const prev = this.patches.get(id) ?? Promise.resolve()
      const next = prev.then(() => this.deliver(item), () => this.deliver(item))
      this.patches.set(id, next)
      try { await next } finally { if (this.patches.get(id) === next) this.patches.delete(id) }
    }))
  }

  private async flushWithBudget(items: OutboxItem[], budgetMs = 1500) {
    if (!this.active() || !items.length) return
    const job = this.flush(items)
    job.catch(() => {})
    if (budgetMs <= 0) return
    let timer: NodeJS.Timeout | undefined
    await Promise.race([
      job,
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, budgetMs)
        timer.unref()
      }),
    ])
    if (timer) clearTimeout(timer)
  }

  private stage(intent: DispatchIntent, resolved: ResolvedDispatchTarget[], source: Source, items: OutboxItem[]) {
    if (!this.active()) throw new Error('协同身份已失效')
    const previous = this.repo.bySource(this.scope, source.channel, source.messageId)
    if (previous) return previous
    const people = [...new Map(resolved.map(p => [p.employeeOpenId, p])).values()]
    if (!intent.message.trim() || !people.length || people.some(p => !p.employeeOpenId.trim() || p.employeeOpenId === this.scope.ownerOpenId))
      throw new Error('协同内容或收件人无效')
    const now = this.deps.clock()
    const iso = new Date(now).toISOString()
    const due = Date.parse(intent.dueAt ?? '')
    const d: DispatchRecord = {
      ...this.scope, id: randomUUID(), sourceChannel: source.channel, sourceMessageId: source.messageId,
      sourceConversationId: source.conversationId ?? '', title: intent.title, mode: intent.mode, status: 'active',
      version: 1, bossCardMessageId: '', ackDueAt: addWorkingMinutes(now, intent.ackTimeoutMinutes ?? 120),
      dueAt: Number.isFinite(due) ? due : null, notifyPolicy: intent.notifyPolicy ?? 'smart',
      lastNotifiedVersion: 0, createdAt: iso, updatedAt: iso, closedAt: null,
    }
    const targets = people.map((p): DispatchTargetRecord => ({
      id: randomUUID(), dispatchId: d.id, employeeOpenId: p.employeeOpenId, displayName: p.displayName,
      outboundText: intent.message, sentMessageId: '', deliveryStatus: 'queued', status: 'pending',
      acknowledgedAt: null, lastReplyAt: null, replySummary: '', verificationStatus: '', remindAt: d.ackDueAt,
      remindedAt: null, escalatedAt: null, completedAt: null, createdAt: iso, updatedAt: iso,
    }))
    const s = this.repo.create(d, targets)
    for (const t of targets) this.enqueue(items, d, 'dispatch_send',
      { text: t.outboundText, card: this.deps.renderer.renderEmployeeCard(d,t) }, t)
    this.enqueue(items, d, 'dispatch_boss_card', { card: this.deps.renderer.renderBossProgressCard(s) })
    return s
  }

  async createFromResolved(intent: DispatchIntent, resolved: ResolvedDispatchTarget[], source: Source) {
    const items: OutboxItem[] = []
    const s = this.repo.transaction(() => this.stage(intent, resolved, source, items))
    await this.flush(items)
    return this.getSnapshot(s.dispatch.id) ?? s
  }

  createDirectTracked(input: Parameters<DispatchServiceContract['createDirectTracked']>[0]) {
    const { employeeOpenId, displayName, text, title, sourceMessageId, ...settings } = input
    return this.createFromResolved({ ...settings, title: title || '协同事项', message: text, targets: [employeeOpenId] },
      [{ query: employeeOpenId, employeeOpenId, displayName, matchedVia: 'direct' }],
      { channel: 'web', messageId: sourceMessageId || randomUUID() })
  }

  onTargetSent(id: string, targetId: string, remote: string) {
    if (!this.active()) return
    const items: OutboxItem[] = []
    let recovered = false
    this.repo.change(this.scope, id, this.deps.clock(), s => {
      const t = s.targets.find(x => x.id === targetId)
      if (!t || (t.deliveryStatus === 'accepted' && (t.sentMessageId || !remote))) return false
      recovered = t.deliveryStatus === 'failed' || t.deliveryStatus === 'unknown'
      t.sentMessageId = remote
      t.deliveryStatus = 'accepted'
      return this.repo.event(s, 'sent', t.id, '', '', remote)
    }, s => {
      if (recovered || s.targets.some(t => t.status !== 'pending' || ['failed','unknown'].includes(t.deliveryStatus)))
        this.patch(items, s)
    })
    void this.flush(items).catch(() => { /* Retry via Outbox. */ })
  }

  onTargetDeliveryFailed(id: string, targetId: string, status: 'failed' | 'unknown') {
    if (!this.active()) return
    const items: OutboxItem[] = []
    this.repo.change(this.scope, id, this.deps.clock(), s => {
      const t = s.targets.find(x => x.id === targetId)
      if (!t || t.deliveryStatus === 'accepted' || t.deliveryStatus === status) return false
      t.deliveryStatus = status
      return true
    }, s => this.patch(items, s))
    void this.flush(items).catch(() => { /* Outbox retains the failed attempt. */ })
  }

  onBossCardSent(id: string, remote: string) {
    if (!this.active() || !remote) return
    const items: OutboxItem[] = []
    this.repo.transaction(() => {
      if (!this.repo.bindBossCard(this.scope, id, remote)) return
      const s = this.getSnapshot(id)!
      if (s.targets.some(t => t.status !== 'pending' || ['failed','unknown'].includes(t.deliveryStatus))) {
        this.deps.outbox.cancelByAggregate(id, ['dispatch_card_patch'], '进度卡已送达')
        this.patch(items, s)
      }
    })
    void this.flush(items).catch(() => { /* Retry via Outbox. */ })
  }

  matchEmployeeMessage(msg: Omit<IncomingMessage, 'messageId' | 'attachments'> & { attachments?: readonly string[] }): DispatchReplyMatch {
    if (!this.active() || !msg.openId || msg.chatType !== 'p2p') return { kind: 'none' }
    const matches = this.repo.matches(this.scope, msg.openId, msg.replyTo)
    if (!matches.length || (msg.replyTo && matches.length !== 1)) return { kind: 'none' }
    if (matches.length > 1) return { kind: 'ambiguous', candidates: matches.map(({dispatch, target}) => ({
      dispatchId: dispatch.id, targetId: target.id, title: dispatch.title, mode: dispatch.mode,
    })) }
    const [match] = matches
    if (msg.occurredAt !== undefined && !(msg.occurredAt >= Date.parse(match.dispatch.createdAt))) return { kind: 'none' }
    return { kind: 'matched', ...match, via: msg.replyTo ? 'reply' : 'single' }
  }

  async handleEmployeeTextMessage(msg: Parameters<DispatchServiceContract['handleEmployeeTextMessage']>[0]): Promise<DispatchInboundResult> {
    const pass = { handled: false, continueStaffPipeline: true }
    if (!this.active() || msg.chatType !== 'p2p') return pass
    const pure = isPureDispatchAck(msg.text, msg.attachments)
    if (this.repo.seen(this.scope, msg.messageId)) return { handled: true, continueStaffPipeline: false }
    const match = this.matchEmployeeMessage(msg)
    if (match.kind === 'none') return pass
    if (match.kind === 'ambiguous') return pure
      ? { handled: true, continueStaffPipeline: false, disambiguationCandidates: match.candidates, employeeReply: '请点选要确认的协同事项。' }
      : { ...pass, disambiguationCandidates: match.candidates }
    const ids = { dispatchId: match.dispatch.id, targetId: match.target.id }
    if (!pure) return { ...pass, ...ids }
    await this.update({ ...ids, employeeOpenId: msg.openId, sourceMessageId: msg.messageId,
      text: '', statusOverride: 'acknowledged' })
    return { ...ids, handled: true, continueStaffPipeline: false }
  }

  recordSubstantialProgress(input: Progress) {
    const kind = classifyDispatchReply(input.text)
    const claim = !input.status && kind === 'completion_claimed'
    const status = input.status ?? (kind === 'blocked' || kind === 'declined' ? kind : 'replied')
    return this.update({ ...input, status, claim })
  }

  private async update(input: Update, waitForDelivery = true) {
    if (!this.active()) return
    const items: OutboxItem[] = []
    const s = this.repo.change(this.scope, input.dispatchId, this.deps.clock(), current => {
      const d = current.dispatch
      const t = current.targets.find(x => x.id === input.targetId && x.employeeOpenId === input.employeeOpenId)
      if (!t || finished(d.mode,t) || t.status === 'declined' || this.repo.seen(this.scope, input.sourceMessageId)) return false
      const status = input.statusOverride ?? input.status ?? 'replied'
      if (status === 'acknowledged' && t.acknowledgedAt && !input.note) return false
      const summary = input.requiresApproval ? '已转审批流程' :
        dispatchExcerpt(input.summary || input.text || (input.hasAttachments ? '已提交附件' : ''))
      const event = input.claim ? 'completion_claimed' : status === 'replied' ? 'progress' : status
      if (!this.repo.event(current, event, t.id, input.sourceMessageId, summary)) return false
      t.status = d.mode === 'ack' && status === 'replied' ? 'acknowledged' : status
      t.acknowledgedAt ??= d.updatedAt
      t.lastReplyAt = d.updatedAt
      t.replySummary = summary
      t.remindAt = null
      if (status === 'completed') t.completedAt = d.updatedAt
      t.verificationStatus = input.claim ? 'unverified_claim' : status === 'completed' ? 'completed' : 'in_progress'
      if (current.targets.every(x => finished(d.mode, x))) {
        d.status = 'completed'
        d.closedAt = d.updatedAt
      }
      for (const item of this.deps.outbox.listByAggregate(d.id)) {
        if (item.effectType === 'dispatch_remind' && item.payload.targetId === t.id)
          this.deps.outbox.markExpired(item.id, '员工已回复')
      }
      return true
    }, next => {
      const d = next.dispatch
      const t = next.targets.find(x => x.id === input.targetId)!
      const substantive = input.note || (input.status === 'replied' && d.mode === 'collect')
      if (!input.requiresApproval) {
        if (d.status === 'completed') this.notice(items, next, 'all', t, substantive ? t.replySummary : '')
        else if (substantive || t.status === 'blocked' || t.status === 'declined' || d.notifyPolicy === 'immediate')
          this.notice(items, next, t.status, t, t.replySummary)
      }
      this.patch(items, next)
    })
    // A Feishu callback must return the replacement card without waiting on the boss's network I/O.
    const delivery = this.flush(items)
    if (waitForDelivery) await delivery
    else void delivery.catch(() => { /* The effects are already durable in Outbox. */ })
    return s
  }

  async cancel(id: string, reason = '老板取消', flushBudgetMs?: number) {
    if (!this.active()) return
    const items: OutboxItem[] = []
    const s = this.repo.change(this.scope, id, this.deps.clock(), current => {
      current.dispatch.status = 'cancelled'
      current.dispatch.closedAt = current.dispatch.updatedAt
      for (const t of current.targets) {
        if (!finished(current.dispatch.mode,t)) t.status = 'cancelled'
        t.remindAt = null
      }
      this.deps.outbox.cancelByAggregate(id, ['dispatch_send','dispatch_remind','dispatch_boss_card','dispatch_boss_notice'], '已取消')
      return this.repo.event(current, 'cancelled', null, '', dispatchExcerpt(reason))
    }, next => this.patch(items, next))
    if (flushBudgetMs !== undefined) await this.flushWithBudget(items, flushBudgetMs)
    else await this.flush(items)
    return s
  }

  private confirmAlias(a: DispatchCardAction, items: OutboxItem[]): CardResponse {
    const draft = this.repo.draft(this.scope, a.draftId ?? '')
    if (!draft) return warning()
    if (a.kind === 'alias_cancel') {
      this.repo.deleteDraft(this.scope, draft.draftId)
      return success('已取消')
    }
    const first = draft.ambiguous[0]
    const person = first?.candidates.find(p => p.employeeOpenId === a.employeeOpenId)
    if (!person || (a.alias && a.alias !== first.query) || draft.unresolved.length) return warning()
    if (!this.repo.bindAlias({ ...this.scope, alias: first.query, normalizedAlias: normalizeAlias(first.query),
      employeeOpenId: person.employeeOpenId, source: 'boss_confirmed', confirmedAt: new Date(this.deps.clock()).toISOString() }))
      return warning('别名已绑定其他人，请重新确认')
    // 同一事务内自动把占位名（如「员工A」/ open_id）升级为老板确认的称呼，并同步回填历史与活跃协同（绝不覆盖老板手动备注或通讯录真名）
    this.deps.store.setPersonName(person.employeeOpenId, first.query, 'alias')
    const upgradedName = this.deps.store.getPersonName(person.employeeOpenId) || person.displayName
    draft.resolved.push({ query: first.query, employeeOpenId: person.employeeOpenId, displayName: upgradedName, matchedVia: 'alias' })
    draft.ambiguous.shift()
    if (draft.ambiguous.length) {
      this.repo.saveDraft(draft)
      return success('请继续确认下一位', this.deps.renderer.renderAliasConfirmCard(draft))
    }
    this.repo.deleteDraft(this.scope, draft.draftId)
    this.stage(draft.intent, draft.resolved, { channel: draft.sourceChannel, messageId: draft.sourceMessageId,
      conversationId: draft.sourceConversationId }, items)
    return success('已确认并派发')
  }

  async handleCardAction(a: DispatchCardAction): Promise<CardResponse> {
    if (!this.active()) return warning()
    if (!a.kind.startsWith('emp_') && a.operatorOpenId !== this.scope.ownerOpenId) return warning('无操作权限')
    const id = a.dispatchId ?? ''
    if (a.kind === 'alias_confirm' || a.kind === 'alias_cancel') {
      const items: OutboxItem[] = []
      const result = this.repo.transaction(() => this.confirmAlias(a, items))
      await this.flushWithBudget(items, 1500)
      return result
    }
    if (a.kind === 'boss_cancel') {
      const cancelled = await this.cancel(id, '老板取消', 1500)
      return cancelled ? success('已停止跟进', this.deps.renderer.renderBossProgressCard(cancelled)) : warning()
    }
    if (a.kind === 'boss_remind') {
      const result = await this.remind(id, this.deps.clock(), true, 1500)
      return result.reminded ? success('已提醒') : warning('当前没有可提醒的员工')
    }
    const note = a.note?.trim() ?? ''
    const kind = a.kind
    if (!['emp_ack','emp_complete','emp_block','emp_reply'].includes(kind)) return warning()
    if (kind === 'emp_reply' && !note) return warning('请先在输入框填写回复或补充说明')
    const source = createHash('sha256').update(JSON.stringify([id,a.targetId,kind,a.messageId,note])).digest('hex')
    const s = await this.update({
      dispatchId: id, targetId: a.targetId ?? '', employeeOpenId: a.operatorOpenId,
      sourceMessageId: 'card:' + source, text: note, note: !!note,
      statusOverride: kind === 'emp_ack' ? 'acknowledged' : undefined,
      status: kind === 'emp_block' ? 'blocked' : kind === 'emp_complete' ? 'completed' : kind === 'emp_reply' ? 'replied' : undefined,
    }, false)
    if (!s || !this.active()) {
      // 员工先前已通过文字回执确认过任务或单人 ack 通知，再次回到原卡点击确认时幂等返回最新卡片，不重复发通知
      if (kind === 'emp_ack' && this.active()) {
        const current = this.getSnapshot(id)
        const curTarget = current?.targets.find(t => t.id === a.targetId && t.employeeOpenId === a.operatorOpenId)
        const allowIdempotent = current && curTarget && curTarget.status === 'acknowledged'
          && (current.dispatch.status === 'active' || (current.dispatch.mode === 'ack' && current.dispatch.status === 'completed'))
        if (allowIdempotent) {
          return success('已确认收到', this.deps.renderer.renderEmployeeCard(current.dispatch, curTarget))
        }
      }
      return warning()
    }
    if (note) {
      this.deps.recordStaffInbound?.(a.operatorOpenId, `【协同回复 · ${s.dispatch.title}】${note}`, {
        id: 'card:' + source,
        kind: 'report',
      })
    }
    const target = s.targets.find(t => t.id === a.targetId)!
    return success('已记录', this.deps.renderer.renderEmployeeCard(s.dispatch, target))
  }

  private acceptReminder(item: OutboxItem, remote: string) {
    if (!this.active() || item.ownerId !== this.scope.ownerOpenId || item.accountId !== this.scope.accountId) return
    const now = Math.max(this.deps.clock(), Number(item.payload.requestedAt ?? item.createdAt))
    this.repo.change(this.scope, item.aggregateId, now, s => {
      const t = s.targets.find(x => x.id === item.payload.targetId && x.employeeOpenId === item.recipientId)
      if (!t || t.status !== 'pending' || t.remindedAt !== null || t.remindAt !== null) return false
      t.remindedAt = now
      t.remindAt = addWorkingMinutes(now, 60)
      return this.repo.event(s, 'reminded', t.id, 'reminder:' + item.id, '', remote)
    })
  }

  private async remind(id: string, now: number, manual: boolean, flushBudgetMs?: number) {
    const items: OutboxItem[] = []
    let reminded = 0
    let escalated = 0
    if (!this.active() || (!manual && !isWorkingTime(now))) return { reminded, escalated }
    this.repo.change(this.scope, id, now, s => {
      // Delivery timestamps may differ even for a single batch. Wait for the last
      // accepted reminder's hour so a scheduler tick cannot split the boss summary.
      const ready = !manual && !s.targets.some(t => t.escalatedAt !== null ||
        (t.status === 'pending' && t.remindedAt !== null && t.remindAt !== null && t.remindAt > now))
      for (const t of s.targets) {
        if (t.status !== 'pending' || t.deliveryStatus !== 'accepted' || t.escalatedAt !== null) continue
        if (t.remindedAt === null && t.remindAt !== null && (manual || now >= t.remindAt)) {
          // Reserve exactly once. Only an accepted delivery starts the escalation clock.
          t.remindAt = null
          this.enqueue(items, s.dispatch, 'dispatch_remind', {
            requestedAt: now,
            ...(manual ? { manual: true } : {}),
            text: `温馨提醒：「${dispatchExcerpt(s.dispatch.title)}」还在等您确认，方便时请回复收到。`,
            card: this.deps.renderer.renderEmployeeCard(s.dispatch,t),
          }, t)
          reminded++
        } else if (ready && t.remindedAt !== null && t.remindAt !== null && now >= t.remindAt) {
          t.escalatedAt = now
          escalated++
        }
      }
      return reminded + escalated > 0
    }, next => {
      if (escalated) this.notice(items, next, 'escalated')
    })
    const reserved = reminded
    if (flushBudgetMs !== undefined) {
      await this.flushWithBudget(items, flushBudgetMs)
      return { reminded: reserved, escalated }
    }
    await this.flush(items)
    if (reminded) {
      const current = this.getSnapshot(id)
      reminded = items.filter(item => item.effectType === 'dispatch_remind' &&
        current?.targets.some(t => t.id === item.payload.targetId && t.remindedAt !== null)).length
    }
    return { reminded, escalated }
  }

  async runDue(now = this.deps.clock()) {
    const result = { reminded: 0, escalated: 0 }
    if (!this.active() || !isWorkingTime(now)) return result
    for (const id of this.repo.due(this.scope, now)) {
      const count = await this.remind(id, now, false)
      result.reminded += count.reminded
      result.escalated += count.escalated
    }
    return result
  }
}
