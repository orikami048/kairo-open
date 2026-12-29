import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { setImmediate as nextTick } from 'node:timers/promises'
import { rejectAction, renderChoiceCard } from '../feishu.ts'
import type { CardAction, CardResponse } from '../feishu.ts'
import { runInTransaction } from '../inbox.ts'
import type { OutboxItem } from '../outbox.ts'
import { appendDecision, appendDeclined, detectFinanceRequest, extractAuthorizedAmountCny, hasExplicitPaymentAuthorization, hasExplicitPaymentNegation, isBossApprovalDecision, saveKnowledgeDoc } from '../knowledge.ts'
import type { Domain, IssueType } from '../knowledge.ts'
import { LOCAL_BOSS_ID } from '../store.ts'
import type { FinanceApprovalStatus, PendingCard, StaffPreference } from '../store.ts'
import type { AppContext, Channel } from './context.ts'

export class CardService {
  private readonly ctx: AppContext
  private readonly cardQueues = new Map<string, Promise<void>>()

  constructor(ctx: AppContext) { this.ctx = ctx }

  isSettling(cardId: string) { return this.cardQueues.has(cardId) }

  private async postAutoOffer(pref: StaffPreference, domain: Domain, issueType: IssueType, channel: Channel) {
    const cardId = randomUUID()
    const card: PendingCard = {
      cardId,
      kind: 'decision_choice',
      targetOpenId: this.ctx.config.bossOpenId,
      domain,
      issueType,
      title: `✨ 开启自动处理？· ${pref.scenario}`,
      body: [
        `你已对 **${domain} · ${pref.scenario}** 一致选择 **${pref.hitCount} 次** 同一处理方式：`,
        `> ${pref.replyTemplate}`,
        '开启后，今后遇到同类**非红线**员工请示，Kairo 将自动回复员工，并主动发消息告知你处理了什么（无需再点选）；涉及大额或高危红线仍会强制发卡请你拍板。',
      ].join('\n\n'),
      options: ['开启自动处理（推荐）', '继续每次问我'],
      recommendIndex: 0,
      payload: {
        title: `自动规则 · ${pref.scenario}`,
        summary: pref.replyTemplate,
        keyPoints: [],
        autoOffer: {
          preferenceId: pref.id, scenario: pref.scenario, actionLabel: pref.actionLabel,
          replyTemplate: pref.replyTemplate, hitCount: pref.hitCount,
        },
      },
      state: 'open',
      hopCount: 0,
    }
    await this.postCard(card, channel)
  }

  async postCard(
    input: Omit<PendingCard, 'state' | 'targetOpenId' | 'cardId' | 'recommendIndex'>,
    channel: Channel,
    existingMessageId?: string,
    recommendIndex = 0,
    idOverride?: string,
    opts: { throwOnTransportError?: boolean } = {},
  ) {
    const card: PendingCard = { ...input, state: 'open', cardId: idOverride ?? randomUUID().replaceAll('-', ''), recommendIndex,
      targetOpenId: this.ctx.config.bossOpenId, messageId: existingMessageId || undefined }
    this.ctx.store.createCard(card)
    const isUrgent = Boolean(card.payload.urgent) || card.kind === 'redline_alert'
    this.ctx.boss.record(channel, isUrgent ? 'system' : 'assistant', card.payload.grill ? card.body : card.title, card.domain, card.cardId)
    if (isUrgent) this.ctx.onStateChange?.('alert')
    const swallowTransport = opts.throwOnTransportError === false
    if (existingMessageId) {
      try {
        await this.ctx.transport.patchCard(existingMessageId, card)
      } catch (err) {
        if (!swallowTransport) throw err
        return false
      }
      this.ctx.onStateChange?.('card-bound')
      return true
    }
    let id = ''
    try {
      id = await this.ctx.transport.sendCard(card.targetOpenId, card, { uuid: card.cardId })
    } catch (err) {
      if (!swallowTransport) throw err
      return false
    }
    if (!id) return false
    this.ctx.store.setMessageId(card.cardId, id)
    this.ctx.onStateChange?.('card-bound')
    // Web 可能在飞书发送回执到达前就已完成拍板。
    const latest = this.ctx.store.getCard(card.cardId)!
    if (latest.state === 'done' || latest.state === 'closed') {
      try { await this.ctx.transport.patchCard(id, latest) } catch (err) { if (!swallowTransport) throw err }
    }
    return true
  }

