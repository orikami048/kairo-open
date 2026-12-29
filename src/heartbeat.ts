import { randomBytes } from 'node:crypto'
import type { Store } from './store.ts'

export interface ExternalHeartbeatStatus {
  configured: boolean
  enabled: boolean
  instanceId: string
  target: string
  intervalSec: number
  lastOkAt: number | null
  lastErrorAt: number | null
  lastError: string
  consecutiveFailures: number
}

export interface HeartbeatPingResult {
  ok: boolean
  configured: boolean
  status?: number
  error?: string
  ts: number
}

export interface ExternalHeartbeatOptions {
  store: Store
  fetchImpl?: typeof fetch
  now?: () => number
  timeoutMs?: number
  minIntervalMs?: number
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

export function validateHeartbeatUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (trimmed.length > 512 || /[\s\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error('外部心跳地址格式无效（不能包含空格、换行或控制字符）')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('外部心跳地址不是合法的 URL')
  }
  if (parsed.username || parsed.password) {
    throw new Error('外部心跳地址不能包含内嵌账号密码')
  }
  const isHttps = parsed.protocol === 'https:'
  const isLocalHttp = parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
  if (!isHttps && !isLocalHttp) {
    throw new Error('外部心跳地址仅支持 https://（或本机调试 http://127.0.0.1 / localhost）')
  }
  return parsed.toString()
}

export function maskHeartbeatUrl(raw: string): string {
  if (!raw) return ''
  try {
    const parsed = new URL(raw)
    const hasPath = (parsed.pathname && parsed.pathname !== '/') || !!parsed.search
    return `${parsed.protocol}//${parsed.host}${hasPath ? '/...' : ''}`
  } catch {
    return '***'
  }
}

export function clampHeartbeatIntervalSec(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 60
  return Math.max(30, Math.min(600, Math.round(raw)))
}

export class ExternalHeartbeat {
  private readonly store: Store
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number
  private readonly timeoutMs: number
  private readonly minIntervalMs: number
  private readonly instanceId: string

  private url = ''
  private intervalSec = 60
  private timer: NodeJS.Timeout | undefined
  private inFlight: Promise<HeartbeatPingResult> | undefined

  private lastOkAt: number | null = null
  private lastErrorAt: number | null = null
  private lastError = ''
  private consecutiveFailures = 0
  private stopGen = 0

  constructor(opts: ExternalHeartbeatOptions) {
    this.store = opts.store
    this.fetchImpl = opts.fetchImpl ?? fetch
    this.now = opts.now ?? Date.now
    this.timeoutMs = opts.timeoutMs ?? 8_000
    this.minIntervalMs = opts.minIntervalMs ?? 30_000
    this.instanceId = this.loadOrCreateInstanceId()
  }

  private loadOrCreateInstanceId(): string {
    const existing = this.store.getMeta('instance_id')
    if (existing && /^kairo-[a-f0-9]{16}$/.test(existing)) return existing
    const created = 'kairo-' + randomBytes(8).toString('hex')
    try { this.store.setMeta('instance_id', created) } catch {}
    return created
  }

  configure(rawUrl: string, intervalSec = 60, overrideIntervalMs?: number) {
    const nextUrl = validateHeartbeatUrl(rawUrl)
    const nextSec = clampHeartbeatIntervalSec(intervalSec)
    const changed = nextUrl !== this.url
    this.stop()
    this.url = nextUrl
    this.intervalSec = nextSec
    if (changed) {
      this.lastError = ''
      this.consecutiveFailures = 0
    }
    if (!this.url) return
    const ms = overrideIntervalMs !== undefined
      ? Math.max(20, overrideIntervalMs)
      : Math.max(this.minIntervalMs, nextSec * 1000)
    this.timer = setInterval(() => {
      void this.pingNow()
    }, ms)
    this.timer.unref()
  }

  async pingNow(): Promise<HeartbeatPingResult> {
    const ts = this.now()
    if (!this.url) {
      return { ok: false, configured: false, error: '未配置外部心跳地址', ts }
    }
    if (this.inFlight) return this.inFlight

    // 严格匿名负载：仅含随机实例编号、存活标志与时间戳，绝对不携带任何业务数据、老板 ID 或密钥
    const payload = JSON.stringify({
      instance: this.instanceId,
      alive: true,
      ts,
    })

    const gen = this.stopGen
    const job = (async (): Promise<HeartbeatPingResult> => {
      try {
        const res = await this.fetchImpl(this.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'Kairo-Heartbeat/1.0',
          },
          body: payload,
          redirect: 'error',
          signal: AbortSignal.timeout(this.timeoutMs),
        })
        try {
          if (res.ok) {
            if (gen === this.stopGen) {
              this.lastOkAt = ts
              this.lastError = ''
              this.consecutiveFailures = 0
            }
            return { ok: true, configured: true, status: res.status, ts }
          }
          const reason = `心跳接口返回 HTTP ${res.status}`
          if (gen === this.stopGen) {
            this.lastErrorAt = ts
            this.lastError = reason
            this.consecutiveFailures++
          }
          return { ok: false, configured: true, status: res.status, error: reason, ts }
        } finally {
          await res.body?.cancel().catch(() => {})
        }
      } catch (err) {
        const name = err instanceof Error ? err.name : ''
        const reason = name === 'TimeoutError' || name === 'AbortError'
          ? `心跳请求超时（>${Math.round(this.timeoutMs / 1000)}秒）`
          : '外部心跳请求失败，请检查本机网络与探针地址'
        if (gen === this.stopGen) {
          this.lastErrorAt = ts
          this.lastError = reason
          this.consecutiveFailures++
        }
        return { ok: false, configured: true, error: reason, ts }
      }
    })().finally(() => {
      if (this.inFlight === job) this.inFlight = undefined
    })

    this.inFlight = job
    return job
  }

  status(): ExternalHeartbeatStatus {
    return {
      configured: !!this.url,
      enabled: !!this.url && !!this.timer,
      instanceId: this.instanceId,
      target: maskHeartbeatUrl(this.url),
      intervalSec: this.intervalSec,
      lastOkAt: this.lastOkAt,
      lastErrorAt: this.lastErrorAt,
      lastError: this.lastError,
      consecutiveFailures: this.consecutiveFailures,
    }
  }

  stop() {
    this.stopGen++
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    this.inFlight = undefined
  }
}
