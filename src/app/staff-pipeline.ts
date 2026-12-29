import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { BOSS_BRIEF_LIMITS, clampBriefText, formatFinanceAuthTag } from '../brief-policy.ts'
import type { CodexEffort, Engine } from '../codex.ts'
import { normalizeDelivery } from '../feishu.ts'
import type { IncomingMessage } from '../feishu.ts'
import { startStaffProgress, type StaffTurn } from './staff-progress.ts'
import { checkAutoForbidden, classifyAndSplit, detectFinanceRequest, EXPLICIT_URGENT_COMMAND, isExplicitUrgentCommand, isStaffDirectToBoss, isUrgentIncident, verifyEmployeeReport } from '../knowledge.ts'
export { EXPLICIT_URGENT_COMMAND, isExplicitUrgentCommand }
import type { Domain, IssueType } from '../knowledge.ts'
import { restrictedStaffRequest } from '../policy/staff-guard.ts'
import { MAX_STAFF_IMAGES_PER_TURN, resolveStaffAttachments } from '../staff-media.ts'
import type { SavedRawFile } from '../staff-media.ts'
import { loadStaffSecretaryPrompt } from '../staff-secretary-prompt.ts'
import { getUserRole } from '../store.ts'
import type { PendingCard, StaffMessageKind, StaffRequestOption, StaffThreadTurn, Task } from '../store.ts'
import { renderEmployeeDisambiguationCard, renderEmployeeDispatchCard } from '../dispatch/cards.ts'
import type { AppContext } from './context.ts'
import { buildStaffSecretaryPrompt, fallbackStaffOptions, parseStaffDecision, sanitizeStaffOption, staffDisplayName } from './staff-decision.ts'
import type { ActiveDispatchBrief, OpenStaffCardBrief, StaffDispatchSemanticStatus } from './staff-decision.ts'

export const EXPLICIT_CANCEL_COMMAND = /^\/(?:cancel|reset|取消|重置)\s*$/i

interface StaffRequest {
  turn?: StaffTurn
  sourceMessageId: string
  replyTo?: string
  employeeOpenId: string
  employeeName: string
  domain: Domain
  issueType: IssueType
  text: string
  messages: string[]
  turns: StaffThreadTurn[]
  evidenceLinks: string[]
  binaryAttachments: string[]
  localImages: string[]
  localFiles: SavedRawFile[]
  extractedText: string
  extractedTextCount: number
  uninspectedCount: number
  clarifyRound: number
  allowedDomains?: readonly Domain[]
  forceSubmit?: boolean
  explicitUrgent?: boolean
  realEmergency?: boolean
  staleNotice?: string
  dispatchRef?: { dispatchId: string, targetId: string }
}

export class StaffPipeline {
  private readonly ctx: AppContext
  private readonly staffHits = new Map<string, number[]>()

  constructor(ctx: AppContext) { this.ctx = ctx }

  private async syncDispatchProgress(
    dispatchRef: { dispatchId: string, targetId: string } | undefined,
    input: {
      employeeOpenId: string
      sourceMessageId: string
      text: string
      summary?: string
      hasAttachments?: boolean
      hasEvidence?: boolean
      requiresApproval?: boolean
      semanticStatus?: StaffDispatchSemanticStatus
    },
  ) {
    if (!dispatchRef) return
    try {
      const snap = this.ctx.dispatch.getSnapshot(dispatchRef.dispatchId)
      let status: StaffDispatchSemanticStatus | undefined = input.semanticStatus
      // 反口头交差与审批硬底线：需要老板审批或 task 模式无证据声称完成时，绝不直接标为 completed
      if (status === 'completed' && (input.requiresApproval || (snap?.dispatch.mode === 'task' && !input.hasAttachments && !input.hasEvidence))) {
        status = 'replied'
      }
      await this.ctx.dispatch.recordSubstantialProgress({
        dispatchId: dispatchRef.dispatchId,
        targetId: dispatchRef.targetId,
        employeeOpenId: input.employeeOpenId,
        sourceMessageId: input.sourceMessageId,
        text: input.text,
        summary: input.summary,
        hasAttachments: input.hasAttachments,
        requiresApproval: input.requiresApproval,
        ...(status ? { status } : {}),
      })
    } catch {}
  }

  recordStaffOutbound(
    employeeOpenId: string,
    text: string,
    opts: { id?: string, kind?: StaffMessageKind, domain?: string, cardId?: string } = {},
  ) {
    if (!employeeOpenId || !text.trim()) return
    try {
      this.ctx.store.addStaffMessage({
        id: opts.id,
        employeeOpenId,
        direction: 'out',
        kind: opts.kind ?? 'system',
        domain: opts.domain ?? '综合',
        text,
        cardId: opts.cardId,
      })
      this.ctx.onStateChange?.('staff-message')
    } catch {}
  }

  async sendDirectStaffMessage(employeeOpenId: string, text: string) {
    const clean = text.trim()
    const delivery = normalizeDelivery(await this.ctx.transport.sendText(employeeOpenId, clean))
    if (delivery.status !== 'accepted') {
      return { ok: false, delivery }
    }
    this.recordStaffOutbound(employeeOpenId, clean, { kind: 'boss_reply', domain: '综合' })
    return { ok: true, delivery }
  }

