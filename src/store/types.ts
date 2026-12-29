import type { Engine } from '../codex.ts'
import { DOMAINS } from '../knowledge.ts'
import type { Domain, IssueType, KnowledgeDoc, verifyEmployeeReport } from '../knowledge.ts'

export interface Staff {
  openId: string
  name?: string
  role?: 'staff'
  allowedDomains: readonly Domain[]
}

export function getUserRole(openId: string, bossOpenId: string, whitelist: readonly Staff[] = []) {
  const boss = !!openId && openId === bossOpenId
  const staff = whitelist.find(person => person.openId === openId)
  return {
    role: boss ? 'boss' as const : 'staff' as const,
    name: boss ? '老板' : staff?.name || openId,
    allowedDomains: boss ? DOMAINS : staff?.allowedDomains ?? [],
    whitelisted: !!staff,
  }
}

export interface MemoryTag {
  id: string
  domain: Domain | '全局'
  issueType: IssueType | '通用'
  content: string
  createdAt: string
  updatedAt?: string
  reviewDays?: number
  active: boolean
}

export type StaffOptionFinanceAction = 'none' | 'approve_investigation' | 'approve_purchase' | 'approve_deposit' | 'approve_payment'

export interface StaffRequestOption {
  label: string
  reply: string
  noReply?: boolean
  financeAction?: StaffOptionFinanceAction
  authorizedAmountCny?: number | null
}

export interface StaffRequestPayload {
  employeeOpenId: string
  employeeName: string
  displayName: string
  originalText: string
  scenario: string
  assessment?: string
  skipLearning?: boolean
  autoForbidden?: boolean
  /** 仅兼容历史已落库记录 */
  redline?: boolean
  riskReasons?: string[]
  attachmentCount?: number
  bossImageKeys?: string[]
  localMediaFiles?: string[]
  evidenceLinks?: string[]
  options: StaffRequestOption[]
}

export type FinanceApprovalStatus = 'pending_finance' | 'paid' | 'returned' | 'cancelled'

export type FinanceStatusUpdateResult =
  | { ok: true, approval: FinanceApproval }
  | { ok: false, reason: 'not_found' | 'terminal' | 'conflict' | 'stale_card' | 'unauthorized', approval?: FinanceApproval }

export type FinanceDispatchPrepareResult =
  | { ok: true, approval: FinanceApproval, closedPrevCard?: PendingCard }
  | { ok: false, reason: 'not_found' | 'terminal', approval?: FinanceApproval }

export interface FinanceApprovalPayload {
  approvalId: string
  applicantOpenId: string
  applicantName: string
  amountCny: number | null
  scenario: string
  bossDecision: string
  dispatchVersion?: number
}

export interface FinanceApproval {
  approvalId: string
  ownerOpenId: string
  cardId: string
  domain: Domain
  scenario: string
  applicantOpenId: string
  applicantName: string
  amountCny: number | null
  summary: string
  originalText: string
  evidenceLinks: string[]
  bossDecision: string
  approvedAt: string
  financeOpenId: string
  financeName: string
  financeCardId?: string
  financeMessageId?: string
  status: FinanceApprovalStatus
  voucherNote: string
  handledBy: string
  handledAt?: string
  createdAt: string
  updatedAt: string
  version: number
  dispatchVersion: number
  feishuInstanceId?: string
}

export type ApprovalAuditSyncState = 'pending' | 'synced' | 'failed' | 'disabled'

export interface ApprovalAuditRecord {
  recordId: string
  ownerOpenId: string
  cardId: string
  financeApprovalId?: string
  domain: Domain
  scenario: string
  applicantOpenId: string
  applicantName: string
  amountCny: number | null
  summary: string
  bossDecision: string
  feishuApprovalCode: string
  feishuInstanceId: string
  syncState: ApprovalAuditSyncState
  syncError: string
  version: number
  approvedAt: string
  syncedAt?: string
  createdAt: string
  updatedAt: string
}

export interface AutoOfferPayload {
  preferenceId: string
  scenario: string
  actionLabel: string
  replyTemplate: string
  hitCount: number
}

export type StaffPrefStatus = 'learning' | 'offered' | 'auto' | 'declined' | 'paused'

export interface StaffThreadTurn {
  role: 'staff' | 'secretary'
  text: string
  attachments?: string[]
  localImages?: string[]
  localFiles?: Array<{ path: string, name: string }>
  extractedTexts?: Array<{ name: string, text: string }>
  uninspectedAttachments?: string[]
  at?: string
}

