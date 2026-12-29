import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { runInTransaction } from './inbox.ts'
import { addWorkingMinutes, isWorkingTime } from './policy/dispatch.ts'

export type OutboxProvider = 'feishu' | 'weixin'
export type OutboxEffectType =
  | 'dispatch_send'
  | 'dispatch_remind'
  | 'dispatch_boss_card'
  | 'dispatch_card_patch'
  | 'dispatch_boss_notice'
  | 'employee_reply'
  | 'finance_dispatch'
  | 'finance_notice'
  | 'feishu_approval_sync'
  | 'auto_reply'
  | 'boss_notice'
  | 'boss_card'
  | 'boss_artifact'
  | 'card_patch'

export type OutboxState = 'pending' | 'sending' | 'accepted' | 'retry_wait' | 'unknown' | 'rejected' | 'expired'

export interface OutboxItem {
  id: string
  effectKey: string
  ownerId: string
  aggregateId: string
  aggregateVersion: number
  effectType: OutboxEffectType
  provider: OutboxProvider
  accountId: string
  recipientId: string
  payload: Record<string, unknown>
  requestUuid: string
  remoteId: string | null
  state: OutboxState
  attempts: number
  maxAttempts: number
  nextAttemptAt: number
  expiresAt: number | null
  dedupWindowUntil: number | null
  leaseToken: string | null
  leaseUntil: number | null
  lastError: string | null
  createdAt: number
  updatedAt: number
}

const outboxSchema = `
CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY,
  effect_key TEXT NOT NULL UNIQUE,
  owner_id TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  aggregate_version INTEGER NOT NULL DEFAULT 1,
  effect_type TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('feishu','weixin')),
  account_id TEXT NOT NULL,
  recipient_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  request_uuid TEXT NOT NULL,
  remote_id TEXT,
  state TEXT NOT NULL CHECK(state IN ('pending','sending','accepted','retry_wait','unknown','rejected','expired')),
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  next_attempt_at INTEGER NOT NULL,
  expires_at INTEGER,
  dedup_window_until INTEGER,
  lease_token TEXT,
  lease_until INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS outbox_due ON outbox(owner_id, state, next_attempt_at);
CREATE INDEX IF NOT EXISTS outbox_agg ON outbox(aggregate_id, state);
`

const outboxFields = `id,effect_key effectKey,owner_id ownerId,aggregate_id aggregateId,
  aggregate_version aggregateVersion,effect_type effectType,provider,account_id accountId,
  recipient_id recipientId,payload_json payloadJson,request_uuid requestUuid,remote_id remoteId,
  state,attempts,max_attempts maxAttempts,next_attempt_at nextAttemptAt,expires_at expiresAt,
  dedup_window_until dedupWindowUntil,lease_token leaseToken,lease_until leaseUntil,
  last_error lastError,created_at createdAt,updated_at updatedAt`

function decodeOutbox(row: Record<string, unknown>): OutboxItem {
  return {
    id: String(row.id),
    effectKey: String(row.effectKey),
    ownerId: String(row.ownerId),
    aggregateId: String(row.aggregateId),
    aggregateVersion: Number(row.aggregateVersion ?? 1),
    effectType: row.effectType as OutboxEffectType,
    provider: row.provider as OutboxProvider,
    accountId: String(row.accountId),
    recipientId: String(row.recipientId),
    payload: JSON.parse(String(row.payloadJson || '{}')) as Record<string, unknown>,
    requestUuid: String(row.requestUuid),
    remoteId: row.remoteId ? String(row.remoteId) : null,
    state: row.state as OutboxState,
    attempts: Number(row.attempts ?? 0),
    maxAttempts: Number(row.maxAttempts ?? 5),
    nextAttemptAt: Number(row.nextAttemptAt),
    expiresAt: row.expiresAt === null || row.expiresAt === undefined ? null : Number(row.expiresAt),
    dedupWindowUntil: row.dedupWindowUntil === null || row.dedupWindowUntil === undefined ? null : Number(row.dedupWindowUntil),
    leaseToken: row.leaseToken ? String(row.leaseToken) : null,
    leaseUntil: row.leaseUntil === null || row.leaseUntil === undefined ? null : Number(row.leaseUntil),
    lastError: row.lastError ? String(row.lastError) : null,
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
  }
}

