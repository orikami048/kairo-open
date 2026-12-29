import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { normalizeDelivery } from '../feishu.ts'
import type { DeliveryResult, IncomingMessage } from '../feishu.ts'
import { isFeishuApprovalPermissionError, readFeishuApprovalCapability, writeFeishuApprovalCapability } from '../feishu-approval.ts'
import type { FeishuExternalApprovalInput } from '../feishu-approval.ts'
import type { InboxItem } from '../inbox.ts'
import type { OutboxItem } from '../outbox.ts'
import { runStartupRecovery } from '../recovery.ts'
import type { OfflineRecoveryReport, RecoveryPolicy } from '../recovery.ts'
import { MAX_BOSS_ARTIFACT_BYTES } from './artifacts.ts'
import type { AppContext } from './context.ts'
import { renderBossDispatchProgressCard, renderEmployeeDispatchCard } from '../dispatch/cards.ts'

// 按底层 Store 实例共享协同刷卡串行队列，跨桌面多会话实例同样防旧版 PATCH 覆盖新版
const sharedDispatchPatchQueues = new WeakMap<object, Map<string, Promise<DeliveryResult>>>()

export class DeliveryService {
  private readonly ctx: AppContext
  private draining: Promise<{ processed: number, accepted: number, retryWait: number, unknown: number }> | null = null
  private recovering: Promise<OfflineRecoveryReport> | null = null
  private readonly activeOutboxIds = new Set<string>()
  private readonly approvalSyncQueues = new Map<string, Promise<DeliveryResult>>()

  constructor(ctx: AppContext) { this.ctx = ctx }

  private getDispatchPatchQueueMap(): Map<string, Promise<DeliveryResult>> {
    let map = sharedDispatchPatchQueues.get(this.ctx.store.db)
    if (!map) {
      map = new Map()
      sharedDispatchPatchQueues.set(this.ctx.store.db, map)
    }
    return map
  }

  private serializeApprovalSync(recordId: string, fn: () => Promise<DeliveryResult>): Promise<DeliveryResult> {
    const prev = this.approvalSyncQueues.get(recordId) ?? Promise.resolve<DeliveryResult>({ status: 'accepted' })
    const next = prev.catch(() => ({ status: 'accepted' as const })).then(fn)
    const tracked = next.finally(() => {
      if (this.approvalSyncQueues.get(recordId) === tracked) this.approvalSyncQueues.delete(recordId)
    })
    this.approvalSyncQueues.set(recordId, tracked)
    return tracked
  }

  // 所有协同进度卡刷新（实时投递 / 后台补发 / 手动重试 / 跨会话实例）共用同一串行队列，杜绝旧版 PATCH 后落地覆盖新版完成态
  private serializeDispatchPatch(dispatchId: string, fn: () => Promise<DeliveryResult>): Promise<DeliveryResult> {
    const queues = this.getDispatchPatchQueueMap()
    const prev = queues.get(dispatchId) ?? Promise.resolve<DeliveryResult>({ status: 'accepted' })
    const next = prev.catch(() => ({ status: 'accepted' as const })).then(fn)
    const tracked = next.finally(() => {
      if (queues.get(dispatchId) === tracked) queues.delete(dispatchId)
    })
    queues.set(dispatchId, tracked)
    return tracked
  }

  async deliverOutboxItem(item: OutboxItem, ignoreSchedule = false): Promise<DeliveryResult> {
    if (item.effectType === 'dispatch_card_patch') {
      return this.serializeDispatchPatch(item.aggregateId, () => this.deliverOutboxItemCore(item, ignoreSchedule))
    }
    return this.deliverOutboxItemCore(item, ignoreSchedule)
  }

