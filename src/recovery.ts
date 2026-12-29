import { checkAutoForbidden, isUrgentIncident } from './knowledge.ts'
import type { IncomingMessage } from './feishu.ts'
import type { Inbox, InboxItem } from './inbox.ts'
import type { Outbox } from './outbox.ts'
import type { PendingCard, Store } from './store.ts'

export interface RecoveryPolicy {
  urgentAlertStaleMs: number
  autoReplyTtlMs: number
  normalRequestTtlMs: number
  staffIntakeTtlMs: number
  reportOfflineThresholdMs: number
}

export const DEFAULT_RECOVERY_POLICY: RecoveryPolicy = {
  urgentAlertStaleMs: 10 * 60_000,
  autoReplyTtlMs: 10 * 60_000,
  normalRequestTtlMs: 2 * 60 * 60_000,
  staffIntakeTtlMs: 30 * 60_000,
  reportOfflineThresholdMs: 5 * 60_000,
}

export interface OfflineRecoveryReport {
  generatedAt: string
  offlineMs: number
  staleUrgentCount: number
  staleNormalCount: number
  recoveredCards: number
  manualReviewCards: number
  recoveredInbox: number
  expiredAutoReplies: number
  expiredOutbox: number
  unknownOutbox: number
  cancelledFinanceDispatches: number
  expiredIntakes: number
  financeAnomalies: Array<{ approvalId: string, issue: string }>
  hasFindings: boolean
  summaryText: string
}

export interface RecoveryDeps {
  ownerId: string
  financeOpenId?: string
  store: Store
  inbox: Inbox
  outbox: Outbox
  mode?: 'startup' | 'manual'
  now?: () => number
  policy?: Partial<RecoveryPolicy>
  activeInboxIds?: ReadonlySet<string>
  activeOutboxIds?: ReadonlySet<string>
  preventBossWriteReplay?: boolean
  isCardSettling?: (cardId: string) => boolean
  resumeDecidedCard: (card: PendingCard) => Promise<void>
  replayFeishuInbox: (item: InboxItem, staleNotice?: string) => Promise<void>
  replayWeixinInbox?: (item: InboxItem) => Promise<void>
}

function formatDuration(ms: number) {
  const mins = Math.max(1, Math.round(ms / 60_000))
  if (mins < 60) return `${mins} 分钟`
  const h = Math.floor(mins / 60)
  const m = mins % 60
  return m ? `${h} 小时 ${m} 分钟` : `${h} 小时`
}