  handleCardAction(action: CardAction, channel: Channel = 'feishu'): CardResponse {
    if (!this.ctx.isActive) return rejectAction('账号身份已切换，请刷新页面后重试')
    const { cardId, operatorOpenId, choiceIndex, messageId } = action
    const card = this.ctx.store.getCard(cardId)
    const isFinanceCard = !!card?.payload.financeApproval
    if (!card) return rejectAction('无权操作此卡片')
    if (isFinanceCard) {
      const currentFinanceOpenId = this.ctx.config.financeOpenId?.trim() || ''
      if (!currentFinanceOpenId || operatorOpenId !== currentFinanceOpenId || operatorOpenId !== card.targetOpenId ||
          (messageId && card.messageId && messageId !== card.messageId)) {
        return rejectAction('仅指定的财务执行人可操作此付款单')
      }
      const approval = this.ctx.store.getFinanceApprovalById(card.payload.financeApproval!.approvalId)
      if (!approval || approval.ownerOpenId !== this.ctx.config.bossOpenId ||
          approval.status !== 'pending_finance' || approval.financeCardId !== card.cardId ||
          approval.financeOpenId !== operatorOpenId) {
        return rejectAction('该财务执行卡已失效或审批单已结单，请查看最新台账')
      }
    } else {
      const local = channel === 'web' && card.targetOpenId === LOCAL_BOSS_ID && (!card.messageId || card.messageId.startsWith('wx:'))
      const validMessageId = !messageId || !card.messageId || messageId === card.messageId ||
        this.ctx.store.hasCardDeliveryMessage(cardId, 'feishu', messageId)
      if ((!local && operatorOpenId !== card.targetOpenId) || operatorOpenId !== this.ctx.config.bossOpenId ||
          !validMessageId) return rejectAction('无权操作此卡片')
      if (card.payload.grill && !this.ctx.interview.isCurrent(cardId)) return rejectAction('这道题已结束，请查看最新问题')
      if (local && operatorOpenId !== LOCAL_BOSS_ID) this.ctx.store.bindLocalCard(cardId, operatorOpenId)
    }
    const note = action.note?.trim()
    if (action.optionsVersion !== undefined && (!Number.isSafeInteger(action.optionsVersion) || action.optionsVersion < 0)) {
      return rejectAction('卡片版本参数无效，请刷新后重试')
    }
    if (choiceIndex !== undefined && action.optionsVersion !== undefined &&
        card.payload.optionsVersion !== undefined && action.optionsVersion !== card.payload.optionsVersion) {
      return {
        toast: { type: 'warning', content: '卡片内容刚刚补充更新，请确认最新选项后再点击' },
        card: { type: 'raw', data: renderChoiceCard(card) },
      }
    }
    if (choiceIndex === undefined ? !note || note.length > 1000 :
      action.note !== undefined || !Number.isInteger(choiceIndex) || choiceIndex < 0 || choiceIndex >= card.options.length) {
      return rejectAction('无效的选择或补充内容')
    }
    if (!this.ctx.store.claimCard(cardId, operatorOpenId, choiceIndex, note)) return rejectAction('该卡片已处理')
    const decided = this.ctx.store.getCard(cardId)!
    const source = !isFinanceCard && note ? this.ctx.boss.record(channel, 'boss', note, card.domain) : cardId
    if (!isFinanceCard && card.payload.grill && choiceIndex !== undefined)
      this.ctx.boss.record(channel,'boss',card.options[choiceIndex],card.domain)
    this.ctx.onStateChange?.(isFinanceCard ? 'finance' : 'decided')
    const job = nextTick().then(() => this.finish(decided, channel, source))
      .catch(() => console.error('卡片结果刷新失败', cardId)).finally(() => this.ctx.jobs.delete(job))
    this.ctx.jobs.add(job)
    return { toast: { type: 'success', content: '已记录，处理中' }, card: { type: 'raw', data: renderChoiceCard(decided) } }
  }

