import type { IncomingMessage, UserNameLookupResult } from '../feishu.ts'
import { getUserRole, isPlaceholderStaffName } from '../store.ts'
import type { AppContext } from './context.ts'
import { MAX_STAFF_IMAGES_PER_TURN } from '../staff-media.ts'
import { isExplicitUrgentCommand, isUrgentIncident } from '../knowledge.ts'
import { evaluateGroupMessage, formatGroupContext } from '../group-listen.ts'
import type { StaffTurn } from './staff-progress.ts'

export class IncomingRouter {
  private readonly ctx: AppContext
  private readonly activeInboxIds = new Set<string>()
  private readonly staffQueues = new Map<string, {
    turn: StaffTurn, messageId: string, count: number, acceptMedia: boolean, done: Promise<void>
  }>()

  constructor(ctx: AppContext) { this.ctx = ctx }

  getActiveInboxIds(): ReadonlySet<string> { return this.activeInboxIds }

  // 飞书长连接收到事件后，在返回 ACK 前同步完成 raw_events + inbox 落盘，关闭 ACK 前丢消息窗口
  acceptIncomingMessage(msg: IncomingMessage): { shouldProcess: boolean, inboxId?: string } {
    const { openId, messageId } = msg
    if (!messageId || !openId) return { shouldProcess: false }
    const accepted = this.ctx.inbox.accept({
      ownerId: this.ctx.config.bossOpenId,
      provider: 'feishu',
      accountId: this.ctx.accountId,
      externalId: messageId,
      actorId: openId,
      occurredAt: msg.occurredAt ?? null,
      payload: msg,
      rawEvent: { eventId: messageId, source: 'feishu', actor: openId, eventType: 'im.message.receive_v1', payload: msg },
    })
    return { shouldProcess: accepted.shouldProcess, inboxId: accepted.item.id }
  }