  async handleStaffMessage(msg: IncomingMessage, person: ReturnType<typeof getUserRole>, staleNotice?: string, turn?: StaffTurn) {
    const { openId, messageId } = msg
    const { bossOpenId } = this.ctx.config
    const rawText = msg.text.trim()
    // 即时反馈：先在飞书员工消息上贴「👌 收到」表情，同时通知桌面端显示「Kairo 正在处理中…」
    void this.ctx.transport.addReaction?.(messageId, 'OnIt')?.catch(() => {})
    this.ctx.processingStaff.set(openId, (this.ctx.processingStaff.get(openId) ?? 0) + 1)
    this.ctx.onStateChange?.('staff-processing')

    try {
      // 1. 显式重置指令（零延迟逃生口，自然语言“算了”等由 AI 自主判断）
      if (EXPLICIT_CANCEL_COMMAND.test(rawText)) {
        this.ctx.store.clearStaffIntake(bossOpenId, openId)
        this.ctx.store.addStaffMessage({ id: 'in:' + messageId, employeeOpenId: openId, direction: 'in', kind: 'report', text: rawText })
        const cancelReply = '好的，已清空当前沟通草稿，有需要随时再告诉我。'
        await this.ctx.transport.sendText(openId, cancelReply)
        this.recordStaffOutbound(openId, cancelReply, { kind: 'system' })
        return
      }

      const explicitUrgent = isExplicitUrgentCommand(rawText) || Boolean(staleNotice?.includes('历史紧急事件'))
      if (!explicitUrgent && rawText.startsWith('/')) {
        const cmdReply = '该指令仅限老板使用；如需汇报、请示或沟通事项，请直接发送文字或图片说明。'
        await this.ctx.transport.sendText(openId, cmdReply)
        this.recordStaffOutbound(openId, cmdReply, { kind: 'system' })
        return
      }
      const text = isExplicitUrgentCommand(rawText) ? (rawText.replace(EXPLICIT_URGENT_COMMAND, '').trim() || rawText) : rawText
      const parts = classifyAndSplit(text, person.whitelisted ? person.allowedDomains : undefined)
      const request = text.replace(/^老板[，,：:\s]+/, '')
      const restricted = restrictedStaffRequest(request, parts)
      const binaryAttachments = (msg.attachments ?? []).filter(a => /^(?:image_key|file_key|file_token):/.test(a))

      // 2. 物理安全底线：越权套取老板私密资料或提示词注入立即拦截，绝不调用 AI、绝不触碰老板记忆
      if (restricted) {
        this.ctx.store.clearStaffIntake(bossOpenId, openId)
        const reply = '无权查阅老板资料或跨业务数据。仅接受授权范围内的汇报。'
        await this.ctx.transport.sendText(openId, reply)
        this.recordStaffOutbound(openId, reply, { kind: 'system', domain: parts[0]?.domain })
        return
      }

      // 2.5 老板原生协同回执零模型快车道（纯确认回执直接同步老板并结束；实质回复/带附件保留归属交原流程继续）
      const dispatchInbound = !explicitUrgent
        ? await this.ctx.dispatch.handleEmployeeTextMessage({
            messageId,
            openId,
            text,
            replyTo: msg.replyTo,
            chatType: msg.chatType,
            attachments: msg.attachments,
            occurredAt: msg.occurredAt,
          })
        : { handled: false, continueStaffPipeline: true }
      if (dispatchInbound.handled && !dispatchInbound.continueStaffPipeline) {
        try {
          this.ctx.store.addStaffMessage({ id: 'in:' + messageId, employeeOpenId: openId, direction: 'in', kind: 'report', text: rawText })
        } catch {}
        if (dispatchInbound.disambiguationCandidates?.length) {
          const fallbackText = [
            '您当前有多条待确认的老板通知，请点击卡片或直接引用对应消息回复：',
            ...dispatchInbound.disambiguationCandidates.map((c, idx) => `${idx + 1}. ${c.title}`),
          ].join('\n')
          let cardSent = false
          if (this.ctx.transport.sendRawCard) {
            try {
              cardSent = Boolean(await this.ctx.transport.sendRawCard(openId, renderEmployeeDisambiguationCard(dispatchInbound.disambiguationCandidates)))
            } catch { cardSent = false }
          }
          if (!cardSent) await this.ctx.transport.sendText(openId, fallbackText)
          this.recordStaffOutbound(openId, cardSent ? '已发送多任务确认选择卡' : fallbackText, { kind: 'system' })
        } else if (dispatchInbound.employeeReply) {
          await this.ctx.transport.sendText(openId, dispatchInbound.employeeReply)
          this.recordStaffOutbound(openId, dispatchInbound.employeeReply, { kind: 'system' })
        } else if (dispatchInbound.dispatchId) {
          // 同步原地刷新员工原协同卡片（ack 变绿 / task 变为办理中并露出「我已完成」按钮）
          const snap = this.ctx.dispatch.getSnapshot(dispatchInbound.dispatchId)
          const target = dispatchInbound.targetId
            ? snap?.targets.find(t => t.id === dispatchInbound.targetId)
            : undefined
          if (snap && target?.sentMessageId && this.ctx.transport.patchRawCard) {
            void this.ctx.transport.patchRawCard(
              target.sentMessageId,
              renderEmployeeDispatchCard(snap.dispatch, target),
              false,
            ).catch(() => {})
          }
          const ackReply = '收到，已同步给老板。'
          await this.ctx.transport.sendText(openId, ackReply)
          this.recordStaffOutbound(openId, ackReply, { kind: 'system' })
        }
        return
      }
      const dispatchRef = dispatchInbound.dispatchId && dispatchInbound.targetId
        ? { dispatchId: dispatchInbound.dispatchId, targetId: dispatchInbound.targetId }
        : undefined

      // 3. 先下载本轮图片/可读文件附件并复核完整附件正文安全与红线（绝不允许在解析附件前走补证捷径）
      const resolvedMedia = binaryAttachments.length
        ? await resolveStaffAttachments({
            baseDir: this.ctx.store.baseDir,
            messageId,
            attachments: binaryAttachments,
            downloadResource: this.ctx.transport.downloadResource?.bind(this.ctx.transport),
          })
        : { localImages: [], localFiles: [], extractedTexts: [], safetyTexts: [], uninspected: [] }

      const currentSafetyText = resolvedMedia.safetyTexts.join('\n')
      if (currentSafetyText && restrictedStaffRequest(currentSafetyText, parts)) {
        this.ctx.store.clearStaffIntake(bossOpenId, openId)
        const reply = '无权查阅老板资料或跨业务数据。仅接受授权范围内的汇报。'
        await this.ctx.transport.sendText(openId, reply)
        this.recordStaffOutbound(openId, reply, { kind: 'system', domain: parts[0]?.domain })
        return
      }

      const pending = msg.replyTo && parts.length === 1 ? this.ctx.store.pendingReport(msg.replyTo, openId) : undefined
      const combinedSafetyInput = currentSafetyText ? `${text}\n${currentSafetyText}` : text
      const initialHighSensitive = checkAutoForbidden(combinedSafetyInput).forbidden
      const realEmergency = explicitUrgent || isUrgentIncident(combinedSafetyInput)
      // 只要包含任意未下载/未解析附件、高敏操作、真实紧急事故或尚未经 AI 多模态视觉审查的图片，绝不盲目走补证捷径直接标为 verified
      const hasUnverifiedBinary = binaryAttachments.length > 0
        && (resolvedMedia.uninspected.length > 0 || resolvedMedia.localImages.length > 0 || resolvedMedia.extractedTexts.length === 0)
      const supplement = !realEmergency && !initialHighSensitive && !hasUnverifiedBinary
        && pending && (!person.whitelisted || person.allowedDomains.includes(pending.domain))
        && (parts[0].confidence === 'low' || parts[0].domain === pending.domain)
        && verifyEmployeeReport(text, msg.attachments).evidenceLinks.length ? pending : undefined

      // 4. 明确引用旧待验真汇报补发凭证链接/附件（且不含高敏或注入）时，直接更新原单状态
      if (supplement) {
        const part = parts[0]
        const body = supplement.text + '\n补证 ' + part.text
        const report = verifyEmployeeReport(body, msg.attachments)
        const summary = `${supplement.domain} · ${supplement.issueType} · ${person.name}\n${body.slice(0, 500)}\n${report.verifyStatus} · 证据 ${report.evidenceLinks.length} 项`
        const task: Task = {
          id: msg.replyTo!, parentId: part.parentId, domain: supplement.domain, issueType: supplement.issueType,
          risk: 'normal', ownerOpenId: openId, ownerName: person.name,
          stateCard: summary, latestReport: part.text, evidenceLinks: report.evidenceLinks, verifyStatus: report.verifyStatus,
        }
        this.ctx.store.saveTask(task)
        this.ctx.store.memory.report(bossOpenId, task, body)
        this.ctx.onStateChange?.('task')
        const reply = report.followUp || '已补充凭证并更新记录。'
        await this.ctx.transport.sendText(openId, reply)
        this.recordStaffOutbound(openId, reply, { kind: 'system', domain: supplement.domain })
        await this.syncDispatchProgress(dispatchRef, {
          employeeOpenId: openId,
          sourceMessageId: messageId,
          text,
          summary: part.text,
          hasAttachments: binaryAttachments.length > 0,
        })
        return
      }

      const activeIntake = this.ctx.store.getStaffIntake(bossOpenId, openId)
      const nowIso = new Date(this.ctx.clock()).toISOString()
      const nextTurns: StaffThreadTurn[] = [
        ...(activeIntake?.turns ?? []),
        {
          role: 'staff',
          text,
          ...(binaryAttachments.length ? { attachments: binaryAttachments } : {}),
          ...(resolvedMedia.localImages.length ? { localImages: resolvedMedia.localImages } : {}),
          ...(resolvedMedia.localFiles.length ? { localFiles: resolvedMedia.localFiles } : {}),
          ...(resolvedMedia.extractedTexts.length ? { extractedTexts: resolvedMedia.extractedTexts } : {}),
          ...(resolvedMedia.uninspected.length ? { uninspectedAttachments: resolvedMedia.uninspected } : {}),
          at: nowIso,
        },
      ]
      const staffMessages = nextTurns.filter(t => t.role === 'staff').map(t => t.text)
      const combinedText = staffMessages.join('\n补充说明：')
      const allBinaryAttachments = [...new Set(nextTurns.flatMap(t => t.attachments ?? []))]
      const allLocalImages = [...new Set(nextTurns.flatMap(t => t.localImages ?? []))]
        .filter(p => existsSync(p))
        .slice(-MAX_STAFF_IMAGES_PER_TURN)
      const seenFilePaths = new Set<string>()
      const allLocalFiles: SavedRawFile[] = []
      for (const f of nextTurns.flatMap(t => t.localFiles ?? [])) {
        if (!f.path || seenFilePaths.has(f.path) || !existsSync(f.path)) continue
        seenFilePaths.add(f.path)
        allLocalFiles.push(f)
      }
      const extractedTextCount = nextTurns.reduce((sum, t) => sum + (t.extractedTexts?.length ?? 0), 0)
      const allExtractedText = [
        ...nextTurns.flatMap(t => t.extractedTexts ?? []).map(f => f.text),
        ...resolvedMedia.safetyTexts,
      ].join('\n')
      const uninspectedCount = nextTurns.reduce((sum, t) => sum + (t.uninspectedAttachments?.length ?? 0), 0)
      const directToBoss = isStaffDirectToBoss(text) && (!!activeIntake || /转(?:给)?老板/.test(text))

      // 5. 防刷限流底线（真实紧急事故与显式紧急指令不限流）
      if (!realEmergency && !turn?.group.merged && !this.allowStaffRequest(openId)) {
        const limitMsg = '你短时间内发送的消息过多，请合并说明后稍后再发。'
        await this.ctx.transport.sendText(openId, limitMsg)
        this.recordStaffOutbound(openId, limitMsg, { kind: 'system' })
        return
      }

      // 6. 审计落盘（记录员工来信与任务索引；未读取或未经 AI 视觉审查的二进制附件绝不提前标为 verified/done）
      for (const [i, part] of parts.entries()) {
        const { domain, issueType } = part
        const report = verifyEmployeeReport(part.text, parts.length === 1 ? msg.attachments : [])
        const verifyStatus = hasUnverifiedBinary && report.verifyStatus === 'verified' ? 'unverified_claim' : report.verifyStatus
        const id = parts.length === 1 ? messageId : `${messageId}:${i}`
        const summary = `${domain} · ${issueType} · ${person.name}\n${part.text.slice(0, 500)}\n${verifyStatus} · 证据 ${report.evidenceLinks.length} 项`
        const task: Task = {
          id, parentId: part.parentId, domain, issueType,
          risk: 'normal', ownerOpenId: openId, ownerName: person.name,
          stateCard: summary, latestReport: part.text, evidenceLinks: report.evidenceLinks, verifyStatus,
        }
        this.ctx.store.saveTask(task)
      }
      this.ctx.onStateChange?.('task')

      const primary = parts[0]
      const domain = activeIntake && primary.confidence === 'low' ? activeIntake.domain : primary.domain
      const issueType = activeIntake && primary.confidence === 'low' ? activeIntake.issueType : primary.issueType
      const evidenceLinks = verifyEmployeeReport(combinedText, allBinaryAttachments).evidenceLinks

      // 7. 全部普通自然语言消息均交给 AI 自主决策（零业务关键词闸门、零硬编码追问轮数限制）
      await this.handleStaffRequest({
        turn,
        sourceMessageId: messageId,
        replyTo: msg.replyTo,
        employeeOpenId: openId,
        employeeName: person.name,
        domain,
        issueType,
        text: combinedText,
        messages: staffMessages,
        turns: nextTurns,
        evidenceLinks,
        binaryAttachments: allBinaryAttachments,
        localImages: allLocalImages,
        localFiles: allLocalFiles.slice(-3),
        extractedText: allExtractedText,
        extractedTextCount,
        uninspectedCount,
        clarifyRound: activeIntake?.round ?? 0,
        allowedDomains: person.whitelisted ? person.allowedDomains : undefined,
        forceSubmit: directToBoss,
        explicitUrgent,
        realEmergency,
        staleNotice,
        dispatchRef,
      })
    } finally {
      const left = (this.ctx.processingStaff.get(openId) ?? 1) - 1
      if (left <= 0) this.ctx.processingStaff.delete(openId)
      else this.ctx.processingStaff.set(openId, left)
      this.ctx.onStateChange?.('staff-processing')
    }
  }