export function splitTextSegments(provider: OutboxProvider, text: string): string[] {
  if (!text) return ['']
  if (provider === 'feishu') {
    return text.match(/[\s\S]{1,3500}/gu) ?? [text]
  }
  const parts: string[] = []
  let part = ''
  let bytes = 0
  for (const ch of text) {
    const size = Buffer.byteLength(ch)
    if (bytes + size > 2000 && part) {
      parts.push(part)
      part = ''
      bytes = 0
    }
    part += ch
    bytes += size
  }
  if (part) parts.push(part)
  return parts.length ? parts : [text]
}

const BACKOFF_MS = [5_000, 15_000, 45_000, 120_000, 300_000]
const FEISHU_DEDUP_WINDOW_MS = 60 * 60_000

export class Outbox {
  private readonly db: DatabaseSync
  private readonly now: () => number
  onReminderAccepted?: (item: OutboxItem) => void

  constructor(db: DatabaseSync, clock: () => number = Date.now) {
    this.db = db
    this.now = clock
    this.db.exec(outboxSchema)
  }

  enqueue(input: {
    effectKey: string
    ownerId: string
    aggregateId: string
    aggregateVersion?: number
    effectType: OutboxEffectType
    provider: OutboxProvider
    accountId: string
    recipientId: string
    payload: Record<string, unknown>
    maxAttempts?: number
    expiresAt?: number | null
    dedupWindowMs?: number | null
  }): { item: OutboxItem, created: boolean } {
    return runInTransaction(this.db, () => {
      const ts = this.now()
      const id = randomUUID()
      const requestUuid = randomUUID()
      const dedupUntil = input.dedupWindowMs === null
        ? null
        : input.dedupWindowMs !== undefined
          ? ts + input.dedupWindowMs
          : input.provider === 'feishu' ? ts + FEISHU_DEDUP_WINDOW_MS : null
      const inserted = this.db.prepare(`INSERT OR IGNORE INTO outbox (
        id, effect_key, owner_id, aggregate_id, aggregate_version, effect_type,
        provider, account_id, recipient_id, payload_json, request_uuid, remote_id,
        state, attempts, max_attempts, next_attempt_at, expires_at, dedup_window_until,
        lease_token, lease_until, last_error, created_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,NULL,'pending',0,?,?,?,?,NULL,NULL,NULL,?,?)`)
        .run(
          id, input.effectKey, input.ownerId, input.aggregateId, input.aggregateVersion ?? 1, input.effectType,
          input.provider, input.accountId, input.recipientId, JSON.stringify(input.payload), requestUuid,
          input.maxAttempts ?? 5, ts, input.expiresAt ?? null, dedupUntil, ts, ts,
        ).changes === 1

      const row = this.db.prepare(`SELECT ${outboxFields} FROM outbox WHERE effect_key=?`)
        .get(input.effectKey) as Record<string, unknown>
      return { item: decodeOutbox(row), created: inserted }
    })
  }

  // 分段文本每段分配独立 effect_key 与稳定 request_uuid，避免第 3 段失败导致前 2 段重复发送
  enqueueTextSegments(input: {
    baseEffectKey: string
    ownerId: string
    aggregateId: string
    aggregateVersion?: number
    effectType: OutboxEffectType
    provider: OutboxProvider
    accountId: string
    recipientId: string
    text: string
    meta?: Record<string, unknown>
    maxAttempts?: number
    expiresAt?: number | null
  }): OutboxItem[] {
    return runInTransaction(this.db, () => {
      const segments = splitTextSegments(input.provider, input.text)
      return segments.map((segment, idx) => this.enqueue({
        effectKey: `${input.baseEffectKey}:part${idx + 1}`,
        ownerId: input.ownerId,
        aggregateId: input.aggregateId,
        aggregateVersion: input.aggregateVersion,
        effectType: input.effectType,
        provider: input.provider,
        accountId: input.accountId,
        recipientId: input.recipientId,
        payload: {
          ...(input.meta ?? {}),
          text: segment,
          partIndex: idx + 1,
          partTotal: segments.length,
        },
        maxAttempts: input.maxAttempts,
        expiresAt: input.expiresAt,
      }).item)
    })
  }