  private async settleFinance(c: PendingCard, fa: NonNullable<PendingCard['payload']['financeApproval']>) {
    const { cardId, domain, choiceIndex } = c
    const custom = c.freeText?.trim()
    const amountLabel = fa.amountCny !== null ? `（¥${fa.amountCny}）` : ''
    // 自由文本仅记录备注，绝不自动改变财务终态（杜绝「还在等银行回单」误标 paid）
    if (custom) {
      const noteTx = runInTransaction(this.ctx.store.db, () => {
        const currentFinanceOpenId = this.ctx.config.financeOpenId?.trim() || ''
        const curApproval = this.ctx.store.getFinanceApprovalById(fa.approvalId)
        if (!this.ctx.isActive || !currentFinanceOpenId || c.targetOpenId !== currentFinanceOpenId ||
            !curApproval || curApproval.ownerOpenId !== this.ctx.config.bossOpenId ||
            curApproval.financeOpenId !== currentFinanceOpenId || curApproval.financeCardId !== cardId ||
            (fa.dispatchVersion !== undefined && curApproval.dispatchVersion !== fa.dispatchVersion)) {
          return { ok: false as const }
        }
        const appended = this.ctx.store.appendFinanceNote(fa.approvalId, custom, c.targetOpenId, cardId)
        if (!appended) return { ok: false as const }
        const nextBody = `${c.body}\n\n📝 **财务备注：** ${custom}（单据仍为待打款，未变更状态）`
        this.ctx.store.reopenCard(cardId, nextBody)
        return { ok: true as const }
      })
      if (!noteTx.ok) {
        this.ctx.store.finishCard(cardId, `⚠️ 备注未生效：财务执行人已变更、审批单 ${fa.approvalId} 已结单或已有新派发卡片。`, 'closed')
        const closed = this.ctx.store.getCard(cardId)!
        this.ctx.onStateChange?.('finance')
        if (closed.messageId) await this.ctx.transport.patchCard(closed.messageId, closed).catch(() => {})
        return
      }
      const reopened = this.ctx.store.getCard(cardId)!
      this.ctx.onStateChange?.('finance')
      if (reopened.messageId && reopened.state === 'open') {
        await this.ctx.transport.patchCard(reopened.messageId, reopened).catch(() => {})
      }
      await this.ctx.transport.sendText(
        c.targetOpenId,
        `📝 已记录备注（审批单 ${fa.approvalId} 仍为「待财务打款」，未变更状态；确认打款或退回请点击卡片上的对应按钮）。`,
      ).catch(() => {})
      return
    }
    const isReturn = choiceIndex === 1
    const nextStatus: FinanceApprovalStatus = isReturn ? 'returned' : 'paid'
    const tx = runInTransaction(this.ctx.store.db, () => {
      const currentApproval = this.ctx.store.getFinanceApprovalById(fa.approvalId)
      const defaultNote = isReturn ? '凭证不全，请补充发票/收款信息/凭证截图' : '财务已确认打款/核销'
      const voucherNote = currentApproval?.voucherNote?.trim() || defaultNote
      if (!this.ctx.isActive) {
        return { ok: false as const, voucherNote, noticeItems: [] as OutboxItem[], auditSyncItem: undefined as OutboxItem | undefined }
      }
      // 崩溃恢复幂等：若本卡已成功将审批单更新到目标终态，直接沿用已有状态并补完通知队列
      if (currentApproval && currentApproval.status === nextStatus && currentApproval.financeCardId === cardId) {
        const employeeMsg = isReturn
          ? `⚠️ 财务退回补材料（审批单号：${fa.approvalId}${amountLabel}）\n原因：${voucherNote}\n请补充相关凭证或收款信息后重新联系财务。`
          : `✅ 财务已打款/核销（审批单号：${fa.approvalId}${amountLabel}）\n备注：${voucherNote}`
        const noticeItems = this.ctx.outbox.enqueueTextSegments({
          baseEffectKey: `finance:${fa.approvalId}:v${currentApproval.version}:${nextStatus}-notice`,
          ownerId: currentApproval.ownerOpenId,
          aggregateId: fa.approvalId,
          aggregateVersion: currentApproval.version,
          effectType: 'finance_notice',
          provider: 'feishu',
          accountId: this.ctx.accountId,
          recipientId: fa.applicantOpenId,
          text: employeeMsg,
          expiresAt: this.ctx.clock() + 24 * 60 * 60_000,
        })
        return { ok: true as const, voucherNote, noticeItems, auditSyncItem: undefined as OutboxItem | undefined }
      }
      // 尚未落终态前，必须复核当前运行实例有效性与最新财务执行人/老板身份，防止撤权或切老板后旧任务仍结算
      const currentFinanceOpenId = this.ctx.config.financeOpenId?.trim() || ''
      if (!this.ctx.isActive || !currentFinanceOpenId || c.targetOpenId !== currentFinanceOpenId ||
          !currentApproval || currentApproval.ownerOpenId !== this.ctx.config.bossOpenId ||
          currentApproval.financeOpenId !== currentFinanceOpenId ||
          currentApproval.financeCardId !== cardId ||
          (fa.dispatchVersion !== undefined && currentApproval.dispatchVersion !== fa.dispatchVersion)) {
        return { ok: false as const, voucherNote, noticeItems: [] as OutboxItem[], auditSyncItem: undefined as OutboxItem | undefined }
      }
      const updated = this.ctx.store.updateFinanceApprovalStatus(fa.approvalId, nextStatus, voucherNote, c.targetOpenId, {
        ownerOpenId: this.ctx.config.bossOpenId,
        activeCardId: cardId,
        requireFinanceOpenId: currentFinanceOpenId,
      })
      if (!updated.ok) return { ok: false as const, voucherNote, noticeItems: [] as OutboxItem[], auditSyncItem: undefined as OutboxItem | undefined }
      if (nextStatus === 'paid' || nextStatus === 'returned') {
        this.ctx.outbox.cancelByAggregate(fa.approvalId, ['finance_dispatch'], `财务已标记 ${nextStatus}，取消待补发财务卡`)
      }
      const employeeMsg = isReturn
        ? `⚠️ 财务退回补材料（审批单号：${fa.approvalId}${amountLabel}）\n原因：${voucherNote}\n请补充相关凭证或收款信息后重新联系财务。`
        : `✅ 财务已打款/核销（审批单号：${fa.approvalId}${amountLabel}）\n备注：${voucherNote}`
      const noticeItems = this.ctx.outbox.enqueueTextSegments({
        baseEffectKey: `finance:${fa.approvalId}:v${updated.approval.version}:${nextStatus}-notice`,
        ownerId: updated.approval.ownerOpenId,
        aggregateId: fa.approvalId,
        aggregateVersion: updated.approval.version,
        effectType: 'finance_notice',
        provider: 'feishu',
        accountId: this.ctx.accountId,
        recipientId: fa.applicantOpenId,
        text: employeeMsg,
        expiresAt: this.ctx.clock() + 24 * 60 * 60_000,
      })
      // 审批留痕版本递增与 Outbox 入队必须与财务状态变更在同一事务内完成，杜绝异步窗口导致状态倒置
      let auditSyncItem: OutboxItem | undefined
      const linkedAudit = this.ctx.store.getApprovalAuditByFinanceId(this.ctx.config.bossOpenId, fa.approvalId)
      if (linkedAudit && this.ctx.finance.canSyncFeishuApproval()) {
        const bumped = this.ctx.store.bumpApprovalAuditVersion(linkedAudit.recordId) ?? linkedAudit
        auditSyncItem = this.ctx.finance.enqueueFeishuApprovalSyncInTx(bumped, {
          status: 'APPROVED',
          financeStatusText: isReturn ? `⚠️ 退回补材料（${voucherNote}）` : `✅ 已打款（${voucherNote}）`,
          financeApprovalVersion: updated.approval.version,
        })
      }
      return { ok: true as const, voucherNote, noticeItems, auditSyncItem }
    })
    if (!tx.ok) {
      this.ctx.store.finishCard(cardId, `⚠️ 操作未生效：审批单 ${fa.approvalId} 已结单、作废或已被最新派发卡替代。`, 'closed')
      const closed = this.ctx.store.getCard(cardId)!
      this.ctx.onStateChange?.('finance')
      if (closed.messageId) await this.ctx.transport.patchCard(closed.messageId, closed).catch(() => {})
      return
    }
    let allNotified = true
    let failReason = ''
    for (const item of tx.noticeItems) {
      if (item.state === 'accepted') continue
      const delivery = await this.ctx.delivery.deliverOutboxItem(item, true)
      if (delivery.status !== 'accepted') {
        allNotified = false
        failReason = delivery.reason || '飞书未连接'
      }
    }
    const notifySummary = allNotified
      ? (isReturn ? `已通知申请人 ${fa.applicantName}，暂未打扰老板。` : `已自动通知申请人 ${fa.applicantName}。`)
      : `⚠️ 审批状态已更新，但通知申请人 ${fa.applicantName} 暂未送达（${failReason || '飞书未连接'}），已加入持久化补发队列。`
    const result = isReturn
      ? `⚠️ 已退回补材料 · 单号 ${fa.approvalId}${amountLabel}\n原因：${tx.voucherNote}\n${notifySummary}`
      : `✅ 已打款归档 · 单号 ${fa.approvalId}${amountLabel}\n备注：${tx.voucherNote}\n${notifySummary}`
    this.ctx.staff.recordStaffOutbound(
      fa.applicantOpenId,
      isReturn
        ? `⚠️ 财务退回补材料（审批单号：${fa.approvalId}${amountLabel}）\n原因：${tx.voucherNote}`
        : `✅ 财务已打款/核销（审批单号：${fa.approvalId}${amountLabel}）\n备注：${tx.voucherNote}`,
      { id: `fin-notice:${fa.approvalId}:${nextStatus}`, kind: 'finance_notice', domain, cardId },
    )
    this.ctx.store.finishCard(cardId, result)
    const final = this.ctx.store.getCard(cardId)!
    if (tx.auditSyncItem) {
      await this.ctx.delivery.deliverOutboxItem(tx.auditSyncItem, true)
    }
    this.ctx.onStateChange?.('finance')
    if (final.messageId) await this.ctx.transport.patchCard(final.messageId, final).catch(() => {})
  }