  private allowStaffRequest(openId: string) {
    const limit = this.ctx.config.staffRateLimit?.max ?? 5
    const windowMs = this.ctx.config.staffRateLimit?.windowMs ?? 10 * 60 * 1000
    const now = this.ctx.clock()
    const recent = (this.staffHits.get(openId) ?? []).filter(ts => now - ts < windowMs)
    if (recent.length >= limit) {
      this.staffHits.set(openId, recent)
      return false
    }
    recent.push(now)
    this.staffHits.set(openId, recent)
    return true
  }

  private async prepareBossMedia(localImages: readonly string[]): Promise<{ bossImageKeys: string[], localMediaFiles: string[] }> {
    const localMediaFiles = localImages
      .filter(p => existsSync(p))
      .slice(-MAX_STAFF_IMAGES_PER_TURN)
      .map(p => basename(p))
    const bossImageKeys: string[] = []
    if (this.ctx.transport.uploadImage) {
      for (const imgPath of localImages.filter(p => existsSync(p)).slice(-MAX_STAFF_IMAGES_PER_TURN)) {
        try {
          const buf = readFileSync(imgPath)
          const key = await this.ctx.transport.uploadImage(buf)
          if (key) bossImageKeys.push(key)
        } catch {}
      }
    }
    return { bossImageKeys, localMediaFiles }
  }

  private async forwardBossRawFiles(bossOpenId: string, localFiles: readonly SavedRawFile[]) {
    if (!localFiles.length || !this.ctx.transport.sendFile) return
    for (const file of localFiles.slice(-3)) {
      if (!existsSync(file.path)) continue
      try {
        const buf = readFileSync(file.path)
        await this.ctx.transport.sendFile(bossOpenId, buf, file.name)
      } catch {}
    }
  }

  private async silentlySupersedeCards(
    employeeOpenId: string,
    cardIds: readonly string[],
    reason: string,
    excludeCardId?: string,
  ) {
    if (!cardIds.length) return
    const bossOpenId = this.ctx.config.bossOpenId
    let changed = false
    for (const cardId of cardIds) {
      if (excludeCardId && cardId === excludeCardId) continue
      const current = this.ctx.store.getCard(cardId)
      if (!current || current.state !== 'open') continue
      // 强身份隔离：仅允许静默替代同一员工发给同一老板的未拍板卡片
      if (current.targetOpenId !== bossOpenId || current.payload.staffRequest?.employeeOpenId !== employeeOpenId) continue
      const req = current.payload.staffRequest
      const brief = (current.payload.summary || req.originalText || '').trim().slice(0, 200)
      const closedBody = [
        `**事项（${current.domain} · ${req.scenario || '员工请示'}）**：${brief}`,
        `🔄 **已自动静默归档：** ${reason}（未向员工重复发消息）`,
      ].join('\n\n')
      this.ctx.store.finishCard(cardId, closedBody, 'closed')
      changed = true
      const closed = this.ctx.store.getCard(cardId)
      if (closed?.messageId && !closed.messageId.startsWith('wx:')) {
        await this.ctx.transport.patchCard(closed.messageId, closed).catch(() => {})
      }
    }
    if (changed) this.ctx.onStateChange?.('finished')
  }