  getById(id: string): OutboxItem | undefined {
    const row = this.db.prepare(`SELECT ${outboxFields} FROM outbox WHERE id=?`).get(id) as Record<string, unknown> | undefined
    return row ? decodeOutbox(row) : undefined
  }

  getByEffectKey(effectKey: string): OutboxItem | undefined {
    const row = this.db.prepare(`SELECT ${outboxFields} FROM outbox WHERE effect_key=?`).get(effectKey) as Record<string, unknown> | undefined
    return row ? decodeOutbox(row) : undefined
  }

  beginSend(id: string, leaseMs = 30_000, ignoreSchedule = false): { item: OutboxItem, leaseToken: string } | undefined {
    return runInTransaction(this.db, () => {
      const ts = this.now()
      // A reminder queued during the day may be retried after a night-time restart.
      if (!isWorkingTime(ts) && this.db.prepare(`UPDATE outbox SET next_attempt_at=?
        WHERE id=? AND effect_type='dispatch_remind' AND state IN ('pending','retry_wait')
        AND coalesce(json_extract(payload_json,'$.manual'),0)<>1`)
        .run(addWorkingMinutes(ts, 1), id).changes) return
      const token = randomUUID()
      const sql = ignoreSchedule
        ? `UPDATE outbox
           SET state='sending', attempts=attempts+1, lease_token=?, lease_until=?, updated_at=?
           WHERE id=? AND state IN ('pending','retry_wait')`
        : `UPDATE outbox
           SET state='sending', attempts=attempts+1, lease_token=?, lease_until=?, updated_at=?
           WHERE id=? AND state IN ('pending','retry_wait') AND next_attempt_at<=?`
      const changed = ignoreSchedule
        ? this.db.prepare(sql).run(token, ts + leaseMs, ts, id).changes
        : this.db.prepare(sql).run(token, ts + leaseMs, ts, id, ts).changes
      if (changed !== 1) return undefined
      const row = this.db.prepare(`SELECT ${outboxFields} FROM outbox WHERE id=?`).get(id) as Record<string, unknown>
      return { item: decodeOutbox(row), leaseToken: token }
    })
  }

  markAccepted(id: string, leaseToken: string, remoteId?: string): boolean {
    const ts = this.now()
    return runInTransaction(this.db, () => {
      const row = this.db.prepare(`UPDATE outbox
      SET state='accepted', remote_id=COALESCE(?, remote_id), lease_token=NULL, lease_until=NULL, last_error=NULL, updated_at=?
      WHERE id=? AND lease_token=? RETURNING effect_type`).get(remoteId ?? null, ts, id, leaseToken)
      if (row?.effect_type === 'dispatch_remind') this.onReminderAccepted?.(this.getById(id)!)
      return !!row
    })
  }

  renewLease(id: string, leaseToken: string, leaseMs = 30_000): boolean {
    const ts = this.now()
    return this.db.prepare(`UPDATE outbox
      SET lease_until=?, updated_at=?
      WHERE id=? AND lease_token=? AND state='sending'`).run(ts + leaseMs, ts, id, leaseToken).changes === 1
  }