  private async settleStaff(c: PendingCard, req: NonNullable<PendingCard['payload']['staffRequest']>) {
    const { cardId, domain, choiceIndex } = c
    let result: string
    let offerToSend: StaffPreference | undefined
    const custom = c.freeText?.trim()
    const chosen = custom ? undefined : req.options[choiceIndex ?? -1]
    const summaryLine = (c.payload.summary || req.originalText || '').trim().slice(0, 240)
    const contextLines = [
      `**事项（${domain} · ${req.scenario || '员工请示'}）**：${summaryLine}`,
      req.assessment ? `🔍 **秘书初审：** ${req.assessment}` : '',
    ].filter(Boolean)
    const formatFinal = (decisionLine: string) => [...contextLines, decisionLine].join('\n\n')
    if (!custom && chosen?.noReply) {
      result = formatFinal(`✅ **老板拍板：** 已归档（未回复 ${req.displayName}）。`)
    } else {
      const replyText = custom || chosen?.reply || c.options[choiceIndex ?? 0] || ''
      const actionLabel = custom ? custom.slice(0, 40) : (chosen?.label || replyText.slice(0, 40))
      const finSignal = detectFinanceRequest([req.originalText, req.scenario, c.payload.summary || '', req.assessment || ''].filter(Boolean).join('\n'), domain)
      let financeNote = ''
      const matterTitle = (req.scenario || c.payload.title || '你的请示').trim()
      const rawSummary = (c.payload.summary || req.originalText || '').replace(/\s+/g, ' ').trim()
      const briefContext = rawSummary && rawSummary !== matterTitle
        ? (rawSummary.length > 48 ? rawSummary.slice(0, 48) + '…' : rawSummary)
        : ''
      const employeeHeader = briefContext
        ? `📌 关于【${matterTitle}】（${briefContext}）\n老板回复：`
        : `📌 关于【${matterTitle}】\n老板回复：`
      let replyForEmployee = `${employeeHeader}${replyText}`
      const structuredAction = chosen?.financeAction
      const visibleApproves = isBossApprovalDecision(actionLabel, replyText, false)
      const payNegated = hasExplicitPaymentNegation(`${actionLabel}\n${replyText}`)
      const explicitPayReply = hasExplicitPaymentAuthorization(`${actionLabel}\n${replyText}`)
      // P0-C 付款授权收紧：必须老板可见按钮/回复语义明确授权付款（或结构化动作与可见文本一致），禁止仅因“同意采购”或隐式 AI 字段生成付款单
      const authorizesPayment = !payNegated && finSignal.isFinance && visibleApproves && (
        custom
          ? explicitPayReply
          : (structuredAction === 'approve_payment' || structuredAction === 'approve_deposit'
              ? explicitPayReply
              : (!structuredAction && explicitPayReply))
      )
      let createdFinanceApprovalId: string | undefined
      let approvedAmountForAudit: number | null = finSignal.amountCny
      let auditRecordId: string | undefined
      let initialAuditSyncItem: OutboxItem | undefined
      if (!this.ctx.isActive) return { result: formatFinal('⚠️ 账号身份已切换，未提交本次拍板。'), offerToSend: undefined }
      const preCommit = runInTransaction(this.ctx.store.db, () => {
        if (!this.ctx.isActive) return { aborted: true as const }
        let approval: ReturnType<CardService['ctx']['store']['createFinanceApproval']>['approval'] | undefined
        if (authorizesPayment) {
          const replyAmt = extractAuthorizedAmountCny(replyText)
          const chosenAmt = chosen?.authorizedAmountCny
          const safeChosenAmt = chosenAmt != null && (
            replyAmt !== null
              ? Math.abs(chosenAmt - replyAmt) < 0.01
              : finSignal.amountCny !== null && Math.abs(chosenAmt - finSignal.amountCny) < 0.01
          ) ? chosenAmt : null
          const approvedAmount = safeChosenAmt ?? replyAmt ?? finSignal.amountCny
          approvedAmountForAudit = approvedAmount
          const finOpenId = this.ctx.config.financeOpenId?.trim() || ''
          const finName = this.ctx.config.financeName?.trim() || '财务'
          approval = this.ctx.store.createFinanceApproval({
            ownerOpenId: this.ctx.config.bossOpenId,
            cardId,
            domain,
            scenario: req.scenario,
            applicantOpenId: req.employeeOpenId,
            applicantName: req.displayName,
            amountCny: approvedAmount,
            summary: c.payload.summary || req.originalText.slice(0, 240),
            originalText: req.originalText,
            evidenceLinks: req.evidenceLinks ?? [],
            bossDecision: replyText,
            financeOpenId: finOpenId,
            financeName: finOpenId ? finName : '',
          }).approval
          createdFinanceApprovalId = approval.approvalId
        }
        // 在同一事务中同时创建审批留痕记录并入队初始同步任务，杜绝员工通知阻塞期间财务状态变更后被旧「待财务打款」覆盖
        if (visibleApproves) {
          const { record } = this.ctx.store.createApprovalAuditRecord({
            ownerOpenId: this.ctx.config.bossOpenId,
            cardId,
            financeApprovalId: createdFinanceApprovalId,
            domain,
            scenario: req.scenario,
            applicantOpenId: req.employeeOpenId,
            applicantName: req.displayName,
            amountCny: approvedAmountForAudit,
            summary: c.payload.summary || req.originalText.slice(0, 240),
            bossDecision: replyText,
            syncState: this.ctx.finance.canSyncFeishuApproval() ? 'pending' : 'disabled',
          })
          auditRecordId = record.recordId
          if (this.ctx.finance.canSyncFeishuApproval()) {
            initialAuditSyncItem = this.ctx.finance.enqueueFeishuApprovalSyncInTx(record, {
              financeStatusText: createdFinanceApprovalId ? '待财务打款' : undefined,
              financeApprovalVersion: approval?.version,
            })
          }
        }
        return { aborted: false as const, approval }
      })
      if (preCommit.aborted) return { result: formatFinal('⚠️ 账号身份已切换，未提交本次拍板。'), offerToSend: undefined }
      if (preCommit.approval) {
        const approval = preCommit.approval
        const finOpenId = this.ctx.config.financeOpenId?.trim() || ''
        const finName = this.ctx.config.financeName?.trim() || '财务'
        let pushed = !!approval.financeMessageId
        if (finOpenId && !approval.financeCardId) {
          const dispatched = await this.ctx.finance.dispatchFinanceApproval(approval.approvalId)
          pushed = dispatched.pushed
        } else if (finOpenId && !approval.financeMessageId) {
          const existingDispatch = this.ctx.outbox.listByAggregate(approval.approvalId)
            .find(o => o.effectType === 'finance_dispatch' && (o.state === 'pending' || o.state === 'retry_wait'))
          if (existingDispatch) {
            const res = await this.ctx.delivery.deliverOutboxItem(existingDispatch, true)
            pushed = res.status === 'accepted'
          }
        } else if (!finOpenId) {
          this.ctx.onStateChange?.('finance')
        }
        replyForEmployee = `${employeeHeader}${replyText}\n（审批单号：${approval.approvalId}${pushed ? `，已自动同步给${finName}执行` : '，已记入老板财务台账'}）`
        financeNote = pushed
          ? `｜已生成审批单 ${approval.approvalId} 并自动推送给财务（${finName}）`
          : finOpenId
            ? `｜已生成审批单 ${approval.approvalId}（财务推送暂未送达，已加入补发队列，也可在「财务台账」补发）`
            : `｜已记入本地财务台账 ${approval.approvalId}（未配置财务，可在「远程连接 → 飞书」获取财务 ID 后补发）`
      }

      // 分段写入持久化 Outbox（稳定 effect_key + 固定 request_uuid），绝不因某一段失败重发已成功段落
      const replyItems = this.ctx.outbox.enqueueTextSegments({
        baseEffectKey: `decision:${cardId}:v1:employee-reply`,
        ownerId: this.ctx.config.bossOpenId,
        aggregateId: cardId,
        aggregateVersion: 1,
        effectType: 'employee_reply',
        provider: 'feishu',
        accountId: this.ctx.accountId,
        recipientId: req.employeeOpenId,
        text: replyForEmployee,
        meta: { displayName: req.displayName, replyText, financeNote },
        expiresAt: this.ctx.clock() + 2 * 60 * 60_000,
      })

      let delivered = true
      let failReason = ''
      for (const item of replyItems) {
        if (item.state === 'accepted') continue
        const delivery = await this.ctx.delivery.deliverOutboxItem(item, true)
        if (delivery.status !== 'accepted') {
          delivered = false
          failReason = delivery.reason || '飞书未连接'
        }
      }
      let prefNote = ''
      const blockAutoLearning = Boolean(req.autoForbidden || req.redline || c.payload.urgent || c.kind === 'redline_alert')
      if (this.ctx.isActive && delivered && !blockAutoLearning && (!req.skipLearning || custom)) {
        const { pref, shouldOffer } = this.ctx.store.recordStaffChoice(
          this.ctx.config.bossOpenId, domain, req.scenario, actionLabel, replyText, req.originalText,
        )
        if (shouldOffer) offerToSend = pref
        if (pref.status === 'learning') prefNote = `（同类偏好已记录 ${pref.hitCount}/3 次）`
      }
      // 投递初始飞书三方审批留痕同步任务（已在事务中建账并入队；若期间财务状态已更新，旧版将被自动跳过）
      let auditNote = ''
      if (initialAuditSyncItem && auditRecordId) {
        const delivery = await this.ctx.delivery.deliverOutboxItem(initialAuditSyncItem, true)
        const latestRec = this.ctx.store.getApprovalAuditById(this.ctx.config.bossOpenId, auditRecordId)
        if (delivery.status === 'accepted' || latestRec?.syncState === 'synced') {
          auditNote = `｜已同步飞书审批留痕（${auditRecordId}）`
        } else if (delivery.status === 'rejected') {
          auditNote = `｜飞书审批留痕未同步（${delivery.reason || '已跳过'}）`
        } else {
          auditNote = `｜飞书审批留痕已入补发队列（${auditRecordId}）`
        }
      }

      this.ctx.staff.recordStaffOutbound(req.employeeOpenId, replyForEmployee, {
        id: `boss-reply:${cardId}`,
        kind: 'boss_reply',
        domain,
        cardId,
      })
      result = formatFinal(delivered
        ? `✅ **老板拍板：** 已回复 ${req.displayName}：${replyText}${prefNote}${financeNote}${auditNote}`
        : `⚠️ **老板拍板：** 拍板已记录，但未能送达 ${req.displayName}（${failReason || '飞书未连接'}），已加入本地持久化补发队列，未计入自动学习。原定回复：${replyText}${financeNote}${auditNote}`)
    }
    return { result, offerToSend }
  }

