import { randomUUID } from 'node:crypto'
import { readFeishuApprovalCapability } from '../feishu-approval.ts'
import type { FeishuExternalApprovalInput } from '../feishu-approval.ts'
import { runInTransaction } from '../inbox.ts'
import type { OutboxItem } from '../outbox.ts'
import type { ApprovalAuditRecord, FinanceApprovalStatus, PendingCard } from '../store.ts'
import type { AppContext } from './context.ts'

export class FinanceService {
  private readonly ctx: AppContext

  constructor(ctx: AppContext) { this.ctx = ctx }

  async dispatchFinanceApproval(approvalId: string) {
    if (!this.ctx.isActive) return { ok: false as const, pushed: false, detail: '账号身份已切换' }
    const owner = this.ctx.config.bossOpenId
    const approval = this.ctx.store.getFinanceApproval(owner, approvalId)
    if (!approval) return { ok: false as const, pushed: false, detail: '审批单不存在' }
    if (approval.status === 'paid' || approval.status === 'cancelled') {
      return { ok: false as const, pushed: false, approval, detail: '已打款或已取消的单据不可重复推送给财务' }
    }
    const financeOpenId = this.ctx.config.financeOpenId?.trim() || ''
    if (!financeOpenId) {
      return { ok: false as const, pushed: false, approval, detail: '请先在「远程连接 → 飞书」配置财务执行人 Open ID' }
    }
    const financeName = this.ctx.config.financeName?.trim() || '财务'

    const amountText = approval.amountCny !== null ? `¥${approval.amountCny.toLocaleString('zh-CN')}（${approval.amountCny} 元）` : '以批示原文为准'
    const evidenceText = approval.evidenceLinks.length ? approval.evidenceLinks.join('\n') : '未附链接，请财务核验发票/凭证与收款账户后再打款'
    const approvedLocal = new Date(approval.approvedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })
    const finCardId = randomUUID().replaceAll('-', '')
    const finCard: PendingCard = {
      cardId: finCardId,
      kind: 'decision_choice',
      targetOpenId: financeOpenId,
      domain: approval.domain,
      issueType: '资金审批',
      title: `💳 老板已批 · 待财务执行 · ${approval.approvalId}`,
      body: [
        `**审批单号：** \`${approval.approvalId}\`（由老板 Kairo 签发，防伪留痕）`,
        `**批准金额：** ${amountText}`,
        `**业务线 / 事项：** ${approval.domain} · ${approval.scenario}`,
        `**申请人：** ${approval.applicantName}`,
        `**老板批示：** ${approval.bossDecision}（${approvedLocal}）`,
        `**原始请示：** ${approval.originalText.slice(0, 400)}`,
        `**原始凭证：** ${evidenceText}`,
        '请复核凭证与收款信息后执行；点击下方按钮完成归档，输入框仅记录水单号/核销备注（不自动结单）。',
      ].join('\n\n'),
      options: ['已打款 / 已核销', '凭证不全，退回补材料'],
      recommendIndex: -1,
      payload: {
        title: `财务执行 · ${approval.approvalId}`,
        summary: approval.summary,
        keyPoints: approval.evidenceLinks,
        financeApproval: {
          approvalId: approval.approvalId,
          applicantOpenId: approval.applicantOpenId,
          applicantName: approval.applicantName,
          amountCny: approval.amountCny,
          scenario: approval.scenario,
          bossDecision: approval.bossDecision,
        },
      },
      state: 'open',
      hopCount: 0,
    }

    // 单事务原子：关旧财务卡 + 建新财务卡 + 取消旧待发队列 + 写入新 Outbox 任务
    const tx = runInTransaction(this.ctx.store.db, () => {
      const prepared = this.ctx.store.prepareFinanceDispatch({
        ownerOpenId: owner,
        approvalId,
        financeOpenId,
        financeName,
        financeCard: finCard,
      })
      if (!prepared.ok) return { prepared, queued: undefined as OutboxItem | undefined }
      this.ctx.outbox.cancelByAggregate(approvalId, ['finance_dispatch'], '已生成新一版财务执行卡，取消旧版补发')
      const { item } = this.ctx.outbox.enqueue({
        effectKey: `finance:${approvalId}:v${prepared.approval.dispatchVersion}:dispatch`,
        ownerId: owner,
        aggregateId: approvalId,
        aggregateVersion: prepared.approval.dispatchVersion,
        effectType: 'finance_dispatch',
        provider: 'feishu',
        accountId: this.ctx.accountId,
        recipientId: financeOpenId,
        payload: { approvalId, financeCardId: finCardId, financeName },
        expiresAt: this.ctx.clock() + 24 * 60 * 60_000,
      })
      return { prepared, queued: item }
    })

