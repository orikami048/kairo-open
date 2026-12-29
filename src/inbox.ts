import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

export type InboxProvider = 'feishu' | 'weixin'
export type InboxState = 'received' | 'processing' | 'completed' | 'retry_wait' | 'needs_review' | 'expired'

export interface InboxItem {
  id: string
  ownerId: string
  provider: InboxProvider
  accountId: string
  externalId: string
  actorId: string
  occurredAt: number | null
  receivedAt: number
  expiresAt: number | null
  payload: unknown
  state: InboxState
  leaseToken: string | null
  leaseUntil: number | null
  attempts: number
  lastError: string | null
  createdAt: string
  updatedAt: string
}

const inboxSchema = `
CREATE TABLE IF NOT EXISTS inbox (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('feishu','weixin')),
  account_id TEXT NOT NULL,
  external_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  occurred_at INTEGER,
  received_at INTEGER NOT NULL,
  expires_at INTEGER,
  payload_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('received','processing','completed','retry_wait','needs_review','expired')),
  lease_token TEXT,
  lease_until INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(provider, account_id, external_id)
);
CREATE INDEX IF NOT EXISTS inbox_due ON inbox(owner_id, state, lease_until);
`

const inboxFields = `id,owner_id ownerId,provider,account_id accountId,external_id externalId,actor_id actorId,
  occurred_at occurredAt,received_at receivedAt,expires_at expiresAt,payload_json payloadJson,
  state,lease_token leaseToken,lease_until leaseUntil,attempts,last_error lastError,
  created_at createdAt,updated_at updatedAt`

function decodeInbox(row: Record<string, unknown>): InboxItem {
  return {
    id: String(row.id),
    ownerId: String(row.ownerId),
    provider: row.provider as InboxProvider,
    accountId: String(row.accountId),
    externalId: String(row.externalId),
    actorId: String(row.actorId),
    occurredAt: row.occurredAt === null || row.occurredAt === undefined ? null : Number(row.occurredAt),
    receivedAt: Number(row.receivedAt),
    expiresAt: row.expiresAt === null || row.expiresAt === undefined ? null : Number(row.expiresAt),
    payload: JSON.parse(String(row.payloadJson || '{}')),
    state: row.state as InboxState,
    leaseToken: row.leaseToken ? String(row.leaseToken) : null,
    leaseUntil: row.leaseUntil === null || row.leaseUntil === undefined ? null : Number(row.leaseUntil),
    attempts: Number(row.attempts ?? 0),
    lastError: row.lastError ? String(row.lastError) : null,
    createdAt: String(row.createdAt),
    updatedAt: String(row.updatedAt),
  }
}