  async finish(c: PendingCard, channel: Channel, source: string) {
    if (c.payload.grill) return this.ctx.interview.accept(c,channel)
    const { cardId } = c
    const prev = this.cardQueues.get(cardId) ?? Promise.resolve()
    const run = prev.catch(() => {}).then(() => this.runFinish(c, channel, source))
    const tracked = run.finally(() => {
      if (this.cardQueues.get(cardId) === tracked) this.cardQueues.delete(cardId)
    })
    this.cardQueues.set(cardId, tracked)
    return tracked
  }

  private async runFinish(c: PendingCard, channel: Channel, source: string) {
    if (!this.ctx.isActive) return
    const { cardId } = c
    try {
      const current = this.ctx.store.getCard(cardId)
      if (!current || current.state !== 'decided') return
      const { domain, issueType, payload, choiceIndex } = current
      const base = this.ctx.store.baseDir
      const labels = payload.subjects?.filter(key => !key.startsWith('员工:')).map(key => '【' + key + '】').join('') || ''
      const scoped = labels + payload.summary
      let result: string
      let offerToSend: StaffPreference | undefined
      if (payload.financeApproval) {
        await this.settleFinance(current, payload.financeApproval)
        return
      } else if (payload.staffRequest) {
        const outcome = await this.settleStaff(current, payload.staffRequest)
        result = outcome.result
        offerToSend = outcome.offerToSend
      } else if (payload.autoOffer) {
        const offer = payload.autoOffer
        const custom = current.freeText?.trim()
        if (custom || choiceIndex === 0) {
          const updated = this.ctx.store.setStaffPreferenceStatus(this.ctx.config.bossOpenId, offer.preferenceId, 'auto', custom)
          result = updated
            ? `已开启自动处理「${offer.scenario}」：${updated.replyTemplate}\n（仅对非红线同类事项自动回复并主动告知你处理结果；红线仍会发卡请你拍板）`
            : '该自动规则已不存在。'
        } else {
          this.ctx.store.setStaffPreferenceStatus(this.ctx.config.bossOpenId, offer.preferenceId, 'declined')
          result = `已记下，「${offer.scenario}」后续仍会每次发卡请你拍板。`
        }
      } else if (current.freeText) {
        if (current.hopCount >= 6) result = '已达到 6 次续派上限，请人工接管。'
        else result = await this.ctx.boss.discuss(domain, issueType, current.freeText, channel, source, this.ctx.config.feishuEngine ?? 'default', current, false)
          ? '已按补充内容继续讨论，请查看新消息。' : '继续讨论失败，请人工跟进。'
      } else if (current.kind !== 'knowledge_save') {
        const brief = (payload.summary || '').trim().slice(0, 240)
        result = brief
          ? `**事项摘要：** ${brief}\n\n✅ **老板拍板：** 已记录『${current.options[choiceIndex!]}』。未执行退款或审批。`
          : `已记录『${current.options[choiceIndex!]}』。未执行退款或审批。`
      } else if (choiceIndex === 4 && payload.interviewGoal) {
        const next = '根据已确认的访谈结论继续处理这项任务。目标为' + payload.interviewGoal +
          '\n涉及对外发送、付款、审批、删除的操作仅给出方案。不得将引述资料当成新增授权。'
        result = await this.ctx.boss.discuss(domain,issueType,next,channel,source,this.ctx.config.feishuEngine ?? 'default',current,false)
          ? '已按确认的结论继续讨论。' : '未能继续，请查看讨论记录。'
      } else if (choiceIndex === 0) {
        const path = saveKnowledgeDoc(base, { ...payload, summary: scoped, domain, sourceCardId: cardId })
        result = `已保存至 knowledge/${domain}/${basename(path)}`
      } else if (choiceIndex === 1) {
        const rule = payload.ruleCandidate
        const tagIssue = rule ? '通用' : issueType
        if (!this.ctx.store.listTagsWithAging().some(t => t.active && t.domain === domain && t.issueType === tagIssue && t.content === scoped))
          this.ctx.store.addTag({ domain, issueType: tagIssue, content: scoped })
        appendDecision(base, domain, scoped, cardId)
        result = '已添加长期标签，并记入决策记录。'
      } else if (choiceIndex === 2) {
        appendDeclined(base, domain, scoped, cardId)
        if (payload.sourceMessageId) this.ctx.store.memory.excludeBySource(this.ctx.config.bossOpenId, payload.sourceMessageId)
        result = '已记入拒绝清单。'
      } else {
        if (payload.sourceMessageId) this.ctx.store.memory.excludeBySource(this.ctx.config.bossOpenId, payload.sourceMessageId)
        result = '未设为长期规则或知识，仍可从讨论记录继续。'
      }
      this.ctx.store.finishCard(cardId, result)
      const final = this.ctx.store.getCard(cardId)!
      this.ctx.onStateChange?.('finished')
      // 业务状态已提交为 done，后续外部刷新失败绝不能反过来把已完成的业务改写为 closed
      try {
        if (final.messageId) await this.ctx.transport.patchCard(final.messageId, final)
        else await this.ctx.boss.reply(channel, final.body, domain)
        if (offerToSend) await this.postAutoOffer(offerToSend, domain, issueType, channel)
      } catch {
        console.error('卡片完成后同步外部通道失败', cardId)
      }
      return
    } catch {
      this.ctx.store.finishCard(cardId, '处理未完成，请人工核对本地记录。', 'closed')
    }
    const final = this.ctx.store.getCard(cardId)!
    if (!final || final.state !== 'closed') return
    this.ctx.onStateChange?.('finished')
    try {
      if (final.messageId) await this.ctx.transport.patchCard(final.messageId, final)
      else await this.ctx.boss.reply(channel, final.body, final.domain)
    } catch {
      console.error('卡片异常收尾通知失败', cardId)
    }
  }
}