  markRetryWait(id: string, leaseToken: string, reason: string, customBackoffMs?: number): OutboxItem | undefined {
    return runInTransaction(this.db, () => {
      const existing = this.getById(id)
      if (!existing || existing.leaseToken !== leaseToken) return undefined
      const ts = this.now()
      if (existing.expiresAt !== null && ts >= existing.expiresAt) {
        this.db.prepare(`UPDATE outbox
          SET state='expired', lease_token=NULL, lease_until=NULL, last_error=?, updated_at=?
          WHERE id=? AND lease_token=?`).run(reason.slice(0, 400), ts, id, leaseToken)
        return this.getById(id)
      }
      if (existing.attempts >= existing.maxAttempts) {
        const finalState: OutboxState = ['card_patch', 'dispatch_card_patch'].includes(existing.effectType) ? 'rejected' : 'unknown'
        this.db.prepare(`UPDATE outbox
          SET state=?, lease_token=NULL, lease_until=NULL, last_error=?, updated_at=?
          WHERE id=? AND lease_token=?`)
          .run(finalState, `达到最大重试次数（${existing.maxAttempts}）：${reason}`.slice(0, 400), ts, id, leaseToken)
        return this.getById(id)
      }
      const backoff = customBackoffMs ?? BACKOFF_MS[Math.min(BACKOFF_MS.length - 1, Math.max(0, existing.attempts - 1))]
      this.db.prepare(`UPDATE outbox
        SET state='retry_wait', next_attempt_at=?, lease_token=NULL, lease_until=NULL, last_error=?, updated_at=?
        WHERE id=? AND lease_token=?`).run(ts + backoff, reason.slice(0, 400), ts, id, leaseToken)
      return this.getById(id)
    })
  }

  markDeferredOffline(id: string, reason: string, backoffMs = BACKOFF_MS[0]): boolean {
    const ts = this.now()
    return this.db.prepare(`UPDATE outbox
      SET state='retry_wait', next_attempt_at=?, last_error=?, updated_at=?
      WHERE id=? AND state IN ('pending','retry_wait')`)
      .run(ts + backoffMs, reason.slice(0, 400), ts, id).changes === 1
  }

  markUnknown(id: string, leaseToken: string, reason: string): boolean {
    const ts = this.now()
    return this.db.prepare(`UPDATE outbox
      SET state='unknown', lease_token=NULL, lease_until=NULL, last_error=?, updated_at=?
      WHERE id=? AND lease_token=?`).run(reason.slice(0, 400), ts, id, leaseToken).changes === 1
  }

  markRejected(id: string, leaseToken: string, reason: string): boolean {
    const ts = this.now()
    return this.db.prepare(`UPDATE outbox
      SET state='rejected', lease_token=NULL, lease_until=NULL, last_error=?, updated_at=?
      WHERE id=? AND lease_token=?`).run(reason.slice(0, 400), ts, id, leaseToken).changes === 1
  }

  markExpired(id: string, reason: string, leaseToken?: string): boolean {
    const ts = this.now()
    if (leaseToken) {
      return this.db.prepare(`UPDATE outbox
        SET state='expired', lease_token=NULL, lease_until=NULL, last_error=?, updated_at=?
        WHERE id=? AND lease_token=?`).run(reason.slice(0, 400), ts, id, leaseToken).changes === 1
    }
    return this.db.prepare(`UPDATE outbox
      SET state='expired', lease_token=NULL, lease_until=NULL, last_error=?, updated_at=?
      WHERE id=? AND state IN ('pending','retry_wait')`).run(reason.slice(0, 400), ts, id).changes === 1
  }

  cancelByAggregate(aggregateId: string, effectTypes: readonly OutboxEffectType[], reason: string, maxVersionExclusive?: number): number {
    if (!effectTypes.length) return 0
    const ts = this.now()
    const placeholders = effectTypes.map(() => '?').join(',')
    if (maxVersionExclusive !== undefined) {
      return Number(this.db.prepare(`UPDATE outbox
        SET state='rejected', lease_token=NULL, lease_until=NULL, last_error=?, updated_at=?
        WHERE aggregate_id=? AND effect_type IN (${placeholders}) AND state IN ('pending','retry_wait') AND aggregate_version<?`)
        .run(reason.slice(0, 400), ts, aggregateId, ...effectTypes, maxVersionExclusive).changes)
    }
    return Number(this.db.prepare(`UPDATE outbox
      SET state='rejected', lease_token=NULL, lease_until=NULL, last_error=?, updated_at=?
      WHERE aggregate_id=? AND effect_type IN (${placeholders}) AND state IN ('pending','retry_wait')`)
      .run(reason.slice(0, 400), ts, aggregateId, ...effectTypes).changes)
  }