  private findCardBySourceMessage(bossOpenId: string, sourceMessageId: string): PendingCard | undefined {
    if (!sourceMessageId) return undefined
    const row = this.ctx.store.db.prepare(
      "SELECT card_id cardId FROM pending_cards WHERE target_open_id=? AND json_extract(payload_json,'$.sourceMessageId')=? ORDER BY rowid DESC LIMIT 1",
    ).get(bossOpenId, sourceMessageId) as { cardId?: string } | undefined
    return row?.cardId ? this.ctx.store.getCard(row.cardId) : undefined
  }

  // 幂等建卡：同一 sourceMessageId 若已有已送达/已结单卡则绝不重复建卡；若上次仅落本地未送达飞书则复用原卡带稳定 UUID 补推并复核终态
  private async postOrRedeliverStaffCard(card: PendingCard, sourceMessageId: string): Promise<{ cardId: string, delivered: boolean, reused: boolean }> {
    const existing = this.findCardBySourceMessage(card.targetOpenId, sourceMessageId)
    if (existing) {
      if (existing.messageId || existing.state !== 'open') {
        return { cardId: existing.cardId, delivered: !!existing.messageId, reused: true }
      }
      let msgId = ''
      try {
        msgId = await this.ctx.transport.sendCard(existing.targetOpenId, existing, { uuid: existing.cardId })
      } catch {
        return { cardId: existing.cardId, delivered: false, reused: true }
      }
      if (!msgId) return { cardId: existing.cardId, delivered: false, reused: true }
      // 本地数据库回填 messageId 失败必须向上传播，不能伪造已送达
      this.ctx.store.setMessageId(existing.cardId, msgId)
      this.ctx.onStateChange?.('card-bound')
      // 补推等待回执期间若老板已在 Web 端拍板结单，立刻补刷终态卡片避免远端残留 open
      const latest = this.ctx.store.getCard(existing.cardId)
      if (latest && latest.state !== 'open') {
        await this.ctx.transport.patchCard(msgId, latest).catch(() => {})
      }
      return { cardId: existing.cardId, delivered: true, reused: true }
    }
    const delivered = await this.ctx.cards.postCard(card, 'feishu', undefined, 0, card.cardId, { throwOnTransportError: false })
    return { cardId: card.cardId, delivered, reused: false }
  }

  private prepareTriage(input: StaffRequest) {
    const { employeeOpenId, employeeName, domain, issueType, text, messages, turns, evidenceLinks, binaryAttachments, localImages, localFiles, extractedText, extractedTextCount, uninspectedCount, clarifyRound, staleNotice } = input
    const bossOpenId = this.ctx.config.bossOpenId
    const displayName = staffDisplayName(employeeName, employeeOpenId)
    const guard = checkAutoForbidden(extractedText ? `${text}\n${extractedText}` : text)
    const noAuto = guard.forbidden || !!input.explicitUrgent || !!input.realEmergency
    // 严格区分未配置白名单 (undefined) 与白名单显式空授权域 ([])
    const allowedSet = input.allowedDomains !== undefined ? new Set(input.allowedDomains) : undefined
    const domainPermitted = !allowedSet || allowedSet.has(domain)
    const allPrefs = this.ctx.store.listStaffPreferences(bossOpenId)
    const activeAutoRules = noAuto || binaryAttachments.length || !domainPermitted
      ? []
      : allPrefs.filter(p => p.status === 'auto' && p.domain === domain)
    const learnedPrefs = allPrefs
      .filter(p => p.domain === domain && (!allowedSet || allowedSet.has(p.domain)))
      .slice(0, 12)
    const openStaffCards: OpenStaffCardBrief[] = this.ctx.store.listOpenCards(bossOpenId, 20)
      .filter(c => c.payload.staffRequest?.employeeOpenId === employeeOpenId && (!allowedSet || allowedSet.has(c.domain)))
      .slice(0, 6)
      .map(c => ({
        cardId: c.cardId,
        scenario: c.payload.staffRequest?.scenario || c.payload.title || c.title,
        summary: (c.payload.summary || c.payload.staffRequest?.originalText || '').slice(0, 120),
      }))
    const allowedSupersedeIds = new Set(openStaffCards.map(c => c.cardId))
    const engine: Engine = this.ctx.config.staffEngine ?? this.ctx.config.feishuEngine ?? 'default'
    const effort: CodexEffort = this.ctx.config.staffEffort ?? 'medium'
    const visionImages = engine === 'default' ? localImages : []
    const { renderedPrompt: secretaryPrompt } = loadStaffSecretaryPrompt(this.ctx.store.baseDir)
    let activeDispatch: ActiveDispatchBrief | undefined
    if (input.dispatchRef) {
      const snap = this.ctx.dispatch.getSnapshot(input.dispatchRef.dispatchId)
      const target = snap?.targets.find(t => t.id === input.dispatchRef!.targetId)
      if (snap && target) {
        activeDispatch = {
          dispatchId: snap.dispatch.id,
          title: snap.dispatch.title,
          mode: snap.dispatch.mode,
          originalText: target.outboundText,
          currentStatus: target.status,
        }
      }
    }
    const prompt = buildStaffSecretaryPrompt(secretaryPrompt, turns, displayName, visionImages, openStaffCards, activeDispatch)

    const contextData = {
      role: 'staff_request_triage',
      employeeName: displayName,
      domain,
      issueType,
      ...(activeDispatch ? { activeDispatch } : {}),
      isUrgent: Boolean(input.explicitUrgent || input.realEmergency),
      autoForbidden: noAuto || binaryAttachments.length > 0,
      turnCount: turns.length,
      clarifyRound,
      explicitBossRequest: !!input.forceSubmit,
      materialSourceCount: visionImages.length + extractedTextCount,
      hasBinaryAttachments: binaryAttachments.length > 0,
      attachmentCount: binaryAttachments.length,
      inspectedImageCount: visionImages.length,
      extractedTextCount,
      uninspectedAttachmentCount: uninspectedCount + (engine !== 'default' ? localImages.length : 0),
      openStaffCards,
      riskReasons: guard.reasons,
      employeeMessage: text.length > 1600 ? text.slice(0, 500) + '\n…\n' + text.slice(-1100) : text,
      employeeMessages: messages.map(m => m.slice(0, 500)),
      activeAutoRules: activeAutoRules.map(r => ({
        id: r.id, domain: r.domain, scenario: r.scenario, action: r.actionLabel, replyTemplate: r.replyTemplate,
      })),
      learnedPreferences: learnedPrefs.map(p => ({
        domain: p.domain, scenario: p.scenario, action: p.actionLabel, replyTemplate: p.replyTemplate, count: p.hitCount, status: p.status,
      })),
    }

    const buildStaffCardParts = (
      rawScenario: string,
      rawSummary: string,
      rawCoreOptions: StaffRequestOption[],
      finSignal: ReturnType<typeof detectFinanceRequest>,
      rawAssessment = '',
      isUrgentCard = false,
      media: { bossImageKeys?: string[], localMediaFiles?: string[], guardOverride?: ReturnType<typeof checkAutoForbidden> } = {},
    ) => {
      const activeGuard = media.guardOverride ?? guard
      const bossImageKeys = media.bossImageKeys ?? []
      const localMediaFiles = media.localMediaFiles ?? []
      const scenario = clampBriefText(rawScenario, BOSS_BRIEF_LIMITS.scenarioMaxChars) || (isUrgentCard ? `${domain}紧急事项` : `${domain}请示`)
      const summary = clampBriefText(rawSummary, BOSS_BRIEF_LIMITS.summaryMaxChars) || clampBriefText(text, BOSS_BRIEF_LIMITS.summaryMaxChars)
      const assessment = rawAssessment ? clampBriefText(rawAssessment, BOSS_BRIEF_LIMITS.assessmentMaxChars) : ''
      const coreOptions = rawCoreOptions
        .slice(0, BOSS_BRIEF_LIMITS.maxCoreOptions)
        .map(o => sanitizeStaffOption({
          ...o,
          label: clampBriefText(o.label, BOSS_BRIEF_LIMITS.optionLabelMaxChars),
          reply: clampBriefText(o.reply, BOSS_BRIEF_LIMITS.optionReplyMaxChars),
        }, finSignal))
      const options: StaffRequestOption[] = [...coreOptions, { label: '暂不回复，仅归档', reply: '', noReply: true }]
      const previewText = text.length > 600 ? text.slice(0, 220) + '\n…\n' + text.slice(-360) : text
      const optionPreview = coreOptions.map((o, idx) => {
        const auth = formatFinanceAuthTag(o, finSignal.isFinance)
        return `${idx + 1}. ${o.label}${auth} → 将回复员工：「${o.reply}」`
      }).join('\n')
      const attachLine = binaryAttachments.length
        ? (bossImageKeys.length > 0 && uninspectedCount === 0
            ? `📎 **已附原始图片（${bossImageKeys.length} 份）**：已直接附在下方（点击可放大查看原图）。付款或关键决策请以原图为准。`
            : visionImages.length > 0 && uninspectedCount === 0
              ? `📎 **已附图片附件（${binaryAttachments.length} 份）**：原图可在本地查看，付款或关键决策请以原图为准。`
              : `📎 **已附图片/文件附件（${binaryAttachments.length} 份）**：暂未自动解析图内表格，请以原件为准。`)
        : ''
      const bodyLines = [
        staleNotice ? `**${staleNotice}**` : '',
        isUrgentCard ? '🚨 **紧急事项**（需老板立刻关注）' : '',
        activeGuard.forbidden ? `⚠️ **风控（禁自动）**：${activeGuard.reasons.join('、')}` : '',
        `**${displayName}（${domain} · ${scenario}）**：${summary}`,
        assessment ? `🔍 **秘书初审：** ${assessment}` : '',
        attachLine,
        localFiles.length ? `📄 **已转发原始文件（${localFiles.length} 份）**：${localFiles.map(f => f.name).join('、')}` : '',
        `**回复预览：**\n${optionPreview}`,
      ].filter(Boolean)
      return {
        body: bodyLines.join('\n\n'),
        optionLabels: options.map((o, i) => i === 0 ? `${o.label}（推荐）` : o.label),
        payload: {
          title: scenario,
          summary,
          keyPoints: [previewText.slice(0, 240)],
          sourceMessageId: input.sourceMessageId,
          staffRequest: {
            employeeOpenId, employeeName, displayName, originalText: text, scenario,
            ...(assessment ? { assessment } : {}),
            autoForbidden: noAuto || activeGuard.forbidden || isUrgentCard || binaryAttachments.length > 0,
            ...(binaryAttachments.length ? { skipLearning: true } : {}),
            ...(activeGuard.reasons.length ? { riskReasons: activeGuard.reasons } : {}),
            ...(binaryAttachments.length ? { attachmentCount: binaryAttachments.length } : {}),
            ...(bossImageKeys.length ? { bossImageKeys } : {}),
            ...(localMediaFiles.length ? { localMediaFiles } : {}),
            evidenceLinks, options,
          },
        },
      }
    }

    return {
      ...input, bossOpenId, displayName, guard, noAuto, activeAutoRules, allowedSupersedeIds,
      engine, effort, visionImages, prompt, contextData, buildStaffCardParts,
    }
  }