    if (!tx.prepared.ok || !tx.queued) {
      const reason = !tx.prepared.ok ? tx.prepared.reason : 'not_found'
      return {
        ok: false as const,
        pushed: false,
        approval: tx.prepared.approval,
        detail: reason === 'terminal' ? '已打款或已取消的单据不可重复推送给财务' : '审批单不存在',
      }
    }
    if (tx.prepared.closedPrevCard?.messageId) {
      await this.ctx.transport.patchCard(tx.prepared.closedPrevCard.messageId, tx.prepared.closedPrevCard).catch(() => {})
    }

    const delivery = await this.ctx.delivery.deliverOutboxItem(tx.queued, true)
    const pushed = delivery.status === 'accepted'
    const latest = this.ctx.store.getFinanceApproval(owner, approvalId) ?? tx.prepared.approval
    this.ctx.onStateChange?.('finance')
    return {
      ok: pushed,
      pushed,
      approval: latest,
      detail: pushed
        ? `已推送防伪审批卡给${financeName}`
        : '飞书当前未连接或发送失败，审批单已加入持久化补发队列，连上飞书后将自动补发（也可在「财务台账」手动补发）',
    }
  }

  async setFinanceApprovalStatus(
    approvalId: string,
    status: FinanceApprovalStatus,
    voucherNote = '',
    operator = this.ctx.config.bossOpenId,
    expectedVersion?: number,
  ) {
    if (!this.ctx.isActive) return { ok: false as const, reason: 'unauthorized' as const }
    const owner = this.ctx.config.bossOpenId
    const tx = runInTransaction(this.ctx.store.db, () => {
      if (!this.ctx.isActive) return { res: { ok: false as const, reason: 'unauthorized' as const }, note: '', noticeItems: [] as OutboxItem[], auditSyncItem: undefined as OutboxItem | undefined }
      const existing = this.ctx.store.getFinanceApproval(owner, approvalId)
      if (!existing) return { res: { ok: false as const, reason: 'not_found' as const }, note: '', noticeItems: [] as OutboxItem[] }
      const note = voucherNote.trim() || existing.voucherNote.trim() || (status === 'paid' ? '老板端已标记已打款' : status === 'returned' ? '凭证不全，退回补材料' : status === 'cancelled' ? '已作废取消' : '')
      const res = this.ctx.store.updateFinanceApprovalStatus(approvalId, status, note, operator, {
        ownerOpenId: owner,
        expectedVersion,
      })
      if (!res.ok) return { res, note, noticeItems: [] as OutboxItem[], auditSyncItem: undefined as OutboxItem | undefined }
      if (status === 'paid' || status === 'cancelled' || status === 'returned') {
        this.ctx.outbox.cancelByAggregate(approvalId, ['finance_dispatch'], `审批单已变为 ${status}，自动取消待补发财务卡`)
      }
      const updated = res.approval
      const amountLabel = updated.amountCny !== null ? `（¥${updated.amountCny}）` : ''
      let noticeItems: OutboxItem[] = []
      if (status === 'paid' || status === 'returned') {
        const text = status === 'paid'
          ? `✅ 财务已打款/核销（审批单号：${approvalId}${amountLabel}）\n备注：${note}`
          : `⚠️ 你的资金申请被退回补材料（审批单号：${approvalId}${amountLabel}）\n原因：${note}`
        noticeItems = this.ctx.outbox.enqueueTextSegments({
          baseEffectKey: `finance:${approvalId}:v${updated.version}:${status}-notice`,
          ownerId: owner,
          aggregateId: approvalId,
          aggregateVersion: updated.version,
          effectType: 'finance_notice',
          provider: 'feishu',
          accountId: this.ctx.accountId,
          recipientId: updated.applicantOpenId,
          text,
          expiresAt: this.ctx.clock() + 24 * 60 * 60_000,
        })
      }
      // 同一事务内原子推进审批留痕版本并入队，杜绝通知阻塞导致旧状态反超作废状态
      let auditSyncItem: OutboxItem | undefined
      const linkedAudit = this.ctx.store.getApprovalAuditByFinanceId(owner, approvalId)
      if (linkedAudit && this.canSyncFeishuApproval()) {
        const bumped = this.ctx.store.bumpApprovalAuditVersion(linkedAudit.recordId) ?? linkedAudit
        const finLabel = status === 'paid' ? `✅ 已打款（${note}）`
          : status === 'returned' ? `⚠️ 退回补材料（${note}）`
          : `⛔ 已作废（${note}）`
        auditSyncItem = this.enqueueFeishuApprovalSyncInTx(bumped, {
          status: status === 'cancelled' ? 'CANCELED' : 'APPROVED',
          financeStatusText: finLabel,
          financeApprovalVersion: updated.version,
        })
      }
      return { res, note, noticeItems, auditSyncItem }
    })

    if (!tx.res.ok) return tx.res
    const updated = tx.res.approval
    const amountLabel = updated.amountCny !== null ? `（¥${updated.amountCny}）` : ''
    if (updated.financeCardId) {
      const finCard = this.ctx.store.getCard(updated.financeCardId)
      if (finCard && finCard.state === 'open') {
        const cardState = status === 'cancelled' ? 'closed' : 'done'
        const statusLabel = status === 'paid' ? '✅ 已打款归档' : status === 'returned' ? '⚠️ 已退回补材料' : '⛔ 已作废取消'
        this.ctx.store.finishCard(finCard.cardId, `${statusLabel} · 单号 ${approvalId}${amountLabel}\n备注：${tx.note}`, cardState)
        const latest = this.ctx.store.getCard(finCard.cardId)!
        if (latest.messageId) await this.ctx.transport.patchCard(latest.messageId, latest).catch(() => {})
      }
    }
    let notified = true
    let notifyDetail = ''
    for (const item of tx.noticeItems) {
      const delivery = await this.ctx.delivery.deliverOutboxItem(item, true)
      if (delivery.status !== 'accepted') {
        notified = false
        notifyDetail = delivery.reason || '飞书未连接'
      }
    }
    if (tx.auditSyncItem) {
      await this.ctx.delivery.deliverOutboxItem(tx.auditSyncItem, true)
    }
    this.ctx.onStateChange?.('finance')
    return { ok: true as const, approval: updated, notified, notifyDetail }
  }

  hasExternalApprovalTransport(): boolean {
    if (!this.ctx.transport.syncExternalApproval) return false
    if (this.ctx.transport.supportsExternalApproval && !this.ctx.transport.supportsExternalApproval()) return false
    return true
  }

  canSyncFeishuApproval(): boolean {
    if (!this.hasExternalApprovalTransport()) return false
    const cap = readFeishuApprovalCapability(k => this.ctx.store.getMeta(k), this.ctx.accountId)
    return cap.state !== 'permission_missing'
  }

  enqueueFeishuApprovalSyncInTx(
    record: ApprovalAuditRecord,
    opts: { financeStatusText?: string, status?: 'APPROVED' | 'REJECTED' | 'CANCELED', financeApprovalVersion?: number } = {},
  ): OutboxItem {
    const instanceId = record.feishuInstanceId || ('kairo_' + record.recordId)
    const linkUrl = this.ctx.config.approvalLinkBase || 'http://127.0.0.1:3188/#decisions'
    const approvedMs = Date.parse(record.approvedAt) || this.ctx.clock()
    const createdMs = Date.parse(record.createdAt) || approvedMs
    const nowMs = this.ctx.clock()
    const approvalInput: FeishuExternalApprovalInput = {
      instanceId,
      approvalNo: record.recordId,
      title: `${record.applicantName} · ${record.scenario}`,
      domain: record.domain,
      scenario: record.scenario,
      applicantOpenId: record.applicantOpenId,
      applicantName: record.applicantName,
      approverOpenId: record.ownerOpenId,
      ccOpenIds: this.ctx.config.financeOpenId ? [this.ctx.config.financeOpenId] : [],
      amountCny: record.amountCny,
      summary: record.summary,
      bossDecision: record.bossDecision,
      financeStatusText: opts.financeStatusText,
      status: opts.status ?? 'APPROVED',
      startTimeMs: Math.min(createdMs, approvedMs),
      approvedTimeMs: approvedMs,
      updateTimeMs: Math.max(nowMs, approvedMs),
      linkUrl,
    }
    this.ctx.outbox.cancelByAggregate(record.recordId, ['feishu_approval_sync'], '已有更新版本的飞书审批留痕同步任务', record.version)
    const { item } = this.ctx.outbox.enqueue({
      effectKey: `feishu-approval:${record.recordId}:v${record.version}`,
      ownerId: this.ctx.config.bossOpenId,
      aggregateId: record.recordId,
      aggregateVersion: record.version,
      effectType: 'feishu_approval_sync',
      provider: 'feishu',
      accountId: this.ctx.accountId,
      recipientId: record.applicantOpenId,
      payload: {
        recordId: record.recordId,
        ...(opts.financeApprovalVersion !== undefined ? { financeApprovalVersion: opts.financeApprovalVersion } : {}),
        approvalInput,
      },
      expiresAt: nowMs + 24 * 60 * 60_000,
    })
    return item
  }

  async syncFeishuApprovalRecord(
    record: ApprovalAuditRecord,
    opts: { financeStatusText?: string, status?: 'APPROVED' | 'REJECTED' | 'CANCELED', evidenceLinks?: string[], financeApprovalVersion?: number } = {},
  ): Promise<{ synced: boolean, skipped?: boolean, rejected?: boolean, reason?: string, instanceId: string }> {
    const instanceId = record.feishuInstanceId || ('kairo_' + record.recordId)
    if (!this.ctx.isActive || !this.canSyncFeishuApproval()) return { synced: false, skipped: true, instanceId }
    const item = runInTransaction(this.ctx.store.db, () => this.enqueueFeishuApprovalSyncInTx(record, opts))
    const delivery = await this.ctx.delivery.deliverOutboxItem(item, true)
    return {
      synced: delivery.status === 'accepted',
      rejected: delivery.status === 'rejected',
      reason: delivery.status === 'accepted' ? undefined : delivery.reason,
      instanceId,
    }
  }

  async retryFeishuApprovalSync(recordId: string): Promise<{ ok: boolean, detail: string, record?: ApprovalAuditRecord }> {
    if (!this.ctx.isActive) return { ok: false, detail: '账号身份已切换' }
    const owner = this.ctx.config.bossOpenId
    if (!this.hasExternalApprovalTransport()) {
      const existing = this.ctx.store.getApprovalAuditById(owner, recordId)
      if (!existing) return { ok: false, detail: '审批留痕记录不存在' }
      return { ok: false, detail: '当前通道不支持飞书三方审批同步' }
    }
    const tx = runInTransaction(this.ctx.store.db, () => {
      if (!this.ctx.isActive) return { ok: false as const, detail: '账号身份已切换' }
      const existing = this.ctx.store.getApprovalAuditById(owner, recordId)
      if (!existing) return { ok: false as const, detail: '审批留痕记录不存在' }
      const bumped = this.ctx.store.bumpApprovalAuditVersion(existing.recordId) ?? existing
      const fin = bumped.financeApprovalId ? this.ctx.store.getFinanceApproval(owner, bumped.financeApprovalId) : undefined
      const finStatusText = fin
        ? (fin.status === 'paid' ? `✅ 已打款（${fin.voucherNote || '已核销'}）`
          : fin.status === 'returned' ? `⚠️ 退回补材料（${fin.voucherNote || '待补充'}）`
          : fin.status === 'cancelled' ? `⛔ 已作废（${fin.voucherNote || '已取消'}）`
          : '待财务打款')
        : undefined
      const item = this.enqueueFeishuApprovalSyncInTx(bumped, {
        status: fin?.status === 'cancelled' ? 'CANCELED' : 'APPROVED',
        financeStatusText: finStatusText,
        financeApprovalVersion: fin?.version,
      })
      return { ok: true as const, item, instanceId: bumped.feishuInstanceId || ('kairo_' + bumped.recordId) }
    })
    if (!tx.ok) return { ok: false, detail: tx.detail }
    const delivery = await this.ctx.delivery.deliverOutboxItem(tx.item, true)
    const latest = this.ctx.store.getApprovalAuditById(owner, recordId)
    return {
      ok: delivery.status === 'accepted',
      detail: delivery.status === 'accepted'
        ? `已同步飞书审批留痕（${tx.instanceId}）`
        : (delivery.reason || '同步暂未成功，已进入补发队列'),
      record: latest,
    }
  }
}
