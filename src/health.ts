import { statSync, statfsSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'

export type ConnectionState = 'offline' | 'connecting' | 'online'
export type HealthLevel = 'healthy' | 'degraded' | 'unavailable'

export interface ChannelHealth {
  desired: boolean
  connection: ConnectionState
  health: HealthLevel
  lastInboundAt?: number
  lastTransportSuccessAt?: number
  lastOutboundSuccessAt?: number
  lastPollTimeoutAt?: number
  consecutiveFailures: number
  consecutiveTimeouts: number
  nextRetryAt?: number
  lastError?: string
  generation: number
}

export interface HealthSnapshot {
  ts: number
  feishuWs: ChannelHealth
  feishuHttp: {
    health: HealthLevel
    lastOutboundSuccessAt?: number
    consecutiveFailures: number
    lastError?: string
  }
  weixin: ChannelHealth
  sqlite: {
    ok: boolean
    busyTimeoutMs: number
    journalMode: string
    dbSizeBytes?: number
    freeDiskBytes?: number
    error?: string
  }
  process: {
    pid: number
    uptimeSec: number
    rssMb: number
    lastWakeAt?: number
    wakeCount: number
  }
}

export const RECONNECT_BACKOFF_MS = [2_000, 5_000, 10_000, 20_000, 40_000, 60_000]

export function computeBackoffMs(attempt: number, jitterRatio = 0.2, rng: () => number = Math.random): number {
  const idx = Math.min(RECONNECT_BACKOFF_MS.length - 1, Math.max(0, attempt))
  const base = RECONNECT_BACKOFF_MS[idx]
  if (jitterRatio <= 0) return base
  const factor = 1 + (rng() * 2 - 1) * jitterRatio
  return Math.max(500, Math.round(base * factor))
}

export function isFatalFeishuAuthError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? '')
  return /(?:99991663|99991661|10003|10014|20003|app_id|app_secret|invalid\s+credential|clientassertionerror|unauthorized|forbidden|401|403)/i.test(msg)
}

export class SleepWakeWatcher {
  private readonly intervalMs: number
  private readonly jumpThresholdMs: number
  private readonly now: () => number
  private readonly onWake: (gapMs: number) => void
  private lastTickAt: number
  private timer?: NodeJS.Timeout

  constructor(opts: {
    intervalMs?: number
    jumpThresholdMs?: number
    now?: () => number
    onWake: (gapMs: number) => void
  }) {
    this.intervalMs = opts.intervalMs ?? 10_000
    this.jumpThresholdMs = opts.jumpThresholdMs ?? 30_000
    this.now = opts.now ?? Date.now
    this.onWake = opts.onWake
    this.lastTickAt = this.now()
  }

  start() {
    if (this.timer) return
    this.lastTickAt = this.now()
    this.timer = setInterval(() => this.check(), this.intervalMs)
    this.timer.unref()
  }

  check(): number {
    const current = this.now()
    const gap = current - this.lastTickAt - this.intervalMs
    this.lastTickAt = current
    if (gap >= this.jumpThresholdMs) {
      this.onWake(gap)
      return gap
    }
    return 0
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }
}

export class HealthRegistry {
  private readonly now: () => number
  private readonly startedAt: number
  private lastWakeAt?: number
  private wakeCount = 0

  readonly feishuWs: ChannelHealth = {
    desired: false,
    connection: 'offline',
    health: 'unavailable',
    consecutiveFailures: 0,
    consecutiveTimeouts: 0,
    generation: 0,
  }

  readonly feishuHttp = {
    health: 'healthy' as HealthLevel,
    lastOutboundSuccessAt: undefined as number | undefined,
    consecutiveFailures: 0,
    lastError: undefined as string | undefined,
  }

  readonly weixin: ChannelHealth = {
    desired: false,
    connection: 'offline',
    health: 'unavailable',
    consecutiveFailures: 0,
    consecutiveTimeouts: 0,
    generation: 0,
  }

  constructor(clock: () => number = Date.now) {
    this.now = clock
    this.startedAt = clock()
  }