  private async deliverOutboxItemCore(item: OutboxItem, ignoreSchedule = false): Promise<DeliveryResult> {
    if (!this.ctx.isActive) return { status: 'rejected', reason: '老板身份已切换' }
    const now = this.ctx.clock()
    if (item.ownerId !== this.ctx.config.bossOpenId) {
      const claim = this.ctx.outbox.beginSend(item.id, 5_000, true)
      if (claim) this.ctx.outbox.markRejected(item.id, claim.leaseToken, '老板身份已变更，已拦截旧外发任务')
      return { status: 'rejected', reason: '老板身份已变更' }
    }
    if (item.expiresAt !== null && now >= item.expiresAt) {
      this.ctx.outbox.markExpired(item.id, '已超出补发有效期，请人工核对')
      return { status: 'rejected', reason: '已超出补发有效期' }
    }
    if (item.effectType === 'finance_dispatch') {
      const currentFinanceOpenId = this.ctx.config.financeOpenId?.trim() || ''
      const approval = this.ctx.store.getFinanceApproval(this.ctx.config.bossOpenId, item.aggregateId)
      const finCardId = typeof item.payload.financeCardId === 'string' ? item.payload.financeCardId : ''
      const finCard = finCardId ? this.ctx.store.getCard(finCardId) : undefined
      if (!approval || approval.status !== 'pending_finance' ||
          (finCardId && approval.financeCardId !== finCardId) ||
          !currentFinanceOpenId || item.recipientId !== currentFinanceOpenId || approval.financeOpenId !== currentFinanceOpenId ||
          (finCard && finCard.state !== 'open')) {
        const claim = this.ctx.outbox.beginSend(item.id, 5_000, true)
        if (claim) this.ctx.outbox.markRejected(item.id, claim.leaseToken, '审批单已非待打款状态、卡已失效或财务执行人已变更，取消补发')
        return { status: 'rejected', reason: '审批单已结单、卡已失效或财务执行人已变更' }
      }
    }
    if (item.effectType === 'auto_reply') {
      const ruleId = typeof item.payload.ruleId === 'string' ? item.payload.ruleId : ''
      const rule = ruleId ? this.ctx.store.getStaffPreference(this.ctx.config.bossOpenId, ruleId) : undefined
      if (ruleId && (!rule || rule.status !== 'auto')) {
        this.ctx.outbox.markExpired(item.id, '自动规则已暂停或删除，已取消自动回复')
        return { status: 'rejected', reason: '自动规则已暂停' }
      }
    }
    if (item.effectType.startsWith('dispatch_')) {
      if (item.accountId !== this.ctx.accountId) {
        const claim = this.ctx.outbox.beginSend(item.id, 5_000, true)
        if (claim) this.ctx.outbox.markRejected(item.id, claim.leaseToken, '飞书应用账号已变更，已拦截旧协同任务')
        return { status: 'rejected', reason: '飞书应用账号已变更' }
      }
      const snap = this.ctx.dispatch.getSnapshot(item.aggregateId)
      const targetId = typeof item.payload.targetId === 'string' ? item.payload.targetId : ''
      const target = targetId ? snap?.targets.find(t => t.id === targetId) : undefined
      if (!snap) {
        this.ctx.outbox.markExpired(item.id, '关联协同单不存在，已取消发送')
        return { status: 'rejected', reason: '协同单不存在' }
      }
      if (item.effectType === 'dispatch_send' && (snap.dispatch.status === 'cancelled' || !target || target.status === 'cancelled')) {
        this.ctx.outbox.markExpired(item.id, '协同已取消，停止向员工发送')
        return { status: 'rejected', reason: '协同已取消' }
      }
      if (item.effectType === 'dispatch_remind' && (snap.dispatch.status !== 'active' || !target || target.status !== 'pending')) {
        this.ctx.outbox.markExpired(item.id, '员工已回复或协同已结束，已取消提醒')
        return { status: 'rejected', reason: '员工已回复或协同已结束' }
      }
      if (item.effectType === 'dispatch_boss_card' && (snap.dispatch.status === 'cancelled' || !!snap.dispatch.bossCardMessageId)) {
        this.ctx.outbox.markExpired(item.id, snap.dispatch.bossCardMessageId ? '老板进度卡已发送，跳过重复发送' : '协同已取消，跳过进度卡发送')
        return { status: 'rejected', reason: '进度卡无需发送' }
      }
      if (item.effectType === 'dispatch_card_patch' && (!snap.dispatch.bossCardMessageId || item.aggregateVersion < snap.dispatch.version)) {
        this.ctx.outbox.markExpired(item.id, !snap.dispatch.bossCardMessageId ? '老板进度卡尚未送达，等待送达后自动补刷' : '已有更新版本的协同进度，跳过旧版本刷卡')
        return { status: 'rejected', reason: '协同进度卡版本已过期或尚未就绪' }
      }
      if (item.effectType === 'dispatch_boss_notice' && snap.dispatch.status === 'cancelled') {
        this.ctx.outbox.markExpired(item.id, '协同已取消，停止发送老板通知')
        return { status: 'rejected', reason: '协同已取消' }
      }
    }
    if (item.dedupWindowUntil !== null && now > item.dedupWindowUntil && item.attempts > 0
      && item.effectType !== 'card_patch' && item.effectType !== 'dispatch_card_patch' && item.effectType !== 'feishu_approval_sync') {
      const claim = this.ctx.outbox.beginSend(item.id, 5_000, true)
      if (claim) {
        this.ctx.outbox.markUnknown(item.id, claim.leaseToken, '超出平台去重窗口且曾尝试发送，已转人工核对防重发')
        if (item.effectType === 'dispatch_send') {
          this.ctx.dispatch.onTargetDeliveryFailed(item.aggregateId, String(item.payload.targetId || ''), 'unknown')
        }
      }
      return { status: 'unknown', reason: '超出平台去重窗口，请人工核对' }
    }

    // 明确未连接飞书时仅标为 retry_wait 等待重连，不消耗发送尝试次数与平台 1 小时去重窗口，保证长时间断网恢复后仍可正常自动补发
    if (this.ctx.transport.isConnected && !this.ctx.transport.isConnected() && item.effectType !== 'feishu_approval_sync') {
      this.ctx.outbox.markDeferredOffline(item.id, '飞书当前未连接，待恢复后自动补发')
      return { status: 'retryable', reason: '飞书当前未连接，待恢复后自动补发' }
    }

    const claimed = this.ctx.outbox.beginSend(item.id, 30_000, ignoreSchedule)
    if (!claimed) {
      const latest = this.ctx.outbox.getById(item.id)
      if (latest?.state === 'accepted') return { status: 'accepted', remoteId: latest.remoteId ?? undefined }
      if (latest?.state === 'unknown') return { status: 'unknown', reason: latest.lastError || '发送结果未知' }
      return { status: 'retryable', reason: latest?.lastError || '待补发' }
    }

    const { leaseToken } = claimed
    this.activeOutboxIds.add(item.id)
    const leaseTimer = setInterval(() => {
      try { this.ctx.outbox.renewLease(item.id, leaseToken, 30_000) } catch {}
    }, 10_000)
    leaseTimer.unref()
    try {
      if (item.effectType === 'finance_dispatch') {
        const finCardId = String(item.payload.financeCardId || '')
        const approvalId = item.aggregateId
        const finCard = finCardId ? this.ctx.store.getCard(finCardId) : undefined
        if (!finCard) {
          this.ctx.outbox.markRejected(item.id, leaseToken, '财务执行卡不存在')
          return { status: 'rejected', reason: '财务执行卡不存在' }
        }
        const msgId = await this.ctx.transport.sendCard(item.recipientId, finCard, { uuid: item.requestUuid })
        if (!msgId) {
          this.ctx.outbox.markRetryWait(item.id, leaseToken, '飞书当前未连接或发送未返回消息 ID')
          return { status: 'retryable', reason: '飞书当前未连接或发送失败' }
        }
        this.ctx.outbox.markAccepted(item.id, leaseToken, msgId)
        this.ctx.store.setMessageId(finCardId, msgId)
        this.ctx.store.bindFinanceMessageId(approvalId, finCardId, msgId)
        // 发送期间若审批单已变为已打款/退回/作废、已派发新卡或本地卡已结束，顺手关闭刚送达的外部卡片，绝不留下可点击旧卡
        const latestCard = this.ctx.store.getCard(finCardId)
        const latestApproval = this.ctx.store.getFinanceApproval(this.ctx.config.bossOpenId, approvalId)
        const cardSuperseded = Boolean(latestApproval && (
          latestApproval.status === 'paid'
          || latestApproval.status === 'returned'
          || latestApproval.status === 'cancelled'
          || (latestApproval.financeCardId && latestApproval.financeCardId !== finCardId)
        ))
        if (cardSuperseded || (latestCard && latestCard.state !== 'open')) {
          if (latestCard && latestCard.state === 'open') {
            this.ctx.store.finishCard(finCardId, `审批单 ${approvalId} 状态已变更，本卡片已自动失效。`, 'closed')
          }
          const closedCard = this.ctx.store.getCard(finCardId)
          if (closedCard) {
            const patchRes = normalizeDelivery(
              await this.ctx.transport.patchCard(msgId, closedCard).catch(err => ({
                status: 'retryable' as const,
                reason: err instanceof Error ? err.message : '更新财务卡失败',
              })),
            )
            if (patchRes.status !== 'accepted') {
              this.ctx.outbox.enqueue({
                effectKey: `card-patch:${finCardId}:${closedCard.state}:${Date.now()}`,
                ownerId: this.ctx.config.bossOpenId,
                aggregateId: finCardId,
                aggregateVersion: 1,
                effectType: 'card_patch',
                provider: 'feishu',
                accountId: this.ctx.accountId,
                recipientId: item.recipientId,
                payload: { cardId: finCardId, messageId: msgId },
                expiresAt: this.ctx.clock() + 24 * 60 * 60_000,
              })
            }
          }
        }
        this.ctx.onStateChange?.('finance')
        return { status: 'accepted', remoteId: msgId }
      }

      if (item.effectType === 'feishu_approval_sync') {
        const recordId = String(item.payload.recordId || item.aggregateId)
        const storedInput = item.payload.approvalInput as FeishuExternalApprovalInput | undefined
        if (!storedInput || !this.ctx.transport.syncExternalApproval) {
          this.ctx.outbox.markRejected(item.id, leaseToken, '当前通道未启用飞书审批同步')
          return { status: 'rejected', reason: '当前通道未启用飞书审批同步' }
        }
        return await this.serializeApprovalSync(recordId, async () => {
          if (!this.ctx.isActive) {
            this.ctx.outbox.markRejected(item.id, leaseToken, '老板身份已切换')
            return { status: 'rejected', reason: '老板身份已切换' }
          }
          const latestRecord = this.ctx.store.getApprovalAuditById(this.ctx.config.bossOpenId, recordId)
          if (!latestRecord || item.aggregateVersion < latestRecord.version) {
            this.ctx.outbox.markRejected(item.id, leaseToken, '已有更新版本的飞书审批同步记录，跳过旧版本')
            return { status: 'rejected', reason: '已有更新版本的飞书审批同步记录' }
          }
          // 同步前同时复核关联财务审批单最新业务版本与状态，防止旧快照覆盖最新财务状态
          const latestFin = latestRecord.financeApprovalId
            ? this.ctx.store.getFinanceApproval(this.ctx.config.bossOpenId, latestRecord.financeApprovalId)
            : undefined
          const payloadFinVer = typeof item.payload.financeApprovalVersion === 'number'
            ? item.payload.financeApprovalVersion : undefined
          if (latestFin && payloadFinVer !== undefined && payloadFinVer < latestFin.version && latestFin.status !== 'pending_finance') {
            this.ctx.outbox.markRejected(item.id, leaseToken, '关联财务审批单状态已变更，跳过旧同步任务')
            return { status: 'rejected', reason: '关联财务审批单状态已变更' }
          }
          // 动态刷新敏感字段：严禁沿用历史快照中的已撤权财务抄送人、旧外部钓鱼链接或过时财务状态文案
          const currentFinanceOpenId = this.ctx.config.financeOpenId?.trim() || ''
          const effectiveStatus = latestFin?.status === 'cancelled' ? 'CANCELED' : storedInput.status
          const effectiveFinanceStatusText = latestFin
            ? (latestFin.status === 'paid'
                ? `✅ 已打款（${latestFin.voucherNote || '财务已确认打款/核销'}）`
                : latestFin.status === 'returned'
                  ? `⚠️ 退回补材料（${latestFin.voucherNote || '凭证不全，请补充材料'}）`
                  : latestFin.status === 'cancelled'
                    ? `⛔ 已作废（${latestFin.voucherNote || '已作废取消'}）`
                    : '待财务打款')
            : storedInput.financeStatusText
          const freshInput: FeishuExternalApprovalInput = {
            ...storedInput,
            status: effectiveStatus,
            financeStatusText: effectiveFinanceStatusText,
            approverOpenId: this.ctx.config.bossOpenId,
            ccOpenIds: currentFinanceOpenId ? [currentFinanceOpenId] : [],
            linkUrl: this.ctx.config.approvalLinkBase || 'http://127.0.0.1:3188/#decisions',
          }
          const metaKey = 'feishu_ext_approval_code:' + this.ctx.accountId
          const cachedCode = this.ctx.store.getMeta(metaKey) || ''
          const beforeSubmit = () => {
            if (!this.ctx.isActive) return '老板身份已切换'
            const curRec = this.ctx.store.getApprovalAuditById(this.ctx.config.bossOpenId, recordId)
            if (!curRec || item.aggregateVersion < curRec.version) return '已有更新版本的飞书审批同步记录'
            const curFin = curRec.financeApprovalId
              ? this.ctx.store.getFinanceApproval(this.ctx.config.bossOpenId, curRec.financeApprovalId)
              : undefined
            if (curFin && payloadFinVer !== undefined && payloadFinVer < curFin.version && curFin.status !== 'pending_finance') {
              return '关联财务审批单状态已变更'
            }
            return null
          }
          const res = await this.ctx.transport.syncExternalApproval!(freshInput, cachedCode, { beforeSubmit })
          const postRecord = this.ctx.store.getApprovalAuditById(this.ctx.config.bossOpenId, recordId)
          if (!postRecord || item.aggregateVersion < postRecord.version) {
            this.ctx.outbox.markRejected(item.id, leaseToken, '同步返回时已有更新版本，忽略迟到回执')
            return { status: 'rejected', reason: '已有更新版本的飞书审批同步记录' }
          }
          if (res.status === 'accepted') {
            if (res.approvalCode) {
              try { this.ctx.store.setMeta(metaKey, res.approvalCode) } catch {}
            }
            writeFeishuApprovalCapability((k, v, ts) => this.ctx.store.setMeta(k, v, ts), this.ctx.accountId, {
              state: 'available',
              checkedAt: this.ctx.clock(),
            })
            const instId = res.instanceId || res.remoteId || freshInput.instanceId
            this.ctx.store.markApprovalAuditSynced(recordId, res.approvalCode || cachedCode, instId, item.aggregateVersion)
            this.ctx.outbox.markAccepted(item.id, leaseToken, instId)
            this.ctx.onStateChange?.('approval-audit')
            return { status: 'accepted', remoteId: instId }
          }
          if (res.status === 'rejected') {
            const reason = res.reason || '飞书审批留痕同步被拒绝'
            if (res.permissionDenied || isFeishuApprovalPermissionError(undefined, reason)) {
              writeFeishuApprovalCapability((k, v, ts) => this.ctx.store.setMeta(k, v, ts), this.ctx.accountId, {
                state: 'permission_missing',
                checkedAt: this.ctx.clock(),
                errorCode: 99991672,
                reason,
              })
            }
            this.ctx.store.markApprovalAuditFailed(recordId, reason, 'failed', item.aggregateVersion)
            this.ctx.outbox.markRejected(item.id, leaseToken, reason)
            this.ctx.onStateChange?.('approval-audit')
            return { status: 'rejected', reason }
          }
          const reason = res.reason || '飞书暂未连接，等待自动补发'
          const prevCap = readFeishuApprovalCapability(k => this.ctx.store.getMeta(k), this.ctx.accountId)
          if (prevCap.state === 'unknown') {
            writeFeishuApprovalCapability((k, v, ts) => this.ctx.store.setMeta(k, v, ts), this.ctx.accountId, {
              state: 'degraded',
              checkedAt: this.ctx.clock(),
              reason,
            })
          }
          this.ctx.store.markApprovalAuditFailed(recordId, reason, 'pending', item.aggregateVersion)
          this.ctx.outbox.markRetryWait(item.id, leaseToken, reason)
          this.ctx.onStateChange?.('approval-audit')
          return { status: 'retryable', reason }
        })
      }

      if (item.effectType === 'boss_artifact') {
        if (!this.ctx.isActive || item.ownerId !== this.ctx.config.bossOpenId || item.recipientId !== this.ctx.config.bossOpenId) {
          this.ctx.outbox.markRejected(item.id, leaseToken, '老板身份已变更，禁止外发旧任务文件')
          return { status: 'rejected', reason: '老板身份已变更' }
        }
        const snapshotPath = typeof item.payload.snapshotPath === 'string' ? item.payload.snapshotPath : ''
        const fileName = typeof item.payload.fileName === 'string' ? item.payload.fileName : 'artifact.bin'
        const kind = item.payload.kind === 'image' ? 'image' : 'file'
        const expectedSha = typeof item.payload.sha256 === 'string' ? item.payload.sha256 : ''
        if (!snapshotPath || !existsSync(snapshotPath)) {
          this.ctx.outbox.markRejected(item.id, leaseToken, '产物快照不存在或已清理')
          return { status: 'rejected', reason: '产物快照不存在' }
        }
        const buf = readFileSync(snapshotPath)
        if (!buf.length || buf.length > MAX_BOSS_ARTIFACT_BYTES) {
          this.ctx.outbox.markRejected(item.id, leaseToken, '产物大小超过 10MB 限制')
          return { status: 'rejected', reason: '产物超限' }
        }
        if (expectedSha && createHash('sha256').update(buf).digest('hex') !== expectedSha) {
          this.ctx.outbox.markRejected(item.id, leaseToken, '产物快照校验不一致，已拦截发送')
          return { status: 'rejected', reason: '产物快照校验失败' }
        }
        let res: DeliveryResult
        if (kind === 'image') {
          if (!this.ctx.transport.uploadImage || !this.ctx.transport.sendImage) {
            this.ctx.outbox.markRejected(item.id, leaseToken, '当前通道不支持发送图片')
            return { status: 'rejected', reason: '当前通道不支持发送图片' }
          }
          const imageKey = await this.ctx.transport.uploadImage(buf)
          if (!imageKey) {
            this.ctx.outbox.markRetryWait(item.id, leaseToken, '飞书图片上传失败，等待补发')
            return { status: 'retryable', reason: '飞书图片上传失败' }
          }
          res = normalizeDelivery(await this.ctx.transport.sendImage(item.recipientId, imageKey, { uuid: item.requestUuid }))
        } else {
          if (!this.ctx.transport.sendFile) {
            this.ctx.outbox.markRejected(item.id, leaseToken, '当前通道不支持发送文件')
            return { status: 'rejected', reason: '当前通道不支持发送文件' }
          }
          res = normalizeDelivery(await this.ctx.transport.sendFile(item.recipientId, buf, fileName, { uuid: item.requestUuid }))
        }
        if (res.status === 'accepted') this.ctx.outbox.markAccepted(item.id, leaseToken, res.remoteId)
        else if (res.status === 'unknown') this.ctx.outbox.markUnknown(item.id, leaseToken, res.reason)
        else if (res.status === 'rejected') this.ctx.outbox.markRejected(item.id, leaseToken, res.reason)
        else this.ctx.outbox.markRetryWait(item.id, leaseToken, res.reason)
        return res
      }

      const stillActiveScope = () =>
        this.ctx.isActive && item.ownerId === this.ctx.config.bossOpenId && item.accountId === this.ctx.accountId
      const itemScope = { ownerOpenId: item.ownerId, accountId: item.accountId }

      if (item.effectType === 'dispatch_send') {
        const dispatchId = item.aggregateId
        const targetId = String(item.payload.targetId || '')
        const snap = this.ctx.dispatch.getSnapshot(dispatchId)
        const target = snap?.targets.find(t => t.id === targetId)
        if (!snap || snap.dispatch.status === 'cancelled' || !target || target.status === 'cancelled') {
          this.ctx.outbox.markExpired(item.id, '协同已取消或目标无效', leaseToken)
          return { status: 'rejected', reason: '协同已取消' }
        }
        const text = String(item.payload.text ?? target.outboundText ?? '')
        if (this.ctx.transport.sendRawCard) {
          const card = renderEmployeeDispatchCard(snap.dispatch, target)
          // 协同发送禁 SDK 内部自动重试，统一由 Outbox 复核取消态与身份后再重试
          const msgId = await this.ctx.transport.sendRawCard(item.recipientId, card, { uuid: item.requestUuid, noRetry: true })
          if (!msgId) {
            const afterRetry = this.ctx.outbox.markRetryWait(item.id, leaseToken, '飞书当前未连接或协同回执卡发送失败')
            if (afterRetry?.state === 'unknown') {
              if (stillActiveScope()) this.ctx.dispatch.onTargetDeliveryFailed(dispatchId, targetId, 'unknown')
              else this.ctx.store.dispatch.reconcileTargetFailed(itemScope, dispatchId, targetId, 'unknown', this.ctx.clock())
            }
            return { status: 'retryable', reason: '飞书当前未连接或发送失败' }
          }
          if (stillActiveScope()) {
            this.ctx.store.dispatch.transaction(() => {
              this.ctx.outbox.markAccepted(item.id, leaseToken, msgId)
              this.ctx.dispatch.onTargetSent(dispatchId, targetId, msgId)
            })
            this.ctx.staff.recordStaffOutbound(item.recipientId, text, { id: item.id, kind: 'boss_reply' })
            this.ctx.onStateChange?.('dispatch')
          } else {
            this.ctx.store.dispatch.transaction(() => {
              this.ctx.outbox.markAccepted(item.id, leaseToken, msgId)
              this.ctx.store.dispatch.reconcileTargetSent(itemScope, dispatchId, targetId, msgId, this.ctx.clock())
            })
          }
          return { status: 'accepted', remoteId: msgId }
        }
        const res = normalizeDelivery(await this.ctx.transport.sendText(item.recipientId, text, { uuid: item.requestUuid, noRetry: true }))
        if (res.status === 'accepted') {
          const remoteId = res.remoteId ?? ''
          if (stillActiveScope()) {
            this.ctx.store.dispatch.transaction(() => {
              this.ctx.outbox.markAccepted(item.id, leaseToken, res.remoteId)
              this.ctx.dispatch.onTargetSent(dispatchId, targetId, remoteId)
            })
            this.ctx.staff.recordStaffOutbound(item.recipientId, text, { id: item.id, kind: 'boss_reply' })
            this.ctx.onStateChange?.('dispatch')
          } else {
            this.ctx.store.dispatch.transaction(() => {
              this.ctx.outbox.markAccepted(item.id, leaseToken, res.remoteId)
              this.ctx.store.dispatch.reconcileTargetSent(itemScope, dispatchId, targetId, remoteId, this.ctx.clock())
            })
          }
        } else if (res.status === 'unknown') {
          this.ctx.outbox.markUnknown(item.id, leaseToken, res.reason)
          if (stillActiveScope()) this.ctx.dispatch.onTargetDeliveryFailed(dispatchId, targetId, 'unknown')
          else this.ctx.store.dispatch.reconcileTargetFailed(itemScope, dispatchId, targetId, 'unknown', this.ctx.clock())
        } else if (res.status === 'rejected') {
          this.ctx.outbox.markRejected(item.id, leaseToken, res.reason)
          if (stillActiveScope()) this.ctx.dispatch.onTargetDeliveryFailed(dispatchId, targetId, 'failed')
          else this.ctx.store.dispatch.reconcileTargetFailed(itemScope, dispatchId, targetId, 'failed', this.ctx.clock())
        } else {
          const afterRetry = this.ctx.outbox.markRetryWait(item.id, leaseToken, res.reason)
          if (afterRetry?.state === 'unknown') {
            if (stillActiveScope()) this.ctx.dispatch.onTargetDeliveryFailed(dispatchId, targetId, 'unknown')
            else this.ctx.store.dispatch.reconcileTargetFailed(itemScope, dispatchId, targetId, 'unknown', this.ctx.clock())
          }
        }
        return res
      }

      if (item.effectType === 'dispatch_boss_card') {
        const dispatchId = item.aggregateId
        const snap = this.ctx.dispatch.getSnapshot(dispatchId)
        if (!snap || snap.dispatch.status === 'cancelled' || snap.dispatch.bossCardMessageId) {
          this.ctx.outbox.markExpired(item.id, '老板进度卡无需重复发送', leaseToken)
          return { status: 'rejected', reason: '老板进度卡无需发送' }
        }
        if (!this.ctx.transport.sendRawCard) {
          this.ctx.outbox.markRejected(item.id, leaseToken, '当前通道不支持发送协同进度卡')
          return { status: 'rejected', reason: '当前通道不支持发送协同进度卡' }
        }
        const card = renderBossDispatchProgressCard(snap)
        const msgId = await this.ctx.transport.sendRawCard(item.recipientId, card, { uuid: item.requestUuid, noRetry: true })
        if (!msgId) {
          this.ctx.outbox.markRetryWait(item.id, leaseToken, '飞书当前未连接或协同进度卡发送失败')
          return { status: 'retryable', reason: '飞书当前未连接或发送失败' }
        }
        if (stillActiveScope()) {
          this.ctx.store.dispatch.transaction(() => {
            this.ctx.outbox.markAccepted(item.id, leaseToken, msgId)
            this.ctx.dispatch.onBossCardSent(dispatchId, msgId)
          })
          this.ctx.onStateChange?.('dispatch')
        } else {
          this.ctx.store.dispatch.transaction(() => {
            this.ctx.outbox.markAccepted(item.id, leaseToken, msgId)
            this.ctx.store.dispatch.bindBossCard(itemScope, dispatchId, msgId)
          })
        }
        return { status: 'accepted', remoteId: msgId }
      }

      if (item.effectType === 'dispatch_card_patch') {
        const dispatchId = item.aggregateId
        const snap = this.ctx.dispatch.getSnapshot(dispatchId)
        if (!snap || !snap.dispatch.bossCardMessageId || item.aggregateVersion < snap.dispatch.version) {
          this.ctx.outbox.markExpired(item.id, '协同进度卡已有更新版本或尚未送达', leaseToken)
          return { status: 'rejected', reason: '协同进度卡版本已过期' }
        }
        if (!this.ctx.transport.patchRawCard) {
          this.ctx.outbox.markRejected(item.id, leaseToken, '当前通道不支持刷新协同进度卡')
          return { status: 'rejected', reason: '当前通道不支持刷新协同进度卡' }
        }
        await this.ctx.transport.patchRawCard(snap.dispatch.bossCardMessageId, renderBossDispatchProgressCard(snap), false)
        this.ctx.outbox.markAccepted(item.id, leaseToken, snap.dispatch.bossCardMessageId)
        if (stillActiveScope()) this.ctx.onStateChange?.('dispatch')
        return { status: 'accepted', remoteId: snap.dispatch.bossCardMessageId }
      }

      if (item.effectType === 'dispatch_remind') {
        const dispatchId = item.aggregateId
        const targetId = String(item.payload.targetId || '')
        const snap = this.ctx.dispatch.getSnapshot(dispatchId)
        const target = snap?.targets.find(t => t.id === targetId)
        if (!snap || snap.dispatch.status !== 'active' || !target || target.status !== 'pending') {
          this.ctx.outbox.markExpired(item.id, '员工已回复或协同已结束，已取消提醒', leaseToken)
          return { status: 'rejected', reason: '员工已回复或协同已结束' }
        }
        const text = String(item.payload.text ?? '')
        const res = normalizeDelivery(await this.ctx.transport.sendText(item.recipientId, text, { uuid: item.requestUuid, noRetry: true }))
        if (res.status === 'accepted') {
          const acceptedAt = Math.max(this.ctx.clock(), Number(item.payload.requestedAt ?? item.createdAt))
          this.ctx.store.dispatch.transaction(() => {
            this.ctx.outbox.markAccepted(item.id, leaseToken, res.remoteId)
            this.ctx.store.dispatch.reconcileReminderAccepted(
              itemScope, dispatchId, targetId, item.id, res.remoteId ?? '', acceptedAt,
            )
          })
          if (stillActiveScope()) {
            this.ctx.staff.recordStaffOutbound(item.recipientId, text, { id: item.id, kind: 'boss_reply' })
            this.ctx.onStateChange?.('dispatch')
          }
        } else if (res.status === 'unknown') {
          this.ctx.outbox.markUnknown(item.id, leaseToken, res.reason)
        } else if (res.status === 'rejected') {
          this.ctx.outbox.markRejected(item.id, leaseToken, res.reason)
        } else {
          this.ctx.outbox.markRetryWait(item.id, leaseToken, res.reason)
        }
        return res
      }

      if (item.effectType === 'dispatch_boss_notice') {
        const snap = this.ctx.dispatch.getSnapshot(item.aggregateId)
        if (!snap || snap.dispatch.status === 'cancelled') {
          this.ctx.outbox.markExpired(item.id, '协同已取消，停止发送老板通知', leaseToken)
          return { status: 'rejected', reason: '协同已取消' }
        }
        const text = String(item.payload.text ?? '')
        const res = this.ctx.transport.sendBossNotice
          ? normalizeDelivery(await this.ctx.transport.sendBossNotice(text, { uuid: item.requestUuid, noRetry: true }))
          : normalizeDelivery(await this.ctx.transport.sendText(item.recipientId, text, { uuid: item.requestUuid, noRetry: true }))
        if (res.status === 'accepted') {
          this.ctx.outbox.markAccepted(item.id, leaseToken, res.remoteId)
          if (stillActiveScope()) {
            this.ctx.boss.record(snap.dispatch.sourceChannel, 'system', text)
            this.ctx.onStateChange?.('dispatch')
          }
        } else if (res.status === 'unknown') {
          this.ctx.outbox.markUnknown(item.id, leaseToken, res.reason)
        } else if (res.status === 'rejected') {
          this.ctx.outbox.markRejected(item.id, leaseToken, res.reason)
        } else {
          this.ctx.outbox.markRetryWait(item.id, leaseToken, res.reason)
        }
        return res
      }

      if (item.effectType === 'card_patch') {
        const cardId = String(item.payload.cardId || item.aggregateId)
        const messageId = String(item.payload.messageId || '')
        const card = this.ctx.store.getCard(cardId)
        if (!card || !messageId) {
          this.ctx.outbox.markRejected(item.id, leaseToken, '目标卡片或消息 ID 不存在')
          return { status: 'rejected', reason: '目标卡片不存在' }
        }
        const res = normalizeDelivery(await this.ctx.transport.patchCard(messageId, card))
        if (res.status === 'accepted') this.ctx.outbox.markAccepted(item.id, leaseToken, res.remoteId)
        else if (res.status === 'unknown') this.ctx.outbox.markUnknown(item.id, leaseToken, res.reason)
        else if (res.status === 'rejected') this.ctx.outbox.markRejected(item.id, leaseToken, res.reason)
        else this.ctx.outbox.markRetryWait(item.id, leaseToken, res.reason)
        return res
      }

      const text = String(item.payload.text ?? '')
      const res = item.effectType === 'boss_notice' && this.ctx.transport.sendBossNotice
        ? normalizeDelivery(await this.ctx.transport.sendBossNotice(text, { uuid: item.requestUuid }))
        : normalizeDelivery(await this.ctx.transport.sendText(item.recipientId, text, { uuid: item.requestUuid }))

      if (res.status === 'accepted') {
        this.ctx.outbox.markAccepted(item.id, leaseToken, res.remoteId)
        await this.onOutboxAccepted(item)
      } else if (res.status === 'unknown') {
        this.ctx.outbox.markUnknown(item.id, leaseToken, res.reason)
      } else if (res.status === 'rejected') {
        this.ctx.outbox.markRejected(item.id, leaseToken, res.reason)
      } else {
        this.ctx.outbox.markRetryWait(item.id, leaseToken, res.reason)
      }
      return res
    } catch (error) {
      const reason = error instanceof Error ? error.message : '外发请求异常'
      const afterRetry = this.ctx.outbox.markRetryWait(item.id, leaseToken, reason)
      if (item.effectType === 'dispatch_send' && afterRetry?.state === 'unknown') {
        const targetId = String(item.payload.targetId || '')
        if (this.ctx.isActive && item.ownerId === this.ctx.config.bossOpenId && item.accountId === this.ctx.accountId) {
          this.ctx.dispatch.onTargetDeliveryFailed(item.aggregateId, targetId, 'unknown')
        } else {
          this.ctx.store.dispatch.reconcileTargetFailed(
            { ownerOpenId: item.ownerId, accountId: item.accountId },
            item.aggregateId,
            targetId,
            'unknown',
            this.ctx.clock(),
          )
        }
      }
      return { status: 'retryable', reason }
    } finally {
      clearInterval(leaseTimer)
      this.activeOutboxIds.delete(item.id)
    }
  }