export async function runStartupRecovery(deps: RecoveryDeps): Promise<OfflineRecoveryReport> {
  const clock = deps.now ?? Date.now
  const now = clock()
  const policy: RecoveryPolicy = { ...DEFAULT_RECOVERY_POLICY, ...(deps.policy ?? {}) }
  const { ownerId, store, inbox, outbox } = deps

  const lastAliveRaw = store.getMeta('last_alive_at')
  const lastAlive = lastAliveRaw ? Number(lastAliveRaw) : NaN
  const offlineMs = Number.isFinite(lastAlive) && lastAlive > 0 && now > lastAlive ? now - lastAlive : 0
  store.setMeta('last_alive_at', String(now), now)

  // 1. 回收遗留的 inbox 租约与 outbox sending 状态（运行期手动触发仅回收非本进程活跃且已过租约的任务）
  const isManual = deps.mode === 'manual'
  const activeIn = isManual ? deps.activeInboxIds : undefined
  const activeOut = isManual ? deps.activeOutboxIds : undefined
  inbox.releaseStaleLeases(ownerId, !isManual, activeIn)
  const crashedOutbox = isManual ? outbox.recoverExpiredSending(ownerId, activeOut) : outbox.recoverCrashedSending(ownerId)
  for (const unk of crashedOutbox.markedUnknown) {
    if (unk.effectType === 'dispatch_send') {
      store.dispatch.reconcileTargetFailed(
        { ownerOpenId: ownerId, accountId: unk.accountId },
        unk.aggregateId,
        String(unk.payload.targetId || ''),
        'unknown',
        now,
      )
    }
  }

  // 2. Outbox 业务有效性与过期规则对账（绝不重发已失效自动回复或已结单财务卡）
  let expiredAutoReplies = 0
  let expiredOutbox = 0
  let cancelledFinanceDispatches = 0
  let unknownOutbox = crashedOutbox.markedUnknown.length

  for (const item of outbox.list(ownerId, ['pending', 'retry_wait'], 200)) {
    const ageMs = now - item.createdAt
    if (item.effectType === 'auto_reply') {
      const ruleId = typeof item.payload.ruleId === 'string' ? item.payload.ruleId : ''
      const rule = ruleId ? store.getStaffPreference(ownerId, ruleId) : undefined
      if (ageMs > policy.autoReplyTtlMs || (ruleId && (!rule || rule.status !== 'auto'))) {
        outbox.markExpired(item.id, '离线超期或自动规则已暂停，已取消自动回复')
        expiredAutoReplies++
        continue
      }
    }
    if (item.effectType === 'finance_dispatch') {
      const approval = store.getFinanceApproval(ownerId, item.aggregateId)
      const finCardId = typeof item.payload.financeCardId === 'string' ? item.payload.financeCardId : ''
      const currentFin = deps.financeOpenId?.trim()
      if (!approval || approval.status !== 'pending_finance' ||
          (currentFin !== undefined && (!currentFin || approval.financeOpenId !== currentFin || item.recipientId !== currentFin))) {
        outbox.cancelByAggregate(item.aggregateId, ['finance_dispatch'], '审批单已非待打款状态或财务执行人已变更，自动取消补发')
        cancelledFinanceDispatches++
        continue
      }
      if (finCardId && approval.financeCardId !== finCardId) {
        outbox.markExpired(item.id, '财务执行卡已被更新版本替代，取消旧卡补发')
        cancelledFinanceDispatches++
        continue
      }
    }
    if (item.effectType.startsWith('dispatch_')) {
      const snap = store.dispatch.get({ ownerOpenId: ownerId, accountId: item.accountId }, item.aggregateId)
      const targetId = typeof item.payload.targetId === 'string' ? item.payload.targetId : ''
      const target = targetId ? snap?.targets.find(t => t.id === targetId) : undefined
      if (!snap || (snap.dispatch.status === 'cancelled' && item.effectType !== 'dispatch_card_patch')) {
        outbox.markExpired(item.id, '协同单不存在或已取消，已停止补发')
        expiredOutbox++
        continue
      }
      if (item.effectType === 'dispatch_remind' && (snap.dispatch.status !== 'active' || !target || target.status !== 'pending')) {
        outbox.markExpired(item.id, '员工已回复或协同已结束，已取消提醒补发')
        expiredOutbox++
        continue
      }
      if (item.effectType === 'dispatch_card_patch' && item.aggregateVersion < snap.dispatch.version) {
        outbox.markExpired(item.id, '已有更新版本的协同进度，跳过旧版本刷卡')
        expiredOutbox++
        continue
      }
    }
    if (item.expiresAt !== null && now >= item.expiresAt) {
      outbox.markExpired(item.id, '超出安全补发有效期，请人工核对后决定是否重新发送')
      expiredOutbox++
      continue
    }
    if (item.dedupWindowUntil !== null && now > item.dedupWindowUntil && item.attempts > 0
      && item.effectType !== 'card_patch' && item.effectType !== 'dispatch_card_patch' && item.effectType !== 'feishu_approval_sync') {
      // 超出平台幂等去重窗口且曾发起过尝试：降级为 unknown 人工核对，严禁重复回复员工
      const claim = outbox.beginSend(item.id, 5_000, true)
      if (claim) {
        outbox.markUnknown(item.id, claim.leaseToken, '超出平台去重窗口且此前曾尝试发送，已转人工核对防重发')
        if (item.effectType === 'dispatch_send') {
          store.dispatch.reconcileTargetFailed(
            { ownerOpenId: ownerId, accountId: item.accountId },
            item.aggregateId,
            String(item.payload.targetId || ''),
            'unknown',
            now,
          )
        }
        unknownOutbox++
      }
    }
  }

  // 对账已 accepted 的协同外发与业务表（修补极端崩溃或切换身份前迟到回执产生的状态缺口）
  for (const acc of outbox.list(ownerId, ['accepted'], 200)) {
    if (acc.effectType === 'dispatch_send' && acc.remoteId) {
      store.dispatch.reconcileTargetSent(
        { ownerOpenId: ownerId, accountId: acc.accountId },
        acc.aggregateId,
        String(acc.payload.targetId || ''),
        acc.remoteId,
        now,
      )
    } else if (acc.effectType === 'dispatch_boss_card' && acc.remoteId) {
      store.dispatch.bindBossCard(
        { ownerOpenId: ownerId, accountId: acc.accountId },
        acc.aggregateId,
        acc.remoteId,
      )
    } else if (acc.effectType === 'dispatch_remind') {
      const acceptedAt = Math.max(acc.updatedAt, Number(acc.payload.requestedAt ?? acc.createdAt))
      store.dispatch.reconcileReminderAccepted(
        { ownerOpenId: ownerId, accountId: acc.accountId },
        acc.aggregateId,
        String(acc.payload.targetId || ''),
        acc.id,
        acc.remoteId ?? '',
        acceptedAt,
      )
    }
  }

  // 汇总库中全部未解决的 unknown 外发记录（排除可选的飞书三方审批同步，避免次要能力阻塞或误告警主流程）
  unknownOutbox = outbox.summary(ownerId).needsReview

  // 3. 扫描历史悬挂的 decided 卡片（修复 claimCard 后崩溃永久悬挂）
  let recoveredCards = 0
  let manualReviewCards = 0
  const decidedCards = store.listDecidedCards(ownerId, 100)
  for (const card of decidedCards) {
    if (card.payload.grill) continue
    if (deps.isCardSettling?.(card.cardId)) continue
    const aggIds = new Set<string>([card.cardId])
    if (card.payload.financeApproval?.approvalId) aggIds.add(card.payload.financeApproval.approvalId)
    const linkedFin = store.getFinanceApprovalByCardId(ownerId, card.cardId)
    if (linkedFin) aggIds.add(linkedFin.approvalId)
    const linkedAudit = store.getApprovalAuditByCardId(ownerId, card.cardId)
    if (linkedAudit) aggIds.add(linkedAudit.recordId)
    const aggOutbox = [...aggIds].flatMap(id => outbox.listByAggregate(id))
    const hasUnknown = aggOutbox.some(o =>
      o.state === 'unknown' && o.effectType !== 'card_patch' && o.effectType !== 'feishu_approval_sync',
    )
    if (hasUnknown) {
      store.finishCard(
        card.cardId,
        '⚠️ 进程重启恢复：该拍板在发送外部通知途中中断，发送结果未知，请前往待补发清单人工核对后再操作。',
        'closed',
      )
      manualReviewCards++
      continue
    }
    await deps.resumeDecidedCard(card)
    recoveredCards++
  }

  // 4. 先清理超期员工追问草稿，防止后续重放历史消息时误把过期旧草稿拼进新请示
  const expiredIntakes = store.expireStaleStaffIntakes(ownerId, policy.staffIntakeTtlMs, now)

  // 5. 恢复未完成的持久化 Inbox 事件（按超期策略处理历史紧急与陈旧普通消息）
  let recoveredInbox = 0
  let staleUrgentCount = 0
  let staleNormalCount = 0
  const recoverable = inbox.listRecoverable(ownerId, 100, activeIn)
  for (const item of recoverable) {
    const originTs = item.occurredAt ?? item.receivedAt
    const ageMs = Math.max(0, now - originTs)
    if (item.provider === 'feishu') {
      const msg = item.payload as IncomingMessage
      const text = typeof msg?.text === 'string' ? msg.text : ''
      // 老板本机写任务在服务重启前已启动执行（attempts > 0）时，禁止自动重放以防重复写入/重复执行命令
      if (deps.preventBossWriteReplay && msg?.openId === ownerId && item.attempts > 0) {
        inbox.markNeedsReview(item.id, '老板本机执行任务在服务重启前中断，为防重复修改未自动重放，请确认后回复「继续」')
        staleNormalCount++
        continue
      }
      const urgent = isUrgentIncident(text)
      const highSensitive = checkAutoForbidden(text).forbidden
      if (urgent && ageMs > policy.urgentAlertStaleMs) {
        const staleNotice = `⏰ 历史紧急事件（原消息产生于约 ${formatDuration(ageMs)} 前，恢复上线后请先核实当前状态是否已恢复）`
        await deps.replayFeishuInbox(item, staleNotice)
        staleUrgentCount++
        recoveredInbox++
        continue
      }
      if (!urgent && !highSensitive && ageMs > policy.normalRequestTtlMs) {
        inbox.markNeedsReview(item.id, `消息已延迟 ${formatDuration(ageMs)}，超过自动处理有效期，请老板人工确认`)
        staleNormalCount++
        continue
      }
      await deps.replayFeishuInbox(item)
      recoveredInbox++
    } else if (item.provider === 'weixin') {
      if (ageMs > policy.normalRequestTtlMs) {
        inbox.markNeedsReview(item.id, `微信消息已延迟 ${formatDuration(ageMs)}，请人工核对`)
        staleNormalCount++
      } else if (deps.replayWeixinInbox) {
        await deps.replayWeixinInbox(item)
        recoveredInbox++
      }
    }
  }

  // 6. 检查财务台账异常
  const financeAnomalies = store.findFinanceAnomalies(ownerId)

  const lines: string[] = []
  if (offlineMs >= policy.reportOfflineThresholdMs) {
    lines.push(`Kairo 离线约 ${formatDuration(offlineMs)}，现已恢复运行并完成状态对账：`)
  }
  if (staleUrgentCount) lines.push(`- 🚨 ${staleUrgentCount} 条历史紧急事件已建卡，请先核实当前是否恢复`)
  if (recoveredCards) lines.push(`- ♻️ 已自动恢复 ${recoveredCards} 张重启前未结算的拍板卡`)
  if (manualReviewCards) lines.push(`- ⚠️ ${manualReviewCards} 张拍板卡发送中途中断，已转人工核对`)
  if (recoveredInbox && recoveredInbox > staleUrgentCount) {
    lines.push(`- 📥 已补处理 ${recoveredInbox - staleUrgentCount} 条中断前收到的消息`)
  }
  if (staleNormalCount) lines.push(`- ⏳ ${staleNormalCount} 条超期普通消息已暂停自动处理，等待人工确认`)
  if (expiredAutoReplies) lines.push(`- 🛑 已取消 ${expiredAutoReplies} 条超期/已暂停的自动回复`)
  if (unknownOutbox) lines.push(`- ❓ ${unknownOutbox} 条外部发送结果未知（请人工核对后决定重发或标为已处理）`)
  if (cancelledFinanceDispatches) lines.push(`- 💳 已取消 ${cancelledFinanceDispatches} 条已结单财务卡的过期补发任务`)
  if (financeAnomalies.length) lines.push(`- 💳 ${financeAnomalies.length} 笔财务审批单需要核对（${financeAnomalies.map(a => a.approvalId).join('、')}）`)

  const hasFindings = Boolean(
    staleUrgentCount || staleNormalCount || recoveredCards || manualReviewCards ||
    recoveredInbox || expiredAutoReplies || expiredOutbox || unknownOutbox ||
    cancelledFinanceDispatches || financeAnomalies.length || offlineMs >= policy.reportOfflineThresholdMs,
  )

  const summaryText = hasFindings
    ? ['📋 **离线恢复报告**', ...(lines.length ? lines : ['恢复对账完成，未发现异常积压。'])].join('\n')
    : ''

  return {
    generatedAt: new Date(now).toISOString(),
    offlineMs,
    staleUrgentCount,
    staleNormalCount,
    recoveredCards,
    manualReviewCards,
    recoveredInbox,
    expiredAutoReplies,
    expiredOutbox,
    unknownOutbox,
    cancelledFinanceDispatches,
    expiredIntakes,
    financeAnomalies,
    hasFindings,
    summaryText,
  }
}