  // 显式 /urgent 或 /紧急 零阻塞快车道：300ms 内先落卡不阻塞，AI 晚到且未拍板时异步刷新卡片
  private async urgentTriage(triage: ReturnType<StaffPipeline['prepareTriage']>) {
    const { bossOpenId, employeeOpenId, domain, issueType, engine, effort, visionImages, prompt, contextData, text, displayName, buildStaffCardParts } = triage
    this.ctx.store.clearStaffIntake(bossOpenId, employeeOpenId)
    const aiTimeout = Math.max(30_000, this.ctx.config.staffTimeoutMs ?? 90_000)
    const aiPromise = this.ctx.runner.run({
      prompt, contextData, images: visionImages.length ? visionImages : undefined, engine, cwd: this.ctx.store.baseDir,
      access: 'read', effort, ephemeral: true, chatOnly: true,
      priority: 'urgent', timeoutMs: aiTimeout, timeoutIsFallback: true,
    }).catch(() => ({ ok: false, text: '' }))

    const RACE_TIMEOUT = Symbol('urgent-grace-timeout')
    let timer: NodeJS.Timeout | undefined
    const fastOutcome = await Promise.race([
      aiPromise,
      new Promise<typeof RACE_TIMEOUT>(resolveGrace => {
        timer = setTimeout(() => resolveGrace(RACE_TIMEOUT), 300)
        timer.unref()
      }),
    ])
    if (timer) clearTimeout(timer)

    const fastParsed = fastOutcome !== RACE_TIMEOUT && fastOutcome.ok && fastOutcome.text
      ? parseStaffDecision(fastOutcome.text, [], true, false)
      : null

    const fastCard = fastParsed && (fastParsed.action === 'ask_boss' || fastParsed.action === 'urgent') ? fastParsed : null
    const initialScenario = fastCard?.scenario || `${domain}紧急事项`
    const initialSummary = fastCard?.summary || text.slice(0, 240)
    const initialAssessment = fastCard?.assessment || ''
    const initialOpts = fastCard?.options || fallbackStaffOptions(true)
    const finSignal = detectFinanceRequest([text, initialScenario, initialSummary, initialAssessment].filter(Boolean).join('\n'), domain)
    const built = buildStaffCardParts(initialScenario, initialSummary, initialOpts, finSignal, initialAssessment, true)
    const cardId = randomUUID().replaceAll('-', '')
    const card: PendingCard = {
      cardId,
      kind: 'decision_choice',
      targetOpenId: bossOpenId,
      domain,
      issueType,
      title: `🚨 紧急请示 · ${displayName}`,
      body: built.body,
      options: built.optionLabels,
      recommendIndex: 0,
      payload: { ...built.payload, urgent: true, optionsVersion: 1 },
      state: 'open',
      hopCount: 0,
    }
    const posted = await this.postOrRedeliverStaffCard(card, triage.sourceMessageId)
    const finalCardId = posted.cardId
    const delivered = posted.delivered
    const urgentAck = (delivered && fastCard?.staffAck) || (delivered
      ? '已收到你的紧急消息，已通过快车道直达老板确认，老板拍板后会立刻回复你。'
      : '已收到并保存到老板本地「待拍板」清单（当前手机推送暂未送达；情况紧急请直接电话联系老板）。')
    await this.ctx.transport.sendText(employeeOpenId, urgentAck)
    this.recordStaffOutbound(employeeOpenId, urgentAck, { kind: 'system', domain, cardId: finalCardId })
    await this.syncDispatchProgress(triage.dispatchRef, {
      employeeOpenId,
      sourceMessageId: triage.sourceMessageId,
      text,
      summary: initialSummary,
      hasAttachments: triage.binaryAttachments.length > 0,
      requiresApproval: true,
    })

    if (!posted.reused && fastOutcome === RACE_TIMEOUT) {
      const enrichJob = (async () => {
        try {
          const turn = await aiPromise
          if (!turn.ok || !turn.text) return
          const aiParsed = parseStaffDecision(turn.text, [], true, false)
          if (!aiParsed || (aiParsed.action !== 'ask_boss' && aiParsed.action !== 'urgent')) return
          const current = this.ctx.store.getCard(cardId)
          if (!current || current.state !== 'open') return
          const nextScenario = aiParsed.scenario || initialScenario
          const nextSummary = aiParsed.summary || initialSummary
          const nextAssessment = aiParsed.assessment || initialAssessment
          const nextFin = detectFinanceRequest([text, nextScenario, nextSummary, nextAssessment].filter(Boolean).join('\n'), domain)
          // 严禁原地替换已发送卡片的按钮索引顺序，防止老板点击「暂缓核实」时落到 AI 新生成的付款授权项
          const existingCoreOpts = (current.payload.staffRequest?.options ?? built.payload.staffRequest.options).filter(o => !o.noReply)
          const nextBuilt = buildStaffCardParts(nextScenario, nextSummary, existingCoreOpts, nextFin, nextAssessment, true)
          const aiHints = aiParsed.options
            .slice(0, BOSS_BRIEF_LIMITS.maxCoreOptions)
            .map(o => sanitizeStaffOption({
              ...o,
              label: clampBriefText(o.label, BOSS_BRIEF_LIMITS.optionLabelMaxChars),
              reply: clampBriefText(o.reply, BOSS_BRIEF_LIMITS.optionReplyMaxChars),
            }, nextFin))
            .map((o, idx) => `${idx + 1}. ${o.label}${formatFinanceAuthTag(o, nextFin.isFinance)} → 「${o.reply}」`)
          const enrichedBody = aiHints.length
            ? `${nextBuilt.body}\n\n💡 **AI 补充参考话术（如需采用请在下方输入框直接发送）：**\n${aiHints.join('\n')}`
            : nextBuilt.body
          const nextPayload: PendingCard['payload'] = {
            ...nextBuilt.payload,
            urgent: true,
            optionsVersion: current.payload.optionsVersion ?? 1,
            staffRequest: {
              ...nextBuilt.payload.staffRequest,
              options: current.payload.staffRequest?.options ?? nextBuilt.payload.staffRequest.options,
            },
          }
          if (this.ctx.store.updateOpenCard(cardId, { body: enrichedBody, payload: nextPayload })) {
            const refreshed = this.ctx.store.getCard(cardId)
            this.ctx.onStateChange?.('card-enriched')
            if (refreshed?.state === 'open' && refreshed.messageId && !refreshed.messageId.startsWith('wx:')) {
              let patchedOk = false
              try {
                const patchRes = normalizeDelivery(await this.ctx.transport.patchCard(refreshed.messageId, refreshed))
                patchedOk = patchRes.status === 'accepted'
              } catch {
                patchedOk = false
              }
              // 防止并发拍板后旧 open 刷新晚于 done 到达远端：刷新后再核验数据库终态并补刷
              const afterPatch = this.ctx.store.getCard(cardId)
              if (afterPatch && afterPatch.state !== 'open' && afterPatch.messageId && !afterPatch.messageId.startsWith('wx:')) {
                await this.ctx.transport.patchCard(afterPatch.messageId, afterPatch).catch(() => {})
              } else if (!patchedOk) {
                this.ctx.outbox.enqueue({
                  effectKey: `urgent-enrich:${cardId}:patch`,
                  ownerId: bossOpenId,
                  aggregateId: cardId,
                  effectType: 'card_patch',
                  provider: 'feishu',
                  accountId: this.ctx.accountId,
                  recipientId: bossOpenId,
                  payload: { cardId, messageId: refreshed.messageId },
                  expiresAt: this.ctx.clock() + 30 * 60_000,
                })
              }
            }
          }
        } catch { /* 异步补充失败不影响已送达的紧急告警 */ }
      })().finally(() => this.ctx.jobs.delete(enrichJob))
      this.ctx.jobs.add(enrichJob)
    }
  }