  private async onOutboxAccepted(item: OutboxItem) {
    if (item.effectType !== 'employee_reply') return
    const cardId = item.aggregateId
    const siblings = this.ctx.outbox.listByAggregate(cardId).filter(o => o.effectType === 'employee_reply')
    if (!siblings.length || !siblings.every(o => o.state === 'accepted')) return
    const card = this.ctx.store.getCard(cardId)
    if (!card || card.state !== 'done' || !card.body.includes('未能送达')) return
    const displayName = String(item.payload.displayName || card.payload.staffRequest?.displayName || '员工')
    const replyText = String(item.payload.replyText || item.payload.text || '')
    const financeNote = String(item.payload.financeNote || '')
    this.ctx.store.finishCard(cardId, `已补发回复 ${displayName}：${replyText}${financeNote}`)
    const updated = this.ctx.store.getCard(cardId)!
    this.ctx.onStateChange?.('finished')
    if (updated.messageId) await this.ctx.transport.patchCard(updated.messageId, updated).catch(() => {})
  }

  async drainOutbox(opts: { ignoreSchedule?: boolean } = {}) {
    if (this.draining) return this.draining
    const job = (async () => {
      const owner = this.ctx.config.bossOpenId
      const list = opts.ignoreSchedule
        ? this.ctx.outbox.listPendingInOrder(owner, 50)
        : this.ctx.outbox.listDue(owner, 50)
      let processed = 0, accepted = 0, retryWait = 0, unknown = 0
      for (const item of list) {
        const res = await this.deliverOutboxItem(item, !!opts.ignoreSchedule)
        processed++
        if (res.status === 'accepted') accepted++
        else if (res.status === 'unknown') unknown++
        else if (res.status === 'retryable') retryWait++
      }
      if (processed > 0) this.ctx.onStateChange?.('outbox')
      return { processed, accepted, retryWait, unknown }
    })()
    this.draining = job
    try { return await job } finally {
      if (this.draining === job) this.draining = null
    }
  }

