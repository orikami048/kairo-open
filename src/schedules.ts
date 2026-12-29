import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

export interface ScheduleInput {
  title: string
  prompt: string
  kind: 'once' | 'daily' | 'weekdays' | 'weekly'
  time: string
  date?: string
  weekday?: number
  enabled?: boolean
}

export interface Schedule extends ScheduleInput {
  id: string
  enabled: boolean
  nextRunAt: string | null
  running: boolean
  lastRunAt: string | null
  lastStatus: 'success' | 'failed' | null
  lastResult: string | null
}

export interface ScheduleRun {
  runId: string
  scheduleId: string
  owner: string
  planVersion: number
  scheduledAt: string
  state: 'running' | 'succeeded' | 'failed' | 'missed'
  startedAt: string | null
  finishedAt: string | null
  result: string | null
}

export interface ScheduleLatenessPolicy {
  onceMaxLateMs?: number
  recurringMaxLateMs?: number
}

export class ScheduleError extends Error {
  override name = 'ScheduleError'
}

const offset = 8 * 3600000
const lease = 30 * 60000
const schema = `
CREATE TABLE IF NOT EXISTS schedules (
  id TEXT PRIMARY KEY, owner TEXT NOT NULL, config TEXT NOT NULL,
  enabled INTEGER NOT NULL, next_run_at INTEGER, plan_version INTEGER NOT NULL DEFAULT 0,
  run_token TEXT, claimed_at INTEGER, last_run_at INTEGER, last_status TEXT, last_result TEXT
);
CREATE INDEX IF NOT EXISTS schedules_due ON schedules(owner,enabled,next_run_at);
CREATE TABLE IF NOT EXISTS schedule_runs (
  run_id TEXT PRIMARY KEY,
  schedule_id TEXT NOT NULL,
  owner TEXT NOT NULL,
  plan_version INTEGER NOT NULL,
  scheduled_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('running','succeeded','failed','missed')),
  started_at INTEGER,
  finished_at INTEGER,
  result TEXT,
  UNIQUE(schedule_id, plan_version, scheduled_at)
);
CREATE INDEX IF NOT EXISTS schedule_runs_by_job ON schedule_runs(owner, schedule_id, scheduled_at DESC);
`

type Row = {
  id: string, config: string, enabled: number, next_run_at: number | null, plan_version: number,
  claimed_at: number | null, last_run_at: number | null, last_status: Schedule['lastStatus'], last_result: string | null
}

function decode(row: Row, now: number): Schedule {
  const config: ScheduleInput = JSON.parse(row.config)
  return {
    ...config, id: row.id, enabled: !!row.enabled,
    nextRunAt: row.next_run_at === null ? null : new Date(row.next_run_at).toISOString(),
    running: row.claimed_at !== null && row.claimed_at > now - lease,
    lastRunAt: row.last_run_at === null ? null : new Date(row.last_run_at).toISOString(),
    lastStatus: row.last_status, lastResult: row.last_result,
  }
}

function validText(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && !value.includes('\0') && value.isWellFormed()
}

function checkOwner(owner: string) {
  if (!validText(owner)) throw new ScheduleError('缺少有效的任务所有者')
}

const keys = new Set(['title', 'prompt', 'kind', 'time', 'date', 'weekday', 'enabled'])

function fields(input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(input)))
    throw new ScheduleError('任务参数必须是对象')
  const result: Record<string, unknown> = Object.create(null)
  for (const key of Reflect.ownKeys(input)) {
    const field = Object.getOwnPropertyDescriptor(input, key)
    if (typeof key !== 'string' || !keys.has(key) || !field?.enumerable || field.value === undefined)
      throw new ScheduleError('任务字段无效')
    result[key] = field.value
  }
  if (!Object.keys(result).length) throw new ScheduleError('任务参数不能为空')
  return result
}

