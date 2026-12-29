import type { AgentProgressPhase, AgentRunner, CodexAccess, CodexEffort, Engine } from '../codex.ts'
import type { FeishuTransport } from '../feishu.ts'
import { Inbox } from '../inbox.ts'
import { Outbox } from '../outbox.ts'
import { GroupListenBuffer } from '../group-listen.ts'
import type { GroupListenMode } from '../group-listen.ts'
import type { Domain } from '../knowledge.ts'
import { Store } from '../store.ts'
import { InterviewDesk } from '../interview.ts'
import type { ChatMessage, Staff } from '../store.ts'
import { StaffPipeline } from './staff-pipeline.ts'
import { BossDesk } from './boss-desk.ts'
import { CardService } from './cards.ts'
import { DeliveryService } from './delivery.ts'
import { DispatchService } from './dispatch.ts'
import { FinanceService } from './finance.ts'
import { IncomingRouter } from './incoming.ts'
import {
  renderAliasConfirmCard,
  renderBossDispatchProgressCard,
  renderEmployeeDisambiguationCard,
  renderEmployeeDispatchCard,
} from '../dispatch/cards.ts'

export type Channel = ChatMessage['channel']

export interface AppConfig {
  bossSkills?: import('../extensions/boss-skills.ts').BossSkills
  saveSkill?: (input: { name: string, trigger: string, body: string }) => { id: string, name: string, trigger: string, updated: boolean, enabled: boolean }
  conversation?: { id:string, engine:Engine }
  manageSchedules?: (text: string) => Promise<string>
  matchesSchedule?: (text: string) => boolean
  workspaceMcp?: boolean
  getKnownSecrets?: () => string[]
  bossOpenId: string
  whitelist?: Staff[]
  codexAccess?: CodexAccess
  codexEffort?: CodexEffort
  codexCwd?: string
  feishuEngine?: Engine
  feishuGroupMode?: GroupListenMode
  staffEngine?: Engine
  staffEffort?: CodexEffort
  staffTimeoutMs?: number
  financeOpenId?: string
  financeName?: string
  memoryInputLimit?: number
  staffRateLimit?: { max: number, windowMs: number }
  appAccountId?: string
  approvalLinkBase?: string
  clock?: () => number
}

export interface ThinkingState {
  active: true
  turnId?: string
  domain: Domain
  startedAt: number
  stage: string
  steps?: string[]
  phase?: AgentProgressPhase
  completedSteps?: number
  lastActivityAt?: number
}

export class AppContext {
  readonly store: Store
  readonly inbox: Inbox
  readonly outbox: Outbox
  onStateChange?: (reason: string) => void
  readonly runner: AgentRunner
  readonly transport: FeishuTransport
  readonly config: AppConfig
  readonly clock: () => number
  readonly jobs = new Set<Promise<void>>()
  readonly discussions = new Map<string, Promise<void>>()
  readonly processingStaff = new Map<string, number>()
  readonly groupBuffer = new GroupListenBuffer()
  private readonly activeThinkings: ThinkingState[] = []
  thinking: ThinkingState | null = null
  private disposed = false
  get isActive() { return !this.disposed }
  dispose() { this.disposed = true }

  beginThinking(state: ThinkingState) {
    this.activeThinkings.push(state)
    this.thinking = state
    this.onStateChange?.('thinking')
  }

  updateThinking(
    turnId: string,
    stage: string,
    steps?: string[],
    meta?: { phase?: AgentProgressPhase, completedSteps?: number, lastActivityAt?: number },
  ) {
    const target = this.activeThinkings.find(t => t.turnId === turnId)
    if (!target) return
    const nextSteps = steps && steps.length ? steps : undefined
    const sameSteps = JSON.stringify(target.steps ?? []) === JSON.stringify(nextSteps ?? [])
    const nextPhase = meta?.phase ?? target.phase
    const nextCompleted = meta?.completedSteps ?? target.completedSteps
    const nextActivity = meta?.lastActivityAt ?? Date.now()
    const changed = target.stage !== stage || !sameSteps || target.phase !== nextPhase || target.completedSteps !== nextCompleted
    const activityMoved = !target.lastActivityAt || nextActivity - target.lastActivityAt >= 3_000
    if (!changed && !activityMoved) return
    target.stage = stage
    target.steps = nextSteps
    if (nextPhase !== undefined) target.phase = nextPhase
    if (nextCompleted !== undefined) target.completedSteps = nextCompleted
    target.lastActivityAt = nextActivity
    if (this.thinking?.turnId === turnId) this.thinking = { ...target, ...(nextSteps ? { steps: [...nextSteps] } : {}) }
    this.onStateChange?.('thinking')
  }

  endThinking(turnId: string) {
    const idx = this.activeThinkings.findIndex(t => t.turnId === turnId)
    if (idx >= 0) this.activeThinkings.splice(idx, 1)
    this.thinking = this.activeThinkings.at(-1) ?? null
    this.onStateChange?.(this.thinking ? 'thinking' : 'thinking-done')
  }
  readonly interview: InterviewDesk
  readonly dispatch: DispatchService
  get accountId() { return this.config.appAccountId || 'feishu' }
  readonly staff = new StaffPipeline(this)
  readonly boss = new BossDesk(this)
  readonly cards = new CardService(this)
  readonly delivery = new DeliveryService(this)
  readonly finance = new FinanceService(this)
  readonly incoming = new IncomingRouter(this)

  constructor(store: Store, runner: AgentRunner, transport: FeishuTransport, config: AppConfig,
    onStateChange?: (reason: string) => void) {
    this.store = store
    this.runner = runner
    this.transport = transport
    this.config = config
    this.clock = config.clock ?? Date.now
    this.inbox = new Inbox(store.db, this.clock)
    this.outbox = new Outbox(store.db, this.clock)
    this.onStateChange = onStateChange
    this.dispatch = new DispatchService({
      store: this.store,
      outbox: this.outbox,
      clock: this.clock,
      getOwnerOpenId: () => this.config.bossOpenId,
      getAccountId: () => this.accountId,
      getFinanceOpenId: () => this.config.financeOpenId ?? '',
      getFinanceName: () => this.config.financeName ?? '财务',
      isActive: () => this.isActive,
      renderer: {
        renderEmployeeCard: renderEmployeeDispatchCard,
        renderBossProgressCard: renderBossDispatchProgressCard,
        renderAliasConfirmCard,
        renderEmployeeDisambiguationCard,
      },
      deliverOutboxItem: (item, ignoreSchedule) => this.delivery.deliverOutboxItem(item, ignoreSchedule),
      recordStaffInbound: (employeeOpenId, text, opts) => {
        if (!this.isActive || !employeeOpenId || !text.trim()) return
        try {
          this.store.addStaffMessage({
            id: opts?.id,
            employeeOpenId,
            direction: 'in',
            kind: opts?.kind ?? 'report',
            domain: opts?.domain ?? '综合',
            text,
          })
          this.onStateChange?.('staff-message')
        } catch {}
      },
      onStateChange: reason => this.onStateChange?.(reason),
    })
    this.interview = new InterviewDesk({store, runner, config,
      send: (text,channel) => this.boss.reply(channel,text),
      record: (who,text,channel,domain) => { this.boss.record(channel,who,text,domain) },
      post: async (card,channel) => { await this.cards.postCard(card,channel,undefined,0,card.cardId) },
      patch: async (id,card) => { await transport.patchCard(id,card) },
      update: () => this.onStateChange?.('interview')
    })
  }

}