export function runInTransaction<T>(db: DatabaseSync, fn: () => T): T {
  if (db.isTransaction) return fn()
  db.exec('BEGIN IMMEDIATE')
  try {
    const out = fn()
    db.exec('COMMIT')
    return out
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

export class Inbox {
  private readonly db: DatabaseSync
  private readonly now: () => number

  constructor(db: DatabaseSync, clock: () => number = Date.now) {
    this.db = db
    this.now = clock
    this.db.exec(inboxSchema)
  }

  accept(input: {
    ownerId: string
    provider: InboxProvider
    accountId: string
    externalId: string
    actorId: string
    occurredAt?: number | null
    expiresAt?: number | null
    payload: unknown
    rawEvent?: { eventId: string, source: string, actor: string, eventType: string, payload?: unknown }
  }): { item: InboxItem, created: boolean, shouldProcess: boolean } {
    return runInTransaction(this.db, () => {
      const ts = this.now()
      const iso = new Date(ts).toISOString()
      if (input.rawEvent) {
        this.db.prepare(`INSERT INTO raw_events VALUES (?,?,?,?,?,datetime('now')) ON CONFLICT DO NOTHING`)
          .run(
            input.rawEvent.eventId,
            input.rawEvent.source,
            input.rawEvent.actor,
            input.rawEvent.eventType,
            JSON.stringify(input.rawEvent.payload ?? input.payload),
          )
      }
      const id = randomUUID()
      const inserted = this.db.prepare(`INSERT OR IGNORE INTO inbox (
        id, owner_id, provider, account_id, external_id, actor_id,
        occurred_at, received_at, expires_at, payload_json,
        state, lease_token, lease_until, attempts, last_error, created_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,'received',NULL,NULL,0,NULL,?,?)`)
        .run(
          id, input.ownerId, input.provider, input.accountId, input.externalId, input.actorId,
          input.occurredAt ?? null, ts, input.expiresAt ?? null, JSON.stringify(input.payload),
          iso, iso,
        ).changes === 1

      const row = this.db.prepare(`SELECT ${inboxFields} FROM inbox WHERE provider=? AND account_id=? AND external_id=?`)
        .get(input.provider, input.accountId, input.externalId) as Record<string, unknown>
      const item = decodeInbox(row)
      const shouldProcess = inserted
        || item.state === 'received'
        || (item.state === 'retry_wait' && (item.leaseUntil === null || item.leaseUntil <= ts))
        || (item.state === 'processing' && (item.leaseUntil === null || item.leaseUntil <= ts))
      return { item, created: inserted, shouldProcess }
    })
  }

  // 微信批次收件与 cursor 原子提交，避免先推进 cursor 后崩溃导致消息永久丢失
  acceptWeixinBatch(
    ownerId: string,
    accountId: string,
    messages: ReadonlyArray<{ externalId: string, actorId: string, occurredAt?: number | null, payload: unknown }>,
    nextCursor: string | null,
  ): Array<{ item: InboxItem, created: boolean, shouldProcess: boolean }> {
    return runInTransaction(this.db, () => {
      const results: Array<{ item: InboxItem, created: boolean, shouldProcess: boolean }> = []
      for (const msg of messages) {
        results.push(this.accept({
          ownerId,
          provider: 'weixin',
          accountId,
          externalId: msg.externalId,
          actorId: msg.actorId,
          occurredAt: msg.occurredAt ?? null,
          payload: msg.payload,
        }))
      }
      if (nextCursor !== null) {
        this.db.prepare('UPDATE wx_links SET cursor=? WHERE owner=?').run(nextCursor, ownerId)
      }
      return results
    })
  }

  getById(id: string): InboxItem | undefined {
    const row = this.db.prepare(`SELECT ${inboxFields} FROM inbox WHERE id=?`).get(id) as Record<string, unknown> | undefined
    return row ? decodeInbox(row) : undefined
  }

  getByExternal(provider: InboxProvider, accountId: string, externalId: string): InboxItem | undefined {
    const row = this.db.prepare(`SELECT ${inboxFields} FROM inbox WHERE provider=? AND account_id=? AND external_id=?`)
      .get(provider, accountId, externalId) as Record<string, unknown> | undefined
    return row ? decodeInbox(row) : undefined
  }

  claim(id: string, leaseMs = 60_000): { item: InboxItem, leaseToken: string } | undefined {
    return runInTransaction(this.db, () => {
      const ts = this.now()
      const iso = new Date(ts).toISOString()
      const token = randomUUID()
      const changed = this.db.prepare(`UPDATE inbox
        SET state='processing', lease_token=?, lease_until=?, attempts=attempts+1, updated_at=?
        WHERE id=? AND (
          state='received'
          OR (state='retry_wait' AND (lease_until IS NULL OR lease_until<=?))
          OR (state='processing' AND (lease_until IS NULL OR lease_until<=?))
        )`).run(token, ts + leaseMs, iso, id, ts, ts).changes
      if (changed !== 1) return undefined
      const row = this.db.prepare(`SELECT ${inboxFields} FROM inbox WHERE id=?`).get(id) as Record<string, unknown>
      return { item: decodeInbox(row), leaseToken: token }
    })
  }

  complete(id: string, leaseToken?: string): boolean {
    const iso = new Date(this.now()).toISOString()
    if (leaseToken) {
      return this.db.prepare(`UPDATE inbox
        SET state='completed', lease_token=NULL, lease_until=NULL, last_error=NULL, updated_at=?
        WHERE id=? AND lease_token=?`).run(iso, id, leaseToken).changes === 1
    }
    return this.db.prepare(`UPDATE inbox
      SET state='completed', lease_token=NULL, lease_until=NULL, last_error=NULL, updated_at=?
      WHERE id=? AND state!='completed'`).run(iso, id).changes === 1
  }

  renewLease(id: string, leaseToken: string, leaseMs = 120_000): boolean {
    const ts = this.now()
    const iso = new Date(ts).toISOString()
    return this.db.prepare(`UPDATE inbox
      SET lease_until=?, updated_at=?
      WHERE id=? AND lease_token=? AND state='processing'`).run(ts + leaseMs, iso, id, leaseToken).changes === 1
  }

  fail(
    id: string,
    leaseToken: string,
    error: string,
    opts: { retryable?: boolean, maxAttempts?: number, retryDelayMs?: number } = {},
  ): InboxItem | undefined {
    return runInTransaction(this.db, () => {
      const existing = this.getById(id)
      if (!existing || existing.leaseToken !== leaseToken) return undefined
      const ts = this.now()
      const iso = new Date(ts).toISOString()
      const maxAttempts = opts.maxAttempts ?? 4
      const canRetry = (opts.retryable ?? true) && existing.attempts < maxAttempts
      const backoff = opts.retryDelayMs ?? Math.min(300_000, 5_000 * 2 ** Math.max(0, existing.attempts - 1))
      const nextState: InboxState = canRetry ? 'retry_wait' : 'needs_review'
      const nextUntil = canRetry ? ts + backoff : null
      this.db.prepare(`UPDATE inbox
        SET state=?, lease_token=NULL, lease_until=?, last_error=?, updated_at=?
        WHERE id=? AND lease_token=?`)
        .run(nextState, nextUntil, error.slice(0, 400), iso, id, leaseToken)
      return this.getById(id)
    })
  }

  markExpired(id: string, reason: string): boolean {
    const iso = new Date(this.now()).toISOString()
    return this.db.prepare(`UPDATE inbox
      SET state='expired', lease_token=NULL, lease_until=NULL, last_error=?, updated_at=?
      WHERE id=? AND state IN ('received','retry_wait','processing')`)
      .run(reason.slice(0, 400), iso, id).changes === 1
  }

  markNeedsReview(id: string, reason: string): boolean {
    const iso = new Date(this.now()).toISOString()
    return this.db.prepare(`UPDATE inbox
      SET state='needs_review', lease_token=NULL, lease_until=NULL, last_error=?, updated_at=?
      WHERE id=? AND state IN ('received','retry_wait','processing')`)
      .run(reason.slice(0, 400), iso, id).changes === 1
  }

  releaseStaleLeases(ownerId: string, forceAll = false, excludeIds?: ReadonlySet<string>): number {
    const ts = this.now()
    const iso = new Date(ts).toISOString()
    if (!excludeIds?.size) {
      if (forceAll) {
        return Number(this.db.prepare(`UPDATE inbox
          SET state='retry_wait', lease_token=NULL, lease_until=?, updated_at=?
          WHERE owner_id=? AND state='processing'`).run(ts, iso, ownerId).changes)
      }
      return Number(this.db.prepare(`UPDATE inbox
        SET state='retry_wait', lease_token=NULL, lease_until=?, updated_at=?
        WHERE owner_id=? AND state='processing' AND (lease_until IS NULL OR lease_until<=?)`)
        .run(ts, iso, ownerId, ts).changes)
    }
    return runInTransaction(this.db, () => {
      const rows = (forceAll
        ? this.db.prepare(`SELECT id FROM inbox WHERE owner_id=? AND state='processing'`).all(ownerId)
        : this.db.prepare(`SELECT id FROM inbox WHERE owner_id=? AND state='processing' AND (lease_until IS NULL OR lease_until<=?)`).all(ownerId, ts)
      ) as Array<{ id: string }>
      let released = 0
      const stmt = this.db.prepare(`UPDATE inbox SET state='retry_wait', lease_token=NULL, lease_until=?, updated_at=? WHERE id=? AND state='processing'`)
      for (const row of rows) {
        if (excludeIds.has(row.id)) continue
        released += Number(stmt.run(ts, iso, row.id).changes)
      }
      return released
    })
  }

  listRecoverable(ownerId: string, limit = 50, excludeIds?: ReadonlySet<string>): InboxItem[] {
    const ts = this.now()
    const rows = this.db.prepare(`SELECT ${inboxFields} FROM inbox
      WHERE owner_id=? AND (
        state='received'
        OR (state='retry_wait' AND (lease_until IS NULL OR lease_until<=?))
        OR (state='processing' AND (lease_until IS NULL OR lease_until<=?))
      )
      ORDER BY received_at ASC, rowid ASC LIMIT ?`).all(ownerId, ts, ts, limit + (excludeIds?.size ?? 0))
      .map(row => decodeInbox(row as Record<string, unknown>))
    return excludeIds?.size ? rows.filter(r => !excludeIds.has(r.id)).slice(0, limit) : rows.slice(0, limit)
  }

  listByStates(ownerId: string, states: readonly InboxState[], limit = 100): InboxItem[] {
    if (!states.length) return []
    const placeholders = states.map(() => '?').join(',')
    return this.db.prepare(`SELECT ${inboxFields} FROM inbox
      WHERE owner_id=? AND state IN (${placeholders})
      ORDER BY received_at DESC, rowid DESC LIMIT ?`).all(ownerId, ...states, limit)
      .map(row => decodeInbox(row as Record<string, unknown>))
  }

  summary(ownerId: string) {
    const row = this.db.prepare(`SELECT
      count(*) FILTER(WHERE state='received') received,
      count(*) FILTER(WHERE state='processing') processing,
      count(*) FILTER(WHERE state='retry_wait') retryWait,
      count(*) FILTER(WHERE state='needs_review') needsReview,
      count(*) FILTER(WHERE state='expired') expired,
      count(*) FILTER(WHERE state='completed') completed
      FROM inbox WHERE owner_id=?`).get(ownerId) as Record<string, unknown>
    return {
      received: Number(row.received ?? 0),
      processing: Number(row.processing ?? 0),
      retryWait: Number(row.retryWait ?? 0),
      needsReview: Number(row.needsReview ?? 0),
      expired: Number(row.expired ?? 0),
      completed: Number(row.completed ?? 0),
    }
  }
}