  recordWake() {
    this.lastWakeAt = this.now()
    this.wakeCount++
  }

  setFeishuDesired(desired: boolean, generation?: number) {
    this.feishuWs.desired = desired
    if (generation !== undefined) this.feishuWs.generation = generation
    if (!desired) {
      this.feishuWs.connection = 'offline'
      this.feishuWs.health = 'unavailable'
      this.feishuWs.nextRetryAt = undefined
    }
  }

  recordFeishuWs(state: 'offline' | 'connecting' | 'online', detail?: { error?: string, nextRetryAt?: number }) {
    const ts = this.now()
    this.feishuWs.connection = state
    this.feishuWs.nextRetryAt = detail?.nextRetryAt
    if (state === 'online') {
      this.feishuWs.health = 'healthy'
      this.feishuWs.lastTransportSuccessAt = ts
      this.feishuWs.consecutiveFailures = 0
      this.feishuWs.lastError = undefined
    } else if (state === 'connecting') {
      this.feishuWs.health = 'degraded'
      if (detail?.error) this.feishuWs.lastError = detail.error
    } else {
      this.feishuWs.health = 'unavailable'
      if (detail?.error) {
        this.feishuWs.consecutiveFailures++
        this.feishuWs.lastError = detail.error
      }
    }
  }

  recordFeishuInbound() {
    const ts = this.now()
    this.feishuWs.lastInboundAt = ts
    this.feishuWs.lastTransportSuccessAt = ts
    if (this.feishuWs.connection === 'online') this.feishuWs.health = 'healthy'
  }

  recordFeishuHttp(ok: boolean, error?: string) {
    if (ok) {
      this.feishuHttp.lastOutboundSuccessAt = this.now()
      this.feishuHttp.consecutiveFailures = 0
      this.feishuHttp.health = 'healthy'
      this.feishuHttp.lastError = undefined
    } else {
      this.feishuHttp.consecutiveFailures++
      this.feishuHttp.lastError = error
      this.feishuHttp.health = this.feishuHttp.consecutiveFailures >= 3 ? 'unavailable' : 'degraded'
    }
  }

  updateWeixin(patch: Partial<ChannelHealth>) {
    Object.assign(this.weixin, patch)
  }

  checkSqlite(db: DatabaseSync, dbPath?: string) {
    try {
      const probe = db.prepare('SELECT 1 ok').get() as { ok?: number } | undefined
      const busy = db.prepare('PRAGMA busy_timeout').get() as { timeout?: number } | undefined
      const journal = db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined
      let dbSizeBytes: number | undefined
      let freeDiskBytes: number | undefined
      if (dbPath && dbPath !== ':memory:') {
        try { dbSizeBytes = statSync(dbPath).size } catch {}
        try {
          const fsStat = statfsSync(dbPath)
          freeDiskBytes = Number(fsStat.bavail) * Number(fsStat.bsize)
        } catch {}
      }
      return {
        ok: probe?.ok === 1,
        busyTimeoutMs: Number(busy?.timeout ?? 0),
        journalMode: String(journal?.journal_mode ?? ''),
        dbSizeBytes,
        freeDiskBytes,
      }
    } catch (error) {
      return {
        ok: false,
        busyTimeoutMs: 0,
        journalMode: '',
        error: error instanceof Error ? error.message : '数据库不可用',
      }
    }
  }

  snapshot(db: DatabaseSync, dbPath?: string): HealthSnapshot {
    const ts = this.now()
    const mem = process.memoryUsage()
    return {
      ts,
      feishuWs: { ...this.feishuWs },
      feishuHttp: { ...this.feishuHttp },
      weixin: { ...this.weixin },
      sqlite: this.checkSqlite(db, dbPath),
      process: {
        pid: process.pid,
        uptimeSec: Math.max(0, Math.floor((ts - this.startedAt) / 1000)),
        rssMb: Math.round((mem.rss / (1024 * 1024)) * 10) / 10,
        lastWakeAt: this.lastWakeAt,
        wakeCount: this.wakeCount,
      },
    }
  }
}