export interface StaffIntake {
  ownerOpenId: string
  employeeOpenId: string
  domain: Domain
  issueType: IssueType
  messages: string[]
  turns: StaffThreadTurn[]
  round: number
  updatedAt: string
}

export interface StaffPreference {
  id: string
  ownerOpenId: string
  domain: Domain
  scenario: string
  actionLabel: string
  replyTemplate: string
  hitCount: number
  status: StaffPrefStatus
  autoCount: number
  lastSample: string
  createdAt: string
  updatedAt: string
}

export interface PendingCard {
  cardId: string
  messageId?: string
  kind: 'knowledge_save' | 'decision_choice' | 'redline_alert' | 'briefing'
  targetOpenId: string
  domain: Domain
  issueType: IssueType
  title: string
  body: string
  options: string[]
  recommendIndex: number
  payload: Pick<KnowledgeDoc, 'title' | 'summary' | 'keyPoints'> & { subjects?: string[], ruleCandidate?: boolean,
    urgent?: boolean,
    sourceMessageId?: string,
    optionsVersion?: number,
    grill?: { why: string, number: number, goal: string }, interviewGoal?: string,
    staffRequest?: StaffRequestPayload, autoOffer?: AutoOfferPayload,
    financeApproval?: FinanceApprovalPayload }
  state: 'open' | 'decided' | 'done' | 'closed'
  choiceIndex?: number
  freeText?: string
  sessionId?: string
  hopCount: number
}

export const LOCAL_BOSS_ID = 'local'
export interface Conversation { id: string, engine: Engine, title: string, specialistId?: string, accountId?: string }

export interface ChatMessage {
  id: string
  sender: 'boss' | 'assistant' | 'system'
  channel: 'feishu' | 'web'
  domain?: Domain
  text: string
  cardId?: string
  createdAt: string
}

export interface Task {
  id: string
  parentId: string | null
  domain: Domain
  issueType: IssueType
  risk: 'normal' | 'redline'
  ownerOpenId: string
  ownerName: string
  stateCard: string
  latestReport: string
  evidenceLinks: string[]
  verifyStatus: ReturnType<typeof verifyEmployeeReport>['verifyStatus']
}

export type CardDeliveryProvider = 'feishu' | 'weixin' | 'web'
export type CardDeliveryState = 'pending' | 'delivered' | 'failed' | 'synced'

export interface CardDelivery {
  id: string
  cardId: string
  cardVersion: number
  provider: CardDeliveryProvider
  accountId: string
  recipientId: string
  remoteMessageId?: string
  wxCode?: number
  deliveryState: CardDeliveryState
  isFailover: boolean
  error: string
  createdAt: string
  updatedAt: string
}

export type StaffMessageKind = 'report' | 'clarify' | 'boss_reply' | 'auto_reply' | 'finance_notice' | 'system'

export interface StaffMessage {
  rowId: number
  id: string
  employeeOpenId: string
  direction: 'in' | 'out'
  kind: StaffMessageKind
  domain: string
  issueType: string
  verifyStatus: string
  risk: 'normal' | 'redline'
  text: string
  evidenceLinks: string[]
  cardId?: string
  createdAt: string
}

export type PersonNameSource = 'manual' | 'feishu_contact' | 'alias' | 'placeholder' | ''

export interface PersonProfile {
  openId: string
  name: string
  nameSource: PersonNameSource
  nameLookupStatus: string
  nameLookupError: string
  nameLookupAt: string | null
}

export function isPlaceholderStaffName(name: string, openId?: string): boolean {
  const clean = (name || '').trim()
  if (!clean) return true
  if (openId && clean === openId) return true
  if (/^ou_[\w-]+$/.test(clean)) return true
  if (/^(?:员工[A-Za-z0-9一二三四五六七八九十]+|未命名员工(?:\s*[·•-]\s*[\w-]+)?|员工\([^)]+\))$/.test(clean)) return true
  return false
}

export interface StaffThreadSummary {
  employeeOpenId: string
  name: string
  nameSource?: PersonNameSource
  nameLookupStatus?: string
  nameLookupError?: string
  lastText: string
  lastDirection: 'in' | 'out'
  lastKind: StaffMessageKind
  lastAt: string
  lastDomain: string
  lastIssueType: string
  lastVerifyStatus: string
  messageCount: number
  reportCount: number
  inProgressCount: number
  unverifiedCount: number
  blockedCount: number
  verifiedCount: number
  openCardsCount: number
}
