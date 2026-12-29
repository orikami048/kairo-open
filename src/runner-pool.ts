import { resolve } from 'node:path'
import type { AgentRunner, AgentTurnRequest, AgentTurnResult, CodexAccess, Engine, TimeoutPolicy } from './codex.ts'
import { ENGINES, resolveTimeoutPolicy } from './codex.ts'

export type TaskPriority = 'urgent' | 'normal' | 'schedule'
export type BreakerState = 'closed' | 'open' | 'half_open'
export type RunnerErrorKind = 'network' | 'auth' | 'quota' | 'other'

export interface EngineBreakerSnapshot {
  state: BreakerState
  consecutiveFailures: number
  authFailed: boolean
  lastSuccessAt?: number
  lastFailureAt?: number
  cooldownUntil?: number
  lastError?: string
}

export interface RunnerPoolSnapshot {
  activeGlobal: number
  activeWrite: number
  activeUrgent: number
  activeSchedule: number
  queued: number
  maxGlobal: number
  engines: Record<Engine, EngineBreakerSnapshot>
}

export interface RunnerPoolOptions {
  getRunner: () => AgentRunner
  maxGlobal?: number
  maxWrite?: number
  maxSchedule?: number
  maxUrgent?: number
  maxQueue?: number
  failureThreshold?: number
  cooldownMs?: number
  defaultTimeoutMs?: number | (() => number)
  defaultTimeoutPolicy?: (access: CodexAccess) => TimeoutPolicy
  now?: () => number
}

const PRIORITY_RANK: Record<TaskPriority, number> = {
  urgent: 0,
  normal: 1,
  schedule: 2,
}

const ENGINE_LABELS: Record<Engine, string> = {
  default: 'Codex',
  agy: 'AGY',
  workbuddy: 'WorkBuddy',
  dsh: 'DeepSeek',
}

export function classifyRunnerError(error?: string): RunnerErrorKind {
  const text = error || ''
  if (/需要登录|未登录|unauthorized|401|authentication required|please use \/login|signed\s*out|invalid.?api.?key|DEEPSEEK_API_KEY|not signed in/i.test(text)) {
    return 'auth'
  }
  if (/quota|rate.?limit|429|额度|限流|too many requests/i.test(text)) {
    return 'quota'
  }
  if (/超时|timeout|etimedout|econnrefused|econnreset|enotfound|eai_again|socket|network|502|503|504|连接|unreachable|fetch failed|未完成/i.test(text)) {
    return 'network'
  }
  return 'other'
}

interface BreakerInternal {
  state: BreakerState
  consecutiveFailures: number
  authFailed: boolean
  halfOpenInFlight: boolean
  lastSuccessAt?: number
  lastFailureAt?: number
  cooldownUntil?: number
  lastError?: string
}

interface QueuedTask {
  req: AgentTurnRequest
  engine: Engine
  priority: TaskPriority
  isWrite: boolean
  normCwd: string
  sessionId?: string
  sessionKey?: string
  policy: TimeoutPolicy
  minRemainingMs: number
  deadlineAt: number
  enqueuedAt: number
  resolve: (result: AgentTurnResult) => void
}

export class RunnerPool implements AgentRunner {
  private readonly getRunner: () => AgentRunner
  private readonly maxGlobal: number
  private readonly maxWrite: number
  private readonly maxSchedule: number
  private readonly maxUrgent: number
  private readonly maxQueue: number
  private readonly failureThreshold: number
  private readonly cooldownMs: number
  private readonly resolvePolicy: (req: AgentTurnRequest) => TimeoutPolicy
  private readonly now: () => number
  private expiryTimer?: NodeJS.Timeout

  private activeGlobal = 0
  private activeWrite = 0
  private activeUrgent = 0
  private activeSchedule = 0
  private readonly activeWriteCwds = new Set<string>()
  private readonly activeSessions = new Set<string>()
  private readonly activeSessionKeys = new Set<string>()
  private readonly queue: QueuedTask[] = []