  async recoverOnStartup(opts: {
    mode?: 'startup' | 'manual'
    now?: () => number
    policy?: Partial<RecoveryPolicy>
    activeInboxIds?: ReadonlySet<string>
    replayWeixinInbox?: (item: InboxItem) => Promise<void>
  } = {}): Promise<OfflineRecoveryReport> {
    if (this.recovering) return this.recovering
    const job = (async () => {
      const mergedActiveInbox = new Set<string>(this.ctx.incoming.getActiveInboxIds())
      if (opts.activeInboxIds) {
        for (const id of opts.activeInboxIds) mergedActiveInbox.add(id)
      }
      const report = await runStartupRecovery({
        ownerId: this.ctx.config.bossOpenId,
        financeOpenId: this.ctx.config.financeOpenId,
        store: this.ctx.store,
        inbox: this.ctx.inbox,
        outbox: this.ctx.outbox,
        mode: opts.mode ?? 'startup',
        now: opts.now ?? this.ctx.clock,
        policy: opts.policy,
        activeInboxIds: mergedActiveInbox,
        activeOutboxIds: this.activeOutboxIds,
        preventBossWriteReplay: this.ctx.config.codexAccess === 'edit' || this.ctx.config.codexAccess === 'full',
        isCardSettling: cardId => this.ctx.cards.isSettling(cardId),
        resumeDecidedCard: async card => {
          await this.ctx.cards.finish(card, 'web', card.cardId)
        },
        replayFeishuInbox: async (item, staleNotice) => {
          await this.ctx.incoming.handleIncomingMessage(item.payload as IncomingMessage, { inboxId: item.id, staleNotice })
        },
        replayWeixinInbox: opts.replayWeixinInbox,
      })
      if (report.hasFindings && report.summaryText) {
        this.ctx.boss.record('web', 'system', report.summaryText)
      }
      return report
    })()
    this.recovering = job
    try { return await job } finally {
      if (this.recovering === job) this.recovering = null
    }
  }
}
