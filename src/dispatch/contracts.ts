import type { CardResponse } from '../feishu.ts'

export type DispatchMode = 'ack' | 'task' | 'collect'

export type DispatchNotifyPolicy = 'smart' | 'immediate'

export type DispatchStatus = 'dispatching' | 'active' | 'completed' | 'cancelled' | 'expired'

export type DispatchDeliveryStatus = 'queued' | 'accepted' | 'failed' | 'unknown'

export type DispatchTargetStatus =
  | 'pending'
  | 'acknowledged'
  | 'replied'
  | 'blocked'
  | 'declined'
  | 'completed'
  | 'cancelled'

export type DispatchEventType =
  | 'created'
  | 'sent'
  | 'acknowledged'
  | 'progress'
  | 'blocked'
  | 'declined'
  | 'completion_claimed'
  | 'completed'
  | 'reminded'
  | 'boss_notified'
  | 'cancelled'

export type DispatchCardActionKind =
  | 'emp_ack'
  | 'emp_complete'
  | 'emp_block'
  | 'emp_reply'
  | 'boss_cancel'
  | 'boss_remind'
  | 'alias_confirm'
  | 'alias_cancel'

export interface DispatchCardAction {
  kind: DispatchCardActionKind
  operatorOpenId: string
  dispatchId?: string
  targetId?: string
  draftId?: string
  employeeOpenId?: string
  alias?: string
  note?: string
  messageId?: string
}

export interface DispatchIntent {
  title: string
  mode: DispatchMode
  targets: string[]
  message: string
  ackTimeoutMinutes?: number
  dueAt?: string
  notifyPolicy?: DispatchNotifyPolicy
}

export interface DispatchTargetRecord {
  id: string
  dispatchId: string
  employeeOpenId: string
  displayName: string
  outboundText: string
  sentMessageId: string
  deliveryStatus: DispatchDeliveryStatus
  status: DispatchTargetStatus
  acknowledgedAt: string | null
  lastReplyAt: string | null
  replySummary: string
  verificationStatus: string
  remindAt: number | null
  remindedAt: number | null
  escalatedAt: number | null
  completedAt: string | null
  createdAt: string
  updatedAt: string
}

export interface DispatchRecord {
  id: string
  ownerOpenId: string
  accountId: string
  sourceChannel: 'feishu' | 'web'
  sourceMessageId: string
  sourceConversationId: string
  title: string
  mode: DispatchMode
  status: DispatchStatus
  bossCardMessageId: string
  version: number
  ackDueAt: number | null
  dueAt: number | null
  notifyPolicy: DispatchNotifyPolicy
  lastNotifiedVersion: number
  createdAt: string
  updatedAt: string
  closedAt: string | null
}

export interface DispatchEventRecord {
  id: string
  dispatchId: string
  targetId: string | null
  eventType: DispatchEventType
  sourceMessageId: string
  remoteMessageId: string
  summary: string
  createdAt: string
}

export interface StaffAliasRecord {
  ownerOpenId: string
  accountId: string
  employeeOpenId: string
  alias: string
  normalizedAlias: string
  source: 'boss_confirmed' | 'manual'
  confirmedAt: string
}

export interface DispatchSnapshot {
  dispatch: DispatchRecord
  targets: DispatchTargetRecord[]
  events?: DispatchEventRecord[]
  counts: {
    total: number
    acknowledged: number
    replied: number
    blocked: number
    completed: number
    pending: number
    failed: number
  }
}

export interface ResolvedDispatchTarget {
  query: string
  employeeOpenId: string
  displayName: string
  matchedVia: 'direct' | 'alias' | 'exact_name' | 'finance_role'
}

export interface AmbiguousDispatchTarget {
  query: string
  candidates: Array<{
    employeeOpenId: string
    displayName: string
    hint?: string
  }>
}