  private readonly breakers: Record<Engine, BreakerInternal> = {
    default: { state: 'closed', consecutiveFailures: 0, authFailed: false, halfOpenInFlight: false },
    agy: { state: 'closed', consecutiveFailures: 0, authFailed: false, halfOpenInFlight: false },
    workbuddy: { state: 'closed', consecutiveFailures: 0, authFailed: false, halfOpenInFlight: false },
    dsh: { state: 'closed', consecutiveFailures: 0, authFailed: false, halfOpenInFlight: false },
  }

  constructor(options: RunnerPoolOptions) {
    this.getRunner = options.getRunner
    this.maxGlobal = Math.max(1, options.maxGlobal ?? 2)
    this.maxWrite = Math.max(1, options.maxWrite ?? 1)
    this.maxSchedule = Math.max(1, options.maxSchedule ?? 1)
    this.maxUrgent = Math.max(1, options.maxUrgent ?? 1)
    this.maxQueue = Math.max(1, options.maxQueue ?? 50)
    this.failureThreshold = Math.max(1, options.failureThreshold ?? 3)
    this.cooldownMs = Math.max(1_000, options.cooldownMs ?? 60_000)
    const timeoutOpt = options.defaultTimeoutMs
    const policyOpt = options.defaultTimeoutPolicy
    this.resolvePolicy = (req: AgentTurnRequest) => {
      const access = (req.engine ?? 'default') === 'default' ? req.access : 'read'
      if (req.timeoutMs !== undefined) {
        return resolveTimeoutPolicy({
          access,
          explicitRequestTimeoutMs: req.timeoutMs,
          explicitIdleTimeoutMs: req.idleTimeoutMs,
          explicitToolIdleTimeoutMs: req.toolIdleTimeoutMs,
          explicitMaxWallMs: req.maxWallMs,
        })
      }
      if (policyOpt) {
        const base = policyOpt(access)
        return {
          ...base,
          idleMs: req.idleTimeoutMs ?? base.idleMs,
          toolIdleMs: req.toolIdleTimeoutMs ?? base.toolIdleMs,
          maxWallMs: req.maxWallMs ?? base.maxWallMs,
        }
      }
      if (timeoutOpt !== undefined) {
        const t = Math.max(1, typeof timeoutOpt === 'function' ? timeoutOpt() : timeoutOpt)
        return resolveTimeoutPolicy({
          access,
          runnerTimeoutMs: t,
          explicitIdleTimeoutMs: req.idleTimeoutMs,
          explicitToolIdleTimeoutMs: req.toolIdleTimeoutMs,
          explicitMaxWallMs: req.maxWallMs,
        })
      }
      return resolveTimeoutPolicy({
        access,
        explicitIdleTimeoutMs: req.idleTimeoutMs,
        explicitToolIdleTimeoutMs: req.toolIdleTimeoutMs,
        explicitMaxWallMs: req.maxWallMs,
      })
    }
    this.now = options.now ?? Date.now
  }

  check(engine?: Engine) {
    const r = this.getRunner()
    return r.check ? r.check(engine) : Promise.resolve({ ok: true, detail: '已就绪' })
  }

  loginAgy() {
    const r = this.getRunner() as AgentRunner & { loginAgy?: () => Promise<{ ok: boolean, account?: string, detail: string }> }
    if (!r.loginAgy) return Promise.resolve({ ok: false, account: 'unknown', detail: '当前执行器不支持登录' })
    return r.loginAgy()
  }

  resetBreaker(engine?: Engine) {
    const list: readonly Engine[] = engine ? [engine] : ENGINES
    for (const e of list) {
      this.breakers[e] = { state: 'closed', consecutiveFailures: 0, authFailed: false, halfOpenInFlight: false }
    }
  }