  async handleIncomingMessage(msg: IncomingMessage, opts: { inboxId?: string, staleNotice?: string } = {}) {
    const { openId, messageId } = msg
    if (!messageId || !openId) return
    const inboxId = opts.inboxId ?? this.acceptIncomingMessage(msg).inboxId
    if (!inboxId || this.activeInboxIds.has(inboxId)) return
    const claimed = this.ctx.inbox.claim(inboxId, 120_000)
    if (!claimed) return
    this.activeInboxIds.add(inboxId)
    const leaseTimer = setInterval(() => {
      try { this.ctx.inbox.renewLease(inboxId, claimed.leaseToken, 120_000) } catch {}
    }, 40_000)
    leaseTimer.unref()
    try {
      const { bossOpenId, whitelist } = this.ctx.config
      const person = getUserRole(openId, bossOpenId, whitelist)
      const text = msg.text.trim()
      const dispatch = async (turn?: StaffTurn) => {
        if (person.role === 'staff' && isPlaceholderStaffName(person.name, openId)) {
          const profile = this.ctx.store.getPersonProfile(openId)
          const saved = profile?.name || ''
          const canLookupRemote = !saved || (profile?.nameSource !== 'manual' && profile?.nameSource !== 'feishu_contact' && isPlaceholderStaffName(saved, openId))
          if (saved) person.name = saved
          if (canLookupRemote && (this.ctx.transport.lookupUserName || this.ctx.transport.getUserName)) {
            // 姓名查询不阻塞显式紧急快车道，普通消息最多等 250 ms；迟到结果遵守来源优先级绝不覆盖手动备注。
            const lookup: Promise<UserNameLookupResult> = this.ctx.transport.lookupUserName
              ? this.ctx.transport.lookupUserName(openId).catch(() => ({ status: 'transient' as const, reason: '通讯录查询异常', retryable: true }))
              : this.ctx.transport.getUserName!(openId)
                  .then(name => (name ? { name, status: 'ok' as const, retryable: false } : { status: 'not_found' as const, retryable: false }))
                  .catch(() => ({ status: 'transient' as const, retryable: true }))
            const immediate = isExplicitUrgentCommand(text) || isUrgentIncident(text)
            let timer: NodeJS.Timeout | undefined
            const fetched = immediate ? undefined : await Promise.race([lookup, new Promise<undefined>(resolve => {
              timer = setTimeout(() => resolve(undefined), 250)
            })])
            clearTimeout(timer)
            const applyLookup = (res: UserNameLookupResult) => {
              if (res.status === 'ok' && res.name && res.name !== openId) {
                if (this.ctx.store.setPersonName(openId, res.name, 'feishu_contact')) {
                  person.name = this.ctx.store.getPersonName(openId) || res.name
                  return true
                }
              } else if (res.status !== 'ok') {
                this.ctx.store.recordPersonLookupDiag(openId, res.status, res.reason || '')
              }
              return false
            }
            if (fetched) {
              applyLookup(fetched)
            } else {
              void lookup.then(res => {
                if (applyLookup(res)) this.ctx.onStateChange?.('task')
              }).catch(() => {})
            }
          }
        }
        this.ctx.store.recordPerson(openId, person)
        let activeMsg = msg
        const isGroupChat = msg.chatType === 'group' && Boolean(msg.chatId)
        if (isGroupChat) {
          const decision = evaluateGroupMessage(this.ctx.groupBuffer, {
            channel: 'feishu',
            chatId: msg.chatId!,
            senderId: openId,
            senderName: person.name,
            text,
            mode: this.ctx.config.feishuGroupMode ?? 'smart',
            isMentioned: Boolean(msg.mentioned),
            isBoss: person.role === 'boss',
            botNames: ['kairo'],
          })
          if (!decision.reply) {
            // 群聊旁听静默省额度：只记上下文不回话、不烧 Token
            return
          }
          if (decision.recentContext.length && !text.startsWith('/')) {
            const ctxNote = formatGroupContext(decision.recentContext)
            if (ctxNote) activeMsg = { ...msg, text: `${text}\n\n${ctxNote}` }
          }
        }
        if (person.role === 'boss') {
          await this.ctx.boss.bossMessage(activeMsg.text.trim(), 'feishu', undefined, !msg.chatType || msg.chatType === 'p2p', {
            trustedDirectFeishu: msg.chatType === 'p2p' && openId === bossOpenId,
            sourceMessageId: messageId,
          }).done
        }
        else await this.ctx.staff.handleStaffMessage(activeMsg, person, opts.staleNotice, turn)
        if (isGroupChat) {
          this.ctx.groupBuffer.record('feishu', msg.chatId!, {
            senderId: 'bot',
            senderName: 'Kairo',
            text: '已回复群消息',
            isBot: true,
            at: Date.now(),
          })
        }
      }
      if (person.role === 'boss' || isExplicitUrgentCommand(text) || isUrgentIncident(text)) {
        await dispatch()
      } else {
        // 先排队再查姓名，避免后发的图片跑到文字前面。只有同一员工紧接着的纯附件能接续本轮。
        const prev = this.staffQueues.get(openId)
        const join = prev && !opts.staleNotice && prev.acceptMedia && prev.count <= MAX_STAFF_IMAGES_PER_TURN
          && (!msg.replyTo || msg.replyTo === prev.messageId)
          && /^(?:\[(?:image|file|post)\])?$/i.test(text)
          && msg.attachments?.some(a => /^(?:image_key|file_key|file_token):.+/.test(a))
        const turn: StaffTurn = { newerMedia: new AbortController(), group: join ? prev.turn.group : {} }
        if (join) prev.turn.newerMedia.abort()
        const run = prev ? prev.done.then(() => dispatch(turn)) : dispatch(turn)
        const current = {
          turn, messageId, count: join ? prev.count + 1 : 1,
          acceptMedia: !opts.staleNotice && !text.startsWith('/'),
          done: run.then(() => {}, () => {}),
        }
        this.staffQueues.set(openId, current)
        try { await run } finally {
          if (this.staffQueues.get(openId) === current) this.staffQueues.delete(openId)
        }
      }
      this.ctx.inbox.complete(inboxId, claimed.leaseToken)
    } catch (error) {
      this.ctx.inbox.fail(inboxId, claimed.leaseToken, error instanceof Error ? error.message : String(error))
      throw error
    } finally {
      clearInterval(leaseTimer)
      this.activeInboxIds.delete(inboxId)
    }
  }
}