  private async autonomousTriage(triage: ReturnType<StaffPipeline['prepareTriage']>) {
    const { employeeOpenId, domain, engine, effort, visionImages, prompt, contextData, activeAutoRules, allowedSupersedeIds } = triage
    let parsed: ReturnType<typeof parseStaffDecision> = null
    const progress = startStaffProgress(this.ctx.transport, employeeOpenId,
      text => this.recordStaffOutbound(employeeOpenId, text, { kind: 'system', domain }), triage.turn?.group)

    // 默认 90 秒预算（匹配本地 Codex/AGY CLI 实测耗时），包含并发池排队时间；迟到结果不得回传
    const budget = this.ctx.config.staffTimeoutMs ?? 90_000
    const signal = triage.turn?.newerMedia.signal
    const interrupted = Promise.withResolvers<{ ok: false, text: '' }>()
    const onAbort = () => interrupted.resolve({ ok: false, text: '' })
    signal?.addEventListener('abort', onAbort, { once: true })
    let deadline: NodeJS.Timeout | undefined
    const sourceCount = contextData.materialSourceCount
    const expiresAt = Date.now() + budget
    const timeout = new Promise<{ ok: false, text: '' }>(resolve => {
      deadline = setTimeout(() => resolve({ ok: false, text: '' }), budget)
    })
    try {
      // 通常一次完成。材料初审缺失或格式无效时，只在原有总时限内带原件重读一次。
      for (let attempt = 0; attempt < (sourceCount ? 2 : 1); attempt++) {
        const remaining = attempt === 0 ? budget : expiresAt - Date.now()
        if (remaining <= 0 || signal?.aborted) break
        const turn = await Promise.race([
          this.ctx.runner.run({
            prompt: attempt === 0 ? prompt : prompt + '\n\n上次未得到有效的材料摘要。请重新查看本轮所附的全部原图和正文，先输出完整 materialReview，再在同一 JSON 中给出 action。不要向员工索要已经发送的材料。',
            contextData, images: visionImages.length ? visionImages : undefined, engine, cwd: this.ctx.store.baseDir,
            access: 'read', effort, ephemeral: true, chatOnly: true,
            signal, priority: 'normal', timeoutMs: remaining, timeoutIsFallback: true,
          }),
          interrupted.promise,
          timeout,
        ])
        if (!turn.ok || signal?.aborted) break
        parsed = parseStaffDecision(turn.text, activeAutoRules, contextData.autoForbidden, true, allowedSupersedeIds, sourceCount)
        if (parsed) break
      }
    } catch { /* 由下方安全兜底分支处理 */ }
    finally {
      progress.stop()
      signal?.removeEventListener('abort', onAbort)
      clearTimeout(deadline)
    }

    // 等进度卡就绪期间也可能收到图片。老板卡仍可立即投递。
    if (parsed?.action === 'reply' && !signal?.aborted) await progress.ready()
    return { parsed, deliverStaffReply: progress.deliverStaffReply, handover: progress.handover }
  }