  snapshot(): RunnerPoolSnapshot {
    const ts = this.now()
    this.purgeExpired(ts)
    const engines = {} as Record<Engine, EngineBreakerSnapshot>
    for (const e of ENGINES) {
      const b = this.breakers[e]
      const state: BreakerState = b.state === 'open' && b.cooldownUntil !== undefined && ts >= b.cooldownUntil
        ? 'half_open' : b.state
      engines[e] = {
        state,
        consecutiveFailures: b.consecutiveFailures,
        authFailed: b.authFailed,
        lastSuccessAt: b.lastSuccessAt,
        lastFailureAt: b.lastFailureAt,
        cooldownUntil: b.cooldownUntil,
        lastError: b.lastError,
      }
    }
    return {
      activeGlobal: this.activeGlobal,
      activeWrite: this.activeWrite,
      activeUrgent: this.activeUrgent,
      activeSchedule: this.activeSchedule,
      queued: this.queue.length,
      maxGlobal: this.maxGlobal,
      engines,
    }
  }

  run(req: AgentTurnRequest): Promise<AgentTurnResult> {
    const canceled = { ok: false, text: '', error: '已取消' }
    if (req.signal?.aborted) return Promise.resolve(canceled)
    const engine: Engine = req.engine ?? 'default'
    const breaker = this.breakers[engine]
    const ts = this.now()

    // 按引擎独立熔断：绝不静默切换引擎以防私密上下文外泄
    if (breaker.state === 'open') {
      if (breaker.cooldownUntil !== undefined && ts < breaker.cooldownUntil) {
        const remSec = Math.max(1, Math.ceil((breaker.cooldownUntil - ts) / 1000))
        return Promise.resolve({
          ok: false,
          text: '',
          error: `${ENGINE_LABELS[engine]} 当前处于网络熔断冷却中（约 ${remSec}s 后自动探测），请稍后重试`,
        })
      }
      breaker.state = 'half_open'
      breaker.halfOpenInFlight = false
    }

    if (breaker.state === 'half_open' && breaker.halfOpenInFlight) {
      return Promise.resolve({
        ok: false,
        text: '',
        error: `${ENGINE_LABELS[engine]} 正在探测恢复中，请稍候再试`,
      })
    }

    const priority: TaskPriority = req.priority ?? 'normal'
    this.purgeExpired(ts)
    if (this.queue.length >= this.maxQueue) {
      return Promise.resolve({ ok: false, text: '', error: 'AI 调度队列已满，请稍后重试' })
    }

    const isWrite = engine === 'default' && (req.access === 'edit' || req.access === 'full')
    const normCwd = resolve(req.cwd || '.').toLowerCase()
    const policy = this.resolvePolicy(req)
    const minRemainingMs = Math.min(100, Math.floor(policy.queueMs / 4))

    return new Promise<AgentTurnResult>(resolveTask => {
      const cancelQueued = () => {
        const index = this.queue.indexOf(task)
        if (index < 0) return
        this.queue.splice(index, 1)
        this.scheduleExpirySweep()
        task.resolve({ ...canceled, failureKind: 'cancelled' })
      }
      const task: QueuedTask = {
        req,
        engine,
        priority,
        isWrite,
        normCwd,
        sessionId: req.resumeSessionId || undefined,
        sessionKey: req.sessionKey || undefined,
        policy,
        minRemainingMs,
        deadlineAt: ts + policy.queueMs,
        enqueuedAt: ts,
        resolve: result => {
          req.signal?.removeEventListener('abort', cancelQueued)
          resolveTask(result)
        },
      }
      req.signal?.addEventListener('abort', cancelQueued, { once: true })
      // 按优先级插入队列（同优先级保持 FIFO）
      const insertAt = this.queue.findIndex(item => PRIORITY_RANK[item.priority] > PRIORITY_RANK[priority])
      if (insertAt < 0) this.queue.push(task)
      else this.queue.splice(insertAt, 0, task)
      this.pump(ts)
      if (this.queue.includes(task)) {
        try {
          req.onProgress?.({ phase: 'queued', completedSteps: 0, at: ts, summary: '前方任务执行中，已进入排队…' })
        } catch {}
      }
    })
  }