  // 崩溃恢复：处于 sending 的关键业务外发绝不盲目重发，统一转入 unknown 待人工核对；仅幂等卡片更新回退 pending
  recoverCrashedSending(ownerId?: string, expiredOnly = false, excludeIds?: ReadonlySet<string>): { markedUnknown: OutboxItem[], requeuedSafe: OutboxItem[] } {
    return runInTransaction(this.db, () => {
      const ts = this.now()
      const leaseClause = expiredOnly ? ' AND (lease_until IS NULL OR lease_until<=?)' : ''
      const rows = (ownerId
        ? (expiredOnly
            ? this.db.prepare(`SELECT ${outboxFields} FROM outbox WHERE owner_id=? AND state='sending'${leaseClause}`).all(ownerId, ts)
            : this.db.prepare(`SELECT ${outboxFields} FROM outbox WHERE owner_id=? AND state='sending'`).all(ownerId))
        : (expiredOnly
            ? this.db.prepare(`SELECT ${outboxFields} FROM outbox WHERE state='sending'${leaseClause}`).all(ts)
            : this.db.prepare(`SELECT ${outboxFields} FROM outbox WHERE state='sending'`).all())
      ).map(r => decodeOutbox(r as Record<string, unknown>))

      const markedUnknown: OutboxItem[] = []
      const requeuedSafe: OutboxItem[] = []
      for (const row of rows) {
        if (excludeIds?.has(row.id)) continue
        if (row.effectType === 'card_patch' || row.effectType === 'dispatch_card_patch' || row.effectType === 'feishu_approval_sync') {
          this.db.prepare(`UPDATE outbox
            SET state='pending', next_attempt_at=?, lease_token=NULL, lease_until=NULL, updated_at=?
            WHERE id=? AND state='sending'`).run(ts, ts, row.id)
          requeuedSafe.push(this.getById(row.id)!)
        } else {
          this.db.prepare(`UPDATE outbox
            SET state='unknown', lease_token=NULL, lease_until=NULL, last_error=?, updated_at=?
            WHERE id=? AND state='sending'`)
            .run('发送过程中进程中断，无法确认平台是否已接收，请人工核对后再决定重发或结案', ts, row.id)
          markedUnknown.push(this.getById(row.id)!)
        }
      }
      return { markedUnknown, requeuedSafe }
    })
  }

  recoverExpiredSending(ownerId?: string, excludeIds?: ReadonlySet<string>): { markedUnknown: OutboxItem[], requeuedSafe: OutboxItem[] } {
    return this.recoverCrashedSending(ownerId, true, excludeIds)
  }

  manualRetry(ownerId: string, id: string): OutboxItem | undefined {
    return runInTransaction(this.db, () => {
      const row = this.getById(id)
      if (!row || row.ownerId !== ownerId) return undefined
      if (!['retry_wait', 'unknown', 'rejected', 'expired'].includes(row.state)) return undefined
      const ts = this.now()
      const expiredDedup = row.dedupWindowUntil !== null && ts > row.dedupWindowUntil
      const nextUuid = expiredDedup ? randomUUID() : row.requestUuid
      const nextDedup = row.provider === 'feishu'
        ? (expiredDedup ? ts + FEISHU_DEDUP_WINDOW_MS : row.dedupWindowUntil)
        : null
      this.db.prepare(`UPDATE outbox
        SET state='pending', attempts=0, next_attempt_at=?, request_uuid=?, dedup_window_until=?,
            expires_at=CASE WHEN expires_at IS NOT NULL AND expires_at<=? THEN ? ELSE expires_at END,
            lease_token=NULL, lease_until=NULL, last_error=NULL, updated_at=?
        WHERE id=? AND owner_id=?`)
        .run(ts, nextUuid, nextDedup, ts, ts + 2 * 60 * 60_000, ts, id, ownerId)
      return this.getById(id)
    })
  }