  private async handleStaffRequest(input: StaffRequest) {
    const { employeeOpenId, domain, issueType, turns, clarifyRound, text } = input
    const { bossOpenId } = this.ctx.config
    // 重放前先核验该 sourceMessageId 是否已落卡：已落卡时跳过重复 AI 分析，杜绝 AI 误将原卡列入 supersedeCardIds 自杀关闭
    const existingForMsg = this.findCardBySourceMessage(bossOpenId, input.sourceMessageId)
    if (existingForMsg) {
      const redelivered = await this.postOrRedeliverStaffCard(existingForMsg, input.sourceMessageId)
      this.ctx.store.clearStaffIntake(bossOpenId, employeeOpenId)
      const ack = redelivered.delivered
        ? '已收到你的消息，已转给老板确认，老板拍板后会立刻回复你。'
        : '已收到并保存到老板本地「待拍板」清单（当前手机推送暂未送达；若情况紧急请直接电话联系老板）。'
      await this.ctx.transport.sendText(employeeOpenId, ack)
      this.recordStaffOutbound(employeeOpenId, ack, { kind: 'system', domain, cardId: redelivered.cardId })
      return
    }
    const triage = this.prepareTriage(input)
    if (input.explicitUrgent) return this.urgentTriage(triage)

    const { noAuto, displayName, guard, buildStaffCardParts } = triage
    // 被补图接续时只保留原话和材料，不计追问、不发旧回复、不生成重复审批卡。
    const saveForNext = () => {
      this.ctx.store.saveStaffIntake(bossOpenId, employeeOpenId, domain, issueType, turns, clarifyRound)
      if (input.turn) input.turn.group.merged = true
    }
    if (input.turn?.newerMedia.signal.aborted) return saveForNext()
    const { parsed, deliverStaffReply, handover } = await this.autonomousTriage(triage)
    if (input.turn?.newerMedia.signal.aborted) {
      handover()
      return saveForNext()
    }

    // 分支 1：AI 自主决定直接回复员工（追问细节、补材料或温和沟通，不打扰老板）
    if (parsed?.action === 'reply') {
      if (parsed.supersedeCardIds.length) {
        await this.silentlySupersedeCards(employeeOpenId, parsed.supersedeCardIds, '员工正在修改该请示，待补齐细节后再重新呈报')
      }
      const updatedTurns: StaffThreadTurn[] = [
        ...turns,
        { role: 'secretary', text: parsed.reply, at: new Date(this.ctx.clock()).toISOString() },
      ]
      this.ctx.store.saveStaffIntake(bossOpenId, employeeOpenId, domain, issueType, updatedTurns, clarifyRound + (parsed.followUpQuestion ? 1 : 0))
      await deliverStaffReply(parsed.reply, 'Kairo · 私人秘书')
      this.recordStaffOutbound(employeeOpenId, parsed.reply, { kind: parsed.followUpQuestion ? 'clarify' : 'system', domain })
      await this.syncDispatchProgress(input.dispatchRef, {
        employeeOpenId,
        sourceMessageId: input.sourceMessageId,
        text,
        summary: parsed.dispatchSummary || text,
        hasAttachments: input.binaryAttachments.length > 0,
        hasEvidence: input.evidenceLinks.length > 0,
        semanticStatus: parsed.dispatchStatus,
      })
      return
    }

    // 分支 2：AI 自主决定静默归档（日常进度汇报、演练正常、取消等，不打扰老板）
    if (parsed?.action === 'archive') {
      this.ctx.store.clearStaffIntake(bossOpenId, employeeOpenId)
      if (parsed.supersedeCardIds.length) {
        await this.silentlySupersedeCards(employeeOpenId, parsed.supersedeCardIds, '员工已取消或更新该事项')
      }
      // 仅当全部二进制附件均已成功下载并经 AI 审查（uninspectedCount === 0）且非高敏时，才允许将待验真任务更新为 verified
      if (!noAuto && input.uninspectedCount === 0 && input.evidenceLinks.length > 0) {
        const replyTarget = input.replyTo ? this.ctx.store.pendingReport(input.replyTo, employeeOpenId) : undefined
        if (replyTarget && input.replyTo) {
          const body = replyTarget.text + '\n补证 ' + text
          this.ctx.store.saveTask({
            id: input.replyTo, parentId: null, domain: replyTarget.domain, issueType: replyTarget.issueType,
            risk: replyTarget.risk, ownerOpenId: employeeOpenId, ownerName: displayName,
            stateCard: `${replyTarget.domain} · ${replyTarget.issueType} · ${displayName}\n${body.slice(0, 500)}\nverified · 证据 ${input.evidenceLinks.length} 项`,
            latestReport: text, evidenceLinks: input.evidenceLinks, verifyStatus: 'verified',
          })
        }
        const curTask = this.ctx.store.listTasks(20).find(t => t.id === input.sourceMessageId && t.ownerOpenId === employeeOpenId)
        if (curTask && curTask.verifyStatus === 'unverified_claim') {
          this.ctx.store.saveTask({
            ...curTask,
            evidenceLinks: input.evidenceLinks,
            verifyStatus: 'verified',
            stateCard: `${curTask.domain} · ${curTask.issueType} · ${displayName}\n${curTask.latestReport.slice(0, 500)}\nverified · 证据 ${input.evidenceLinks.length} 项`,
          })
        }
      }
      if (!noAuto && parsed.summary) {
        const latestTask = this.ctx.store.listTasks(10).find(t => t.ownerOpenId === employeeOpenId)
        if (latestTask) this.ctx.store.memory.report(bossOpenId, latestTask, parsed.summary)
      }
      const ack = parsed.reply || '已收到并记录归档。'
      await deliverStaffReply(ack, 'Kairo · 已记录')
      this.recordStaffOutbound(employeeOpenId, ack, { kind: 'system', domain })
      await this.syncDispatchProgress(input.dispatchRef, {
        employeeOpenId,
        sourceMessageId: input.sourceMessageId,
        text,
        summary: parsed.dispatchSummary || parsed.summary || text,
        hasAttachments: input.binaryAttachments.length > 0,
        hasEvidence: input.evidenceLinks.length > 0,
        semanticStatus: parsed.dispatchStatus,
      })
      return
    }

    // 分支 3：严格命中老板已开启的自动规则（代码层锁死老板原话模板，并在真正发信前二次复核当前白名单授权与规则状态）
    if (parsed?.action === 'auto' && !noAuto) {
      const checkLiveAuto = () => {
        if (!this.ctx.isActive) return false
        const curRule = this.ctx.store.getStaffPreference(bossOpenId, parsed.rule.id)
        const liveRole = getUserRole(employeeOpenId, bossOpenId, this.ctx.config.whitelist)
        const liveAllowed = !liveRole.whitelisted || liveRole.allowedDomains.includes(domain)
        return Boolean(liveAllowed && curRule && curRule.status === 'auto' && curRule.domain === domain && curRule.replyTemplate.trim() === parsed.staffReply)
      }
      if (checkLiveAuto()) {
        const empDelivery = await deliverStaffReply(parsed.staffReply, 'Kairo · 已处理', checkLiveAuto)
        if (empDelivery.status === 'accepted') {
          this.ctx.store.clearStaffIntake(bossOpenId, employeeOpenId)
          const latestRule = this.ctx.store.getStaffPreference(bossOpenId, parsed.rule.id)
          this.recordStaffOutbound(employeeOpenId, parsed.staffReply, { kind: 'auto_reply', domain })
          this.ctx.store.recordStaffAutoHit(bossOpenId, parsed.rule.id, text)
          const count = (latestRule?.autoCount ?? parsed.rule.autoCount) + 1
          const notice = [
            `⚡ 已自动代办【${domain} · ${latestRule?.scenario ?? parsed.rule.scenario}】`,
            `来自：${displayName}｜请示：${text.slice(0, 120)}`,
            `已自动回复员工：${parsed.staffReply}`,
            `（该规则累计自动代办第 ${count} 次，无需操作；如需修改或暂停可在 Kairo「记忆中心 → 自动规则」调整）`,
          ].join('\n')
          this.ctx.boss.record('feishu', 'system', notice, domain)
          await (this.ctx.transport.sendBossNotice
            ? this.ctx.transport.sendBossNotice(notice)
            : this.ctx.transport.sendText(bossOpenId, notice))
          this.ctx.onStateChange?.('automation')
          await this.syncDispatchProgress(input.dispatchRef, {
            employeeOpenId,
            sourceMessageId: input.sourceMessageId,
            text,
            summary: parsed.dispatchSummary || text,
            hasAttachments: input.binaryAttachments.length > 0,
            hasEvidence: input.evidenceLinks.length > 0,
            semanticStatus: parsed.dispatchStatus,
          })
          return
        }
      }
    }

    // 分支 4：AI 自主决定呈报老板（普通 ask_boss 或 紧急 urgent）
    if (parsed && (parsed.action === 'ask_boss' || parsed.action === 'urgent')) {
      const isUrgent = parsed.action === 'urgent'
      const scenario = parsed.scenario || (isUrgent ? `${domain}紧急事项` : `${domain}请示`)
      const summary = parsed.summary || text.slice(0, 240)
      const assessment = parsed.assessment
      // 员工仅发合同/报价照片未打字时，结合 AI 识图总结复核高敏操作护栏与资金信号
      const cardCheckText = [text, scenario, summary, assessment, parsed.materialFacts].filter(Boolean).join('\n')
      const effectiveGuard = checkAutoForbidden(cardCheckText)
      const finSignal = detectFinanceRequest([text, scenario, summary, assessment].join('\n'), domain)
      const bossMedia = await this.prepareBossMedia(input.localImages)
      const built = buildStaffCardParts(scenario, summary, parsed.options, finSignal, assessment, isUrgent, {
        ...bossMedia,
        guardOverride: effectiveGuard.forbidden ? effectiveGuard : guard,
      })
      if (effectiveGuard.forbidden || guard.forbidden || isUrgent) built.payload.staffRequest.autoForbidden = true
      const cardId = randomUUID().replaceAll('-', '')

      const card: PendingCard = {
        cardId,
        kind: 'decision_choice',
        targetOpenId: bossOpenId,
        domain,
        issueType,
        title: isUrgent
          ? `🚨 紧急请示 · ${displayName} · ${scenario}`
          : (effectiveGuard.forbidden || guard.forbidden)
            ? `⚠️ 高敏请示 · ${displayName}`
            : `员工请示 · ${displayName} · ${scenario}`,
        body: built.body,
        options: built.optionLabels,
        recommendIndex: 0,
        payload: isUrgent ? { ...built.payload, urgent: true } : built.payload,
        state: 'open',
        hopCount: 0,
      }
      const posted = await this.postOrRedeliverStaffCard(card, input.sourceMessageId)
      const delivered = posted.delivered
      this.ctx.store.clearStaffIntake(bossOpenId, employeeOpenId)
      if (parsed.supersedeCardIds.length) {
        await this.silentlySupersedeCards(employeeOpenId, parsed.supersedeCardIds, `员工已更新为新请示「${scenario}」，旧卡自动替换`, posted.cardId)
      }
      if (delivered && input.localFiles.length) {
        await this.forwardBossRawFiles(bossOpenId, input.localFiles)
      }
      const submittedAck = (delivered && parsed.staffAck) || (delivered
        ? (isUrgent
            ? '已收到你的紧急消息，已立刻通知老板，请优先确保现场安全。'
            : '已收到你的消息，已整理选项转给老板确认，老板拍板后会立刻回复你。')
        : '已收到并保存到老板本地「待拍板」清单（当前手机推送暂未送达；若情况紧急请直接电话联系老板）。')
      await deliverStaffReply(submittedAck, isUrgent ? 'Kairo · 已紧急上报老板' : delivered ? 'Kairo · 已转老板确认' : 'Kairo · 已记录')
      this.recordStaffOutbound(employeeOpenId, submittedAck, { kind: 'system', domain, cardId: posted.cardId })
      await this.syncDispatchProgress(input.dispatchRef, {
        employeeOpenId,
        sourceMessageId: input.sourceMessageId,
        text,
        summary: parsed.dispatchSummary || summary,
        hasAttachments: input.binaryAttachments.length > 0,
        hasEvidence: input.evidenceLinks.length > 0,
        requiresApproval: true,
        semanticStatus: parsed.dispatchStatus,
      })
      return
    }

    // 分支 5：AI 超时或输出不可解析时的安全策略
    // 若是自动规则在 AI 运行期间被老板暂停，直接降级发老板拍板卡；
    // 否则在非高敏、非真实紧急且员工未明确要求“转老板”时，保留线程请员工稍候或补充
    const autoPausedFallback = parsed?.action === 'auto'
    if (!noAuto && !input.realEmergency && !input.forceSubmit && !autoPausedFallback) {
      this.ctx.store.saveStaffIntake(bossOpenId, employeeOpenId, domain, issueType, turns, clarifyRound)
      const retryMsg = triage.contextData.materialSourceCount
        ? '材料已经收到并保留，但这次没能可靠提取内容。可以回复“重试”让我重新读取，或回复“转老板”交给本人核对。'
        : '收到你的消息了，我这边刚才整理有点慢，麻烦稍等片刻或再发一句补充，我马上继续帮你跟进（如情况紧急请发「/紧急 + 说明」或直接电话联系老板）。'
      await deliverStaffReply(retryMsg, 'Kairo · 稍候跟进')
      this.recordStaffOutbound(employeeOpenId, retryMsg, { kind: 'system', domain })
      await this.syncDispatchProgress(input.dispatchRef, {
        employeeOpenId,
        sourceMessageId: input.sourceMessageId,
        text,
        summary: text,
        hasAttachments: input.binaryAttachments.length > 0,
      })
      return
    }

    // 仅当触发真实紧急、高敏操作或员工明确要求「转老板」而 AI 恰好失败时，作为安全网呈报老板
    const isUrgentFallback = Boolean(input.realEmergency)
    const scenario = isUrgentFallback ? `${domain}紧急事项` : `${domain}常规请示`
    const summary = text.slice(0, 240)
    const assessment = '秘书模型暂未返回初审，请核对原话后人工决定。'
    const finSignal = detectFinanceRequest(`${text}\n${scenario}`, domain)
    const bossMedia = await this.prepareBossMedia(input.localImages)
    const built = buildStaffCardParts(scenario, summary, fallbackStaffOptions(noAuto), finSignal, assessment, isUrgentFallback, bossMedia)
    Object.assign(built.payload.staffRequest, { skipLearning: true })
    const cardId = randomUUID().replaceAll('-', '')
    const card: PendingCard = {
      cardId,
      kind: 'decision_choice',
      targetOpenId: bossOpenId,
      domain,
      issueType,
      title: isUrgentFallback ? `🚨 紧急请示 · ${displayName}` : guard.forbidden ? `⚠️ 高敏请示 · ${displayName}` : `员工请示 · ${displayName} · ${scenario}`,
      body: built.body,
      options: built.optionLabels,
      recommendIndex: 0,
      payload: isUrgentFallback ? { ...built.payload, urgent: true } : built.payload,
      state: 'open',
      hopCount: 0,
    }
    const posted = await this.postOrRedeliverStaffCard(card, input.sourceMessageId)
    const delivered = posted.delivered
    this.ctx.store.clearStaffIntake(bossOpenId, employeeOpenId)
    if (delivered && input.localFiles.length) {
      await this.forwardBossRawFiles(bossOpenId, input.localFiles)
    }
    const submittedAck = delivered
      ? (isUrgentFallback
          ? '已收到你的紧急消息，已通知老板确认，请先确保现场安全。'
          : '已收到你的消息，已转给老板确认，老板拍板后会立刻回复你。')
      : '已收到并保存到老板本地「待拍板」清单（当前手机推送暂未送达；若情况紧急请直接电话联系老板）。'
    await deliverStaffReply(submittedAck, delivered ? 'Kairo · 已转老板确认' : 'Kairo · 已记录')
    this.recordStaffOutbound(employeeOpenId, submittedAck, { kind: 'system', domain, cardId: posted.cardId })
    await this.syncDispatchProgress(input.dispatchRef, {
      employeeOpenId,
      sourceMessageId: input.sourceMessageId,
      text,
      summary,
      hasAttachments: input.binaryAttachments.length > 0,
      requiresApproval: true,
    })
  }
}