export interface DispatchDraftRecord {
  draftId: string
  ownerOpenId: string
  accountId: string
  sourceChannel: 'feishu' | 'web'
  sourceMessageId: string
  sourceConversationId: string
  intent: DispatchIntent
  resolved: ResolvedDispatchTarget[]
  ambiguous: AmbiguousDispatchTarget[]
  unresolved: string[]
  createdAt: number
}

export type DispatchPrepareResult =
  | {
      status: 'ready'
      resolved: ResolvedDispatchTarget[]
    }
  | {
      status: 'needs_confirmation'
      draft: DispatchDraftRecord
    }
  | {
      status: 'unresolved'
      unresolved: string[]
      ambiguous: AmbiguousDispatchTarget[]
    }

export type DispatchReplyMatch =
  | { kind: 'none' }
  | {
      kind: 'matched'
      dispatch: DispatchRecord
      target: DispatchTargetRecord
      via: 'reply' | 'single'
    }
  | {
      kind: 'ambiguous'
      candidates: Array<{
        dispatchId: string
        targetId: string
        title: string
        mode: DispatchMode
      }>
    }

export interface DispatchInboundResult {
  handled: boolean
  continueStaffPipeline: boolean
  dispatchId?: string
  targetId?: string
  employeeReply?: string
  disambiguationCandidates?: Array<{
    dispatchId: string
    targetId: string
    title: string
    mode: DispatchMode
  }>
}

export interface DispatchCardRenderer {
  renderEmployeeCard(dispatch: DispatchRecord, target: DispatchTargetRecord): unknown
  renderBossProgressCard(snapshot: DispatchSnapshot): unknown
  renderAliasConfirmCard(draft: DispatchDraftRecord): unknown
  renderEmployeeDisambiguationCard(
    candidates: Array<{ dispatchId: string, targetId: string, title: string, mode: DispatchMode }>,
  ): unknown
}

export interface DispatchServiceContract {
  prepare(intent: DispatchIntent, source: {
    channel: 'feishu' | 'web'
    messageId: string
    conversationId?: string
  }): DispatchPrepareResult

  createFromResolved(
    intent: DispatchIntent,
    resolved: ResolvedDispatchTarget[],
    source: { channel: 'feishu' | 'web', messageId: string, conversationId?: string },
  ): Promise<DispatchSnapshot>

  createDirectTracked(input: {
    employeeOpenId: string
    displayName: string
    text: string
    mode: DispatchMode
    title?: string
    ackTimeoutMinutes?: number
    dueAt?: string
    notifyPolicy?: DispatchNotifyPolicy
    sourceMessageId?: string
  }): Promise<DispatchSnapshot>

  listActive(limit?: number): DispatchSnapshot[]
  listAll(limit?: number): DispatchSnapshot[]
  getSnapshot(dispatchId: string, includeEvents?: boolean): DispatchSnapshot | undefined
  cancel(dispatchId: string, reason?: string): Promise<DispatchSnapshot | undefined>

  matchEmployeeMessage(msg: {
    openId: string
    text: string
    replyTo?: string
    chatType?: string
    attachments?: readonly string[]
    occurredAt?: number
  }): DispatchReplyMatch

  handleEmployeeTextMessage(msg: {
    messageId: string
    openId: string
    text: string
    replyTo?: string
    chatType?: string
    attachments?: readonly string[]
    occurredAt?: number
  }): Promise<DispatchInboundResult>

  recordSubstantialProgress(input: {
    dispatchId: string
    targetId: string
    employeeOpenId: string
    sourceMessageId: string
    text: string
    status?: 'replied' | 'blocked' | 'declined' | 'completed'
    summary?: string
    hasAttachments?: boolean
    requiresApproval?: boolean
  }): Promise<DispatchSnapshot | undefined>

  handleCardAction(action: DispatchCardAction): Promise<CardResponse>
  onTargetSent(dispatchId: string, targetId: string, remoteMessageId: string): void
  onTargetDeliveryFailed(dispatchId: string, targetId: string, status: 'failed' | 'unknown'): void
  onBossCardSent(dispatchId: string, remoteMessageId: string): void
  runDue(now?: number): Promise<{ reminded: number, escalated: number }>
}