  private canStart(task: QueuedTask): boolean {
    if (this.activeGlobal >= this.maxGlobal) return false
    if (task.isWrite && (this.activeWrite >= this.maxWrite || this.activeWriteCwds.has(task.normCwd))) return false
    if (task.priority === 'schedule' && this.activeSchedule >= this.maxSchedule) return false
    if (task.priority === 'urgent' && this.activeUrgent >= this.maxUrgent) return false
    if (task.sessionId && this.activeSessions.has(task.sessionId)) return false
    if (task.sessionKey && this.activeSessionKeys.has(task.sessionKey)) return false
    const breaker = this.breakers[task.engine]
    if (breaker.state === 'half_open' && breaker.halfOpenInFlight) return false
    return true
  }

  private purgeExpired(ts = this.now()): number {
    let dropped = 0
    for (let i = this.queue.length - 1; i >= 0; i--) {
      if (this.queue[i].deadlineAt - ts <= this.queue[i].minRemainingMs) {
        const [expired] = this.queue.splice(i, 1)
        expired.resolve({ ok: false, text: '', error: '排队等待超时，请稍后重试', failureKind: 'queue_timeout' })
        dropped++
      }
    }
    this.scheduleExpirySweep(ts)
    return dropped
  }

  private scheduleExpirySweep(ts = this.now()) {
    if (this.expiryTimer) {
      clearTimeout(this.expiryTimer)
      this.expiryTimer = undefined
    }
    if (!this.queue.length) return
    let earliest = Infinity
    for (const item of this.queue) {
      if (item.deadlineAt < earliest) earliest = item.deadlineAt
    }
    if (!Number.isFinite(earliest)) return
    const waitMs = Math.max(10, Math.min(60_000, earliest - ts - 50))
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = undefined
      this.purgeExpired()
      this.pump()
    }, waitMs)
    this.expiryTimer.unref()
  }

  private pump(launchNow?: number) {
    this.purgeExpired(launchNow)
    while (this.activeGlobal < this.maxGlobal && this.queue.length > 0) {
      const ts = launchNow ?? this.now()
      const dropped = this.purgeExpired(ts)
      if (dropped && !this.queue.length) break

      const nextIdx = this.queue.findIndex(task => this.canStart(task))
      if (nextIdx < 0) break
      const [task] = this.queue.splice(nextIdx, 1)
      this.launch(task, ts)
    }
    this.scheduleExpirySweep(launchNow)
  }

  private launch(task: QueuedTask, nowTs?: number) {
    const ts = nowTs ?? this.now()
    const remainingMs = task.deadlineAt - ts
    if (remainingMs <= task.minRemainingMs) {
      task.resolve({ ok: false, text: '', error: '排队等待超时，请稍后重试', failureKind: 'queue_timeout' })
      return
    }

    const breaker = this.breakers[task.engine]
    if (breaker.state === 'open') {
      if (breaker.cooldownUntil !== undefined && ts < breaker.cooldownUntil) {
        const remSec = Math.max(1, Math.ceil((breaker.cooldownUntil - ts) / 1000))
        task.resolve({
          ok: false,
          text: '',
          error: `${ENGINE_LABELS[task.engine]} 当前处于网络熔断冷却中（约 ${remSec}s 后自动探测），请稍后重试`,
        })
        return
      }
      breaker.state = 'half_open'
      breaker.halfOpenInFlight = false
    }

    const isProbe = breaker.state === 'half_open'
    if (isProbe) breaker.halfOpenInFlight = true

    this.activeGlobal++
    if (task.isWrite) {
      this.activeWrite++
      this.activeWriteCwds.add(task.normCwd)
    }
    if (task.priority === 'schedule') this.activeSchedule++
    if (task.priority === 'urgent') this.activeUrgent++
    if (task.sessionId) this.activeSessions.add(task.sessionId)
    if (task.sessionKey) this.activeSessionKeys.add(task.sessionKey)

    const scopedReq: AgentTurnRequest = task.policy.sharedBudget
      ? {
          ...task.req,
          timeoutMs: remainingMs,
          idleTimeoutMs: task.req.idleTimeoutMs !== undefined ? Math.min(task.req.idleTimeoutMs, remainingMs) : undefined,
          toolIdleTimeoutMs: task.req.toolIdleTimeoutMs !== undefined ? Math.min(task.req.toolIdleTimeoutMs, remainingMs) : undefined,
          maxWallMs: Math.min(task.policy.maxWallMs, remainingMs),
        }
      : {
          ...task.req,
          idleTimeoutMs: task.policy.idleMs,
          toolIdleTimeoutMs: task.policy.toolIdleMs,
          maxWallMs: task.policy.maxWallMs,
        }
    let exec: Promise<AgentTurnResult>
    try {
      const runner = this.getRunner() as AgentRunner & {
        executeDirect?: (req: AgentTurnRequest) => Promise<AgentTurnResult>
      }
      exec = Promise.resolve(runner.executeDirect ? runner.executeDirect(scopedReq) : runner.run(scopedReq))
    } catch (error) {
      exec = Promise.reject(error)
    }

    exec
      .catch((error: unknown): AgentTurnResult => ({
        ok: false,
        text: '',
        error: error instanceof Error ? error.message : String(error),
      }))
      .then(result => {
        try {
          // 业务主动设定的短时限只触发当前任务的兜底。连接错误及正常执行超时仍参与熔断。
          const localTimeout = task.req.timeoutIsFallback && !result.ok && result.error === '执行超时'
          if (!localTimeout && !task.req.signal?.aborted) this.recordOutcome(task.engine, result, isProbe)
        } finally {
          this.activeGlobal--
          if (task.isWrite) {
            this.activeWrite--
            this.activeWriteCwds.delete(task.normCwd)
          }
          if (task.priority === 'schedule') this.activeSchedule--
          if (task.priority === 'urgent') this.activeUrgent--
          if (task.sessionId) this.activeSessions.delete(task.sessionId)
          if (task.sessionKey) this.activeSessionKeys.delete(task.sessionKey)
          if (isProbe) breaker.halfOpenInFlight = false
          this.pump()
          task.resolve(result)
        }
      })
  }

  private recordOutcome(engine: Engine, result: AgentTurnResult, isProbe: boolean) {
    const breaker = this.breakers[engine]
    const ts = this.now()
    if (result.ok) {
      breaker.state = 'closed'
      breaker.consecutiveFailures = 0
      breaker.authFailed = false
      breaker.cooldownUntil = undefined
      breaker.lastError = undefined
      breaker.lastSuccessAt = ts
      return
    }
    breaker.lastFailureAt = ts
    breaker.lastError = result.error || '执行失败'
    if (result.failureKind) {
      if (result.failureKind === 'auth') {
        breaker.authFailed = true
        if (isProbe) breaker.state = 'closed'
        return
      }
      if (result.failureKind === 'network') {
        breaker.consecutiveFailures++
        if (isProbe || breaker.consecutiveFailures >= this.failureThreshold) {
          breaker.state = 'open'
          breaker.cooldownUntil = ts + this.cooldownMs
        }
        return
      }
      // 写任务达到墙钟/空闲上限、排队超时或主动取消均不误触网络熔断；半开探测失败也不误报恢复
      if (isProbe) {
        breaker.state = 'open'
        breaker.cooldownUntil = ts + this.cooldownMs
      }
      return
    }
    const kind = classifyRunnerError(result.error)
    if (kind === 'auth') {
      breaker.authFailed = true
      if (isProbe) breaker.state = 'closed'
      return
    }
    if (kind === 'network') {
      breaker.consecutiveFailures++
      if (isProbe || breaker.consecutiveFailures >= this.failureThreshold) {
        breaker.state = 'open'
        breaker.cooldownUntil = ts + this.cooldownMs
      }
      return
    }
    if (isProbe) breaker.state = 'closed'
  }
}