function validate(input: Record<string, unknown>, old?: Schedule) {
  const { title = old?.title, prompt = old?.prompt, kind = old?.kind, time = old?.time,
    enabled = old?.enabled ?? true } = input
  if (!validText(title) || title.length > 80) throw new ScheduleError('标题须为 1 至 80 个字符')
  if (!validText(prompt) || prompt.length > 4000) throw new ScheduleError('提示词须为 1 至 4000 个字符')
  if (kind !== 'once' && kind !== 'daily' && kind !== 'weekdays' && kind !== 'weekly')
    throw new ScheduleError('重复方式无效')
  if (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time))
    throw new ScheduleError('时间须为 HH:mm')
  if (typeof enabled !== 'boolean') throw new ScheduleError('启用状态须为布尔值')
  if ((kind !== 'once' && 'date' in input) || (kind !== 'weekly' && 'weekday' in input))
    throw new ScheduleError('日期或星期与重复方式不匹配')

  const config: ScheduleInput = { title: title.trim(), prompt: prompt.trim(), kind, time }
  if (kind === 'once') {
    const date = 'date' in input ? input.date : old?.date
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith('0000') ||
        !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date)
      throw new ScheduleError('日期须为有效的 YYYY-MM-DD')
    config.date = date
  }
  if (kind === 'weekly') {
    const weekday = 'weekday' in input ? input.weekday : old?.weekday
    if (typeof weekday !== 'number' || !Number.isInteger(weekday) || weekday < 1 || weekday > 7)
      throw new ScheduleError('星期须为 1 至 7 的整数')
    config.weekday = weekday
  }
  return { config, enabled }
}

// 在平移后的 UTC 日历上计算新加坡当地时间，包含起点，不依赖宿主时区。
function nextRun(config: ScheduleInput, from: number): number {
  if (config.kind === 'once') {
    const at = Date.parse(`${config.date}T${config.time}:00+08:00`)
    if (at < from) throw new ScheduleError('单次任务时间已过，请重新选择')
    return at
  }
  const local = new Date(from + offset)
  const [hour, minute] = config.time.split(':').map(Number)
  local.setUTCHours(hour, minute, 0, 0)
  for (let day = 0; day <= 7; day++) {
    const weekday = local.getUTCDay() || 7
    const at = local.getTime() - offset
    if (at >= from && (config.kind === 'daily' || (config.kind === 'weekdays' && weekday <= 5) ||
        (config.kind === 'weekly' && weekday === config.weekday))) return at
    local.setUTCDate(local.getUTCDate() + 1)
  }
  throw new ScheduleError('无法计算下次执行时间')
}

function failure(error: unknown) {
  const message = error instanceof Error ? error.message : error
  return typeof message === 'string' && message.trim()
    ? message.trim().split(/[\r\n]/, 1)[0].slice(0, 240) : '任务执行失败'
}

export class Schedules {
  private readonly db: DatabaseSync
  private readonly now: () => number
  private readonly lateness?: ScheduleLatenessPolicy

  constructor(db: DatabaseSync, clock: () => number | Date = Date.now, lateness?: ScheduleLatenessPolicy) {
    this.db = db
    this.now = () => Number(clock())
    this.lateness = lateness
    this.write(() => db.exec(schema))
  }

  // 仅在本模块同步写入期间为默认连接短暂等待写锁，不更改共享连接的长期设置。
  private write<T>(action: () => T): T {
    if (this.db.prepare('PRAGMA busy_timeout').get()?.timeout !== 0) return action()
    this.db.exec('PRAGMA busy_timeout=1000')
    try {
      return action()
    } finally {
      this.db.exec('PRAGMA busy_timeout=0')
    }
  }

  list(owner: string): Schedule[] {
    checkOwner(owner)
    const now = this.now()
    return this.db.prepare(`SELECT * FROM schedules WHERE owner=?
      ORDER BY enabled DESC,next_run_at,rowid`).all(owner).map(row => decode(row as Row, now))
  }