  manualResolve(ownerId: string, id: string, note = '已人工核对确认'): OutboxItem | undefined {
    const ts = this.now()
    const changed = this.db.prepare(`UPDATE outbox
      SET state='accepted', lease_token=NULL, lease_until=NULL, last_error=?, updated_at=?
      WHERE id=? AND owner_id=? AND state IN ('retry_wait','unknown','rejected','expired','pending')`)
      .run(note.slice(0, 400), ts, id, ownerId).changes
    return changed === 1 ? this.getById(id) : undefined
  }

  listDue(ownerId: string, limit = 50): OutboxItem[] {
    const ts = this.now()
    return this.db.prepare(`SELECT ${outboxFields} FROM outbox
      WHERE owner_id=? AND state IN ('pending','retry_wait') AND next_attempt_at<=?
      ORDER BY created_at ASC, rowid ASC LIMIT ?`).all(ownerId, ts, limit)
      .map(r => decodeOutbox(r as Record<string, unknown>))
  }

  listPendingInOrder(ownerId: string, limit = 50): OutboxItem[] {
    return this.db.prepare(`SELECT ${outboxFields} FROM outbox
      WHERE owner_id=? AND state IN ('pending','retry_wait')
      ORDER BY created_at ASC, rowid ASC LIMIT ?`).all(ownerId, limit)
      .map(r => decodeOutbox(r as Record<string, unknown>))
  }

  list(ownerId: string, states?: readonly OutboxState[], limit = 100): OutboxItem[] {
    if (states?.length) {
      const placeholders = states.map(() => '?').join(',')
      return this.db.prepare(`SELECT ${outboxFields} FROM outbox
        WHERE owner_id=? AND state IN (${placeholders})
        ORDER BY updated_at DESC, rowid DESC LIMIT ?`).all(ownerId, ...states, limit)
        .map(r => decodeOutbox(r as Record<string, unknown>))
    }
    return this.db.prepare(`SELECT ${outboxFields} FROM outbox
      WHERE owner_id=? ORDER BY updated_at DESC, rowid DESC LIMIT ?`).all(ownerId, limit)
      .map(r => decodeOutbox(r as Record<string, unknown>))
  }

  listByAggregate(aggregateId: string): OutboxItem[] {
    return this.db.prepare(`SELECT ${outboxFields} FROM outbox
      WHERE aggregate_id=? ORDER BY created_at ASC, rowid ASC`).all(aggregateId)
      .map(r => decodeOutbox(r as Record<string, unknown>))
  }

  summary(ownerId: string) {
    const row = this.db.prepare(`SELECT
      count(*) FILTER(WHERE state='pending') pending,
      count(*) FILTER(WHERE state='sending') sending,
      count(*) FILTER(WHERE state='retry_wait') retryWait,
      count(*) FILTER(WHERE state='unknown') unknown,
      count(*) FILTER(WHERE state='rejected') rejected,
      count(*) FILTER(WHERE state='expired') expired,
      count(*) FILTER(WHERE state='accepted') accepted,
      count(*) FILTER(WHERE state IN ('pending','retry_wait') AND effect_type<>'feishu_approval_sync') actionablePending,
      count(*) FILTER(WHERE state='unknown' AND effect_type<>'feishu_approval_sync') needsReview
      FROM outbox WHERE owner_id=?`).get(ownerId) as Record<string, unknown>
    return {
      pending: Number(row.pending ?? 0),
      sending: Number(row.sending ?? 0),
      retryWait: Number(row.retryWait ?? 0),
      unknown: Number(row.unknown ?? 0),
      rejected: Number(row.rejected ?? 0),
      expired: Number(row.expired ?? 0),
      accepted: Number(row.accepted ?? 0),
      actionablePending: Number(row.actionablePending ?? 0),
      needsReview: Number(row.needsReview ?? 0),
    }
  }
}