  create(owner: string, input: unknown): Schedule {
    checkOwner(owner)
    const { config, enabled } = validate(fields(input))
    const now = this.now()
    const next = enabled ? nextRun(config, now) : null
    const row = this.write(() => this.db.prepare(`INSERT INTO schedules(id,owner,config,enabled,next_run_at)
      VALUES (?,?,?,?,?) RETURNING *`).get(randomUUID(), owner, JSON.stringify(config), Number(enabled), next))
    return decode(row as Row, now)
  }

  update(owner: string, id: string, patch: unknown): Schedule {
    checkOwner(owner)
    if (!validText(id)) throw new ScheduleError('任务不存在')
    const changes = fields(patch)
    this.write(() => this.db.exec('BEGIN IMMEDIATE'))
    try {
      const row = this.db.prepare('SELECT * FROM schedules WHERE owner=? AND id=?').get(owner, id) as Row | undefined
      if (!row) throw new ScheduleError('任务不存在')
      const now = this.now()
      const old = decode(row, now)
      const { config, enabled } = validate(changes, old)
      // 只改文案要保留待补跑的时间。暂停、恢复或改期才替换计划。
      const changed = enabled !== old.enabled || config.kind !== old.kind || config.time !== old.time ||
        config.date !== old.date || config.weekday !== old.weekday
      const from = Math.max(now, (row.last_run_at ?? -1) + 1, (row.claimed_at ?? -1) + 1)
      const next = !changed ? row.next_run_at : enabled ? nextRun(config, from) : null
      const updated = this.db.prepare(`UPDATE schedules SET config=?,enabled=?,next_run_at=?,
        plan_version=plan_version+? WHERE owner=? AND id=? RETURNING *`)
        .get(JSON.stringify(config), Number(enabled), next, Number(changed), owner, id)
      const job = decode(updated as Row, now)
      this.db.exec('COMMIT')
      return job
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  remove(owner: string, id: string): void {
    checkOwner(owner)
    if (!validText(id)) throw new ScheduleError('任务不存在')
    const result = this.write(() => this.db.prepare('DELETE FROM schedules WHERE owner=? AND id=?').run(owner, id))
    if (!result.changes) throw new ScheduleError('任务不存在')
  }

  listRuns(owner: string, scheduleId?: string, limit = 50): ScheduleRun[] {
    checkOwner(owner)
    const rows = (scheduleId
      ? this.db.prepare(`SELECT run_id runId,schedule_id scheduleId,owner,plan_version planVersion,
          scheduled_at scheduledAt,state,started_at startedAt,finished_at finishedAt,result
          FROM schedule_runs WHERE owner=? AND schedule_id=? ORDER BY scheduled_at DESC, rowid DESC LIMIT ?`).all(owner, scheduleId, limit)
      : this.db.prepare(`SELECT run_id runId,schedule_id scheduleId,owner,plan_version planVersion,
          scheduled_at scheduledAt,state,started_at startedAt,finished_at finishedAt,result
          FROM schedule_runs WHERE owner=? ORDER BY scheduled_at DESC, rowid DESC LIMIT ?`).all(owner, limit)
    ) as Array<Record<string, unknown>>
    return rows.map(r => ({
      runId: String(r.runId),
      scheduleId: String(r.scheduleId),
      owner: String(r.owner),
      planVersion: Number(r.planVersion),
      scheduledAt: new Date(Number(r.scheduledAt)).toISOString(),
      state: r.state as ScheduleRun['state'],
      startedAt: r.startedAt == null ? null : new Date(Number(r.startedAt)).toISOString(),
      finishedAt: r.finishedAt == null ? null : new Date(Number(r.finishedAt)).toISOString(),
      result: r.result == null ? null : String(r.result),
    }))
  }

  async tick(owner: string, execute: (job: Schedule) => Promise<string>): Promise<void> {
    checkOwner(owner)
    const cutoff = this.now()
    const due = this.db.prepare(`SELECT id FROM schedules WHERE owner=? AND enabled=1 AND next_run_at<=?
      AND (claimed_at IS NULL OR claimed_at<=?) ORDER BY next_run_at,rowid`).all(owner, cutoff, cutoff - lease)

    for (const { id } of due) {
      // 逐个原子领取最新配置，不跨 await 持有事务。崩溃后到期时间仍在，可由其他实例接手。
      const start = this.now()
      const token = randomUUID()
      const row = this.write(() => this.db.prepare(`UPDATE schedules SET run_token=?,claimed_at=?
        WHERE owner=? AND id=? AND enabled=1 AND next_run_at<=?
        AND (claimed_at IS NULL OR claimed_at<=?) RETURNING *`)
        .get(token, start, owner, id, cutoff, start - lease)) as Row | undefined
      if (!row) continue
      const job = decode(row, start)
      const scheduledAt = row.next_run_at ?? start
      const lateMs = Math.max(0, start - scheduledAt)
      const maxLateMs = job.kind === 'once' ? this.lateness?.onceMaxLateMs : this.lateness?.recurringMaxLateMs
      if (maxLateMs !== undefined && lateMs > maxLateMs) {
        const reason = job.kind === 'once'
          ? '已错过执行时间，已标记跳过，请按需手动重设'
          : '离线超时已跳过本次周期，将在下个周期正常执行'
        const next = job.kind === 'once' ? null : nextRun(job, start + 1)
        this.write(() => {
          this.db.prepare(`INSERT INTO schedule_runs(run_id,schedule_id,owner,plan_version,scheduled_at,state,started_at,finished_at,result)
            VALUES (?,?,?,?,?,'missed',?,?,?)
            ON CONFLICT(schedule_id,plan_version,scheduled_at) DO UPDATE SET state='missed',finished_at=excluded.finished_at,result=excluded.result`)
            .run(token, id, owner, row.plan_version, scheduledAt, start, start, reason)
          this.db.prepare(`UPDATE schedules SET run_token=NULL,claimed_at=NULL,last_run_at=?,last_status='failed',last_result=?,
            enabled=CASE WHEN plan_version=? THEN ? ELSE enabled END,
            next_run_at=CASE WHEN plan_version=? THEN ? ELSE next_run_at END
            WHERE owner=? AND id=? AND run_token=?`)
            .run(start, reason, row.plan_version, Number(next !== null), row.plan_version, next, owner, id, token)
        })
        continue
      }

      this.write(() => this.db.prepare(`INSERT INTO schedule_runs(run_id,schedule_id,owner,plan_version,scheduled_at,state,started_at,finished_at,result)
        VALUES (?,?,?,?,?,'running',?,NULL,NULL)
        ON CONFLICT(schedule_id,plan_version,scheduled_at) DO UPDATE SET run_id=excluded.run_id,state='running',started_at=excluded.started_at,finished_at=NULL,result=NULL`)
        .run(token, id, owner, row.plan_version, scheduledAt, start))

      let status: 'success' | 'failed' = 'success'
      let result: string
      try {
        result = await execute({ ...job })
        if (typeof result !== 'string') throw new Error('任务未返回文本')
      } catch (error) {
        status = 'failed'
        result = failure(error)
      }

      // 旧令牌不能写回。执行期间改过计划时只记历史，不覆盖新设置。
      const finishedAt = this.now()
      const next = job.kind === 'once' ? null : nextRun(job, Math.max(finishedAt, start) + 1)
      this.write(() => {
        const updated = this.db.prepare(`UPDATE schedules SET run_token=NULL,claimed_at=NULL,last_run_at=?,last_status=?,last_result=?,
          enabled=CASE WHEN plan_version=? THEN ? ELSE enabled END,
          next_run_at=CASE WHEN plan_version=? THEN ? ELSE next_run_at END
          WHERE owner=? AND id=? AND run_token=?`)
          .run(start, status, result, row.plan_version, Number(next !== null), row.plan_version, next, owner, id, token).changes
        if (updated === 1) {
          this.db.prepare(`UPDATE schedule_runs SET state=?,finished_at=?,result=? WHERE run_id=?`)
            .run(status === 'success' ? 'succeeded' : 'failed', finishedAt, result.slice(0, 1000), token)
        }
      })
    }
  }
}
