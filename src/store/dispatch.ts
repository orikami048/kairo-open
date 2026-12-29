import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import type {
  DispatchDraftRecord, DispatchEventRecord, DispatchRecord, DispatchSnapshot,
  DispatchTargetRecord, StaffAliasRecord,
} from '../dispatch/contracts.ts'
import { runInTransaction } from '../inbox.ts'
import { addWorkingMinutes } from '../policy/dispatch.ts'

export type DispatchScope = Pick<DispatchRecord, 'ownerOpenId' | 'accountId'>
type Row = Record<string, SQLOutputValue>
function decode<T>(row: Row): T {
  return Object.fromEntries(Object.entries(row).map(([key, value]) =>
    [key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()), value])) as T
}

function snapshot(dispatch: DispatchRecord, targets: DispatchTargetRecord[]): DispatchSnapshot {
  const counts = { total: targets.length, pending: 0, acknowledged: 0, completed: 0, replied: 0, blocked: 0, failed: 0 }
  for (const t of targets) {
    if (t.deliveryStatus === 'failed' || t.deliveryStatus === 'unknown') counts.failed++
    if (t.status === 'declined') counts.blocked++
    else if (t.status !== 'cancelled') counts[t.status]++
  }
  return { dispatch, targets, counts }
}

export class DispatchRepository {
  private readonly db: DatabaseSync
  constructor(db: DatabaseSync) { this.db = db }

  transaction<T>(fn: () => T) { return runInTransaction(this.db, fn) }

  staff() {
    return this.db.prepare(`SELECT open_id employeeOpenId, coalesce(nullif(name,''),open_id) displayName
      FROM people_permissions WHERE role='staff' ORDER BY open_id`).all() as
      Array<{ employeeOpenId: string, displayName: string }>
  }

  alias(scope: DispatchScope, normalized: string) {
    const row = this.db.prepare(`SELECT * FROM staff_aliases WHERE owner_open_id=? AND account_id=? AND normalized_alias=?`)
      .get(scope.ownerOpenId, scope.accountId, normalized)
    return row && decode<StaffAliasRecord>(row)
  }

  bindAlias(a: StaffAliasRecord) {
    this.db.prepare(`INSERT INTO staff_aliases(owner_open_id,account_id,employee_open_id,alias,normalized_alias,source,confirmed_at)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
      .run(a.ownerOpenId, a.accountId, a.employeeOpenId, a.alias, a.normalizedAlias, a.source, a.confirmedAt)
    return this.alias(a, a.normalizedAlias)?.employeeOpenId === a.employeeOpenId
  }

  upsertAlias(a: StaffAliasRecord) {
    this.db.prepare(`INSERT INTO staff_aliases(owner_open_id,account_id,employee_open_id,alias,normalized_alias,source,confirmed_at)
      VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(owner_open_id,account_id,normalized_alias)
      DO UPDATE SET employee_open_id=excluded.employee_open_id, alias=excluded.alias, source=excluded.source, confirmed_at=excluded.confirmed_at`)
      .run(a.ownerOpenId, a.accountId, a.employeeOpenId, a.alias, a.normalizedAlias, a.source, a.confirmedAt)
    return this.alias(a, a.normalizedAlias)!
  }

  listAliases(scope: DispatchScope) {
    return this.db.prepare(`SELECT * FROM staff_aliases WHERE owner_open_id=? AND account_id=? ORDER BY confirmed_at DESC, alias ASC`)
      .all(scope.ownerOpenId, scope.accountId).map(decode<StaffAliasRecord>)
  }

  deleteAlias(scope: DispatchScope, normalized: string) {
    return this.db.prepare(`DELETE FROM staff_aliases WHERE owner_open_id=? AND account_id=? AND normalized_alias=?`)
      .run(scope.ownerOpenId, scope.accountId, normalized).changes === 1
  }

  private key(s: DispatchScope, id: string) {
    return 'dispatch:draft:' + JSON.stringify([s.ownerOpenId, s.accountId, id])
  }

  saveDraft(d: DispatchDraftRecord) {
    this.db.prepare(`INSERT INTO runtime_meta(key,value,updated_at) VALUES (?,?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`)
      .run(this.key(d, d.draftId), JSON.stringify(d), d.createdAt)
  }

  draft(scope: DispatchScope, id: string): DispatchDraftRecord | undefined {
    const row = this.db.prepare('SELECT value FROM runtime_meta WHERE key=?').get(this.key(scope, id))
    return row && JSON.parse(String(row.value))
  }

  deleteDraft(scope: DispatchScope, id: string) {
    this.db.prepare('DELETE FROM runtime_meta WHERE key=?').run(this.key(scope, id))
  }

  get(scope: DispatchScope, id: string, events = false) {
    const row = this.db.prepare('SELECT * FROM boss_dispatches WHERE owner_open_id=? AND account_id=? AND id=?')
      .get(scope.ownerOpenId, scope.accountId, id)
    if (!row) return
    // Child keys are globally unique and only accessed after verifying the parent scope.
    const targets = this.db.prepare('SELECT * FROM boss_dispatch_targets WHERE dispatch_id=? ORDER BY rowid')
      .all(id).map(decode<DispatchTargetRecord>)
    const result = snapshot(decode<DispatchRecord>(row), targets)
    if (events) result.events = this.db.prepare('SELECT * FROM boss_dispatch_events WHERE dispatch_id=? ORDER BY rowid')
      .all(id).map(decode<DispatchEventRecord>)
    return result
  }

  bySource(scope: DispatchScope, channel: string, source: string) {
    if (!source) return
    const row = this.db.prepare(`SELECT id FROM boss_dispatches WHERE owner_open_id=? AND account_id=?
      AND source_channel=? AND source_message_id=?`).get(scope.ownerOpenId, scope.accountId, channel, source)
    return row && this.get(scope, String(row.id))
  }

  list(scope: DispatchScope, active: boolean, limit: number) {
    return this.db.prepare(`SELECT id FROM boss_dispatches WHERE owner_open_id=? AND account_id=?
      ${active ? "AND status='active'" : ''} ORDER BY created_at DESC,rowid DESC LIMIT ?`)
      .all(scope.ownerOpenId, scope.accountId, limit).map(r => this.get(scope, String(r.id))!)
  }

  listByEmployee(scope: DispatchScope, employeeOpenId: string, active: boolean, limit: number) {
    return this.db.prepare(`SELECT DISTINCT d.id FROM boss_dispatches d
      JOIN boss_dispatch_targets t ON t.dispatch_id=d.id
      WHERE d.owner_open_id=? AND d.account_id=? AND t.employee_open_id=?
      ${active ? "AND d.status='active'" : ''}
      ORDER BY d.created_at DESC, d.rowid DESC LIMIT ?`)
      .all(scope.ownerOpenId, scope.accountId, employeeOpenId, limit).map(r => this.get(scope, String(r.id))!)
  }

  activeSummary(scope: DispatchScope) {
    const agg = this.db.prepare(`SELECT
      COUNT(DISTINCT d.id) activeCount,
      COUNT(DISTINCT CASE WHEN t.status IN ('blocked','declined') THEN d.id END) blockedCount,
      COALESCE(SUM(d.version), 0) versionSum
      FROM boss_dispatches d
      LEFT JOIN boss_dispatch_targets t ON t.dispatch_id=d.id
      WHERE d.owner_open_id=? AND d.account_id=? AND d.status='active'`)
      .get(scope.ownerOpenId, scope.accountId) as { activeCount?: number, blockedCount?: number, versionSum?: number } | undefined
    const rows = this.db.prepare(`SELECT t.employee_open_id employeeOpenId,
      COUNT(*) active,
      SUM(CASE WHEN t.status='pending' THEN 1 ELSE 0 END) pending,
      SUM(CASE WHEN t.status IN ('blocked','declined') THEN 1 ELSE 0 END) blocked
      FROM boss_dispatches d
      JOIN boss_dispatch_targets t ON t.dispatch_id=d.id
      WHERE d.owner_open_id=? AND d.account_id=? AND d.status='active'
        AND t.status NOT IN ('completed','cancelled')
        AND NOT (d.mode='ack' AND t.status='acknowledged')
        AND NOT (d.mode='collect' AND t.status='replied')
      GROUP BY t.employee_open_id
      ORDER BY t.employee_open_id`)
      .all(scope.ownerOpenId, scope.accountId) as Array<{ employeeOpenId: string, active: number, pending: number, blocked: number }>
    const byEmployee: Record<string, { active: number, pending: number, blocked: number }> = {}
    const sigParts: string[] = [
      String(Number(agg?.activeCount ?? 0)),
      String(Number(agg?.blockedCount ?? 0)),
      String(Number(agg?.versionSum ?? 0)),
    ]
    for (const r of rows) {
      const entry = { active: Number(r.active ?? 0), pending: Number(r.pending ?? 0), blocked: Number(r.blocked ?? 0) }
      byEmployee[r.employeeOpenId] = entry
      sigParts.push(`${r.employeeOpenId}:${entry.active}:${entry.pending}:${entry.blocked}`)
    }
    return {
      activeCount: Number(agg?.activeCount ?? 0),
      blockedCount: Number(agg?.blockedCount ?? 0),
      byEmployee,
      signature: sigParts.join('|'),
    }
  }

  due(scope: DispatchScope, now: number) {
    return this.db.prepare(`SELECT DISTINCT d.id FROM boss_dispatches d JOIN boss_dispatch_targets t ON t.dispatch_id=d.id
      WHERE d.owner_open_id=? AND d.account_id=? AND d.status='active' AND t.status='pending'
      AND t.remind_at<=? AND t.escalated_at IS NULL`).all(scope.ownerOpenId, scope.accountId, now).map(r => String(r.id))
  }

  matches(scope: DispatchScope, employee: string, replyTo?: string) {
    const rows = this.db.prepare(`SELECT d.id, t.id target FROM boss_dispatches d
      JOIN boss_dispatch_targets t ON t.dispatch_id=d.id WHERE d.owner_open_id=? AND d.account_id=?
      AND d.status='active' AND t.employee_open_id=? AND t.status NOT IN ('completed','cancelled','declined')
      AND NOT (d.mode='ack' AND t.status='acknowledged' OR d.mode='collect' AND t.status='replied')
      AND (t.delivery_status='accepted' OR t.sent_message_id<>'')
      AND (?='' OR t.sent_message_id=? OR EXISTS (SELECT 1 FROM boss_dispatch_events e
        WHERE e.dispatch_id=d.id AND e.target_id=t.id AND e.event_type='reminded' AND e.remote_message_id=?))
      ORDER BY d.rowid DESC`).all(scope.ownerOpenId, scope.accountId, employee, replyTo ?? '', replyTo ?? '', replyTo ?? '')
    return rows.map(r => {
      const s = this.get(scope, String(r.id))!
      return { dispatch: s.dispatch, target: s.targets.find(t => t.id === r.target)! }
    })
  }

  seen(scope: DispatchScope, source: string) {
    return !!source && !!this.db.prepare(`SELECT 1 FROM boss_dispatch_events e JOIN boss_dispatches d ON d.id=e.dispatch_id
      WHERE d.owner_open_id=? AND d.account_id=? AND e.source_message_id=? LIMIT 1`)
      .get(scope.ownerOpenId, scope.accountId, source)
  }

  create(d: DispatchRecord, targets: DispatchTargetRecord[]) {
    return this.transaction(() => {
      this.db.prepare(`INSERT INTO boss_dispatches (id,owner_open_id,account_id,source_channel,source_message_id,
        source_conversation_id,title,mode,status,boss_card_message_id,version,ack_due_at,due_at,notify_policy,
        last_notified_version,created_at,updated_at,closed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(d.id,d.ownerOpenId,d.accountId,d.sourceChannel,d.sourceMessageId,d.sourceConversationId,d.title,
          d.mode,d.status,d.bossCardMessageId,d.version,d.ackDueAt,d.dueAt,d.notifyPolicy,d.lastNotifiedVersion,
          d.createdAt,d.updatedAt,d.closedAt)
      const insert = this.db.prepare(`INSERT INTO boss_dispatch_targets (id,dispatch_id,employee_open_id,display_name,
        outbound_text,sent_message_id,delivery_status,status,acknowledged_at,last_reply_at,reply_summary,verification_status,
        remind_at,reminded_at,escalated_at,completed_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      for (const t of targets) insert.run(t.id,d.id,t.employeeOpenId,t.displayName,t.outboundText,t.sentMessageId,
        t.deliveryStatus,t.status,t.acknowledgedAt,t.lastReplyAt,t.replySummary,t.verificationStatus,t.remindAt,
        t.remindedAt,t.escalatedAt,t.completedAt,t.createdAt,t.updatedAt)
      const s = snapshot(d, targets)
      this.event(s, 'created')
      return s
    })
  }

  event(s: DispatchSnapshot, type: DispatchEventRecord['eventType'], targetId: string | null = null,
    source = '', summary = '', remote = '') {
    const d = s.dispatch
    return this.db.prepare(`INSERT INTO boss_dispatch_events
      (id,dispatch_id,target_id,event_type,source_message_id,remote_message_id,summary,created_at)
      SELECT ?,id,?,?,?,?,?,? FROM boss_dispatches WHERE id=? AND owner_open_id=? AND account_id=?
      AND (? IS NULL OR EXISTS (SELECT 1 FROM boss_dispatch_targets WHERE id=? AND dispatch_id=?))
      ON CONFLICT DO NOTHING`).run(randomUUID(),targetId,type,source,remote,summary,d.updatedAt,d.id,
        d.ownerOpenId,d.accountId,targetId,targetId,d.id).changes === 1
  }

  // The caller may enqueue effects inside this transaction. No network I/O here.
  change(scope: DispatchScope, id: string, now: number, mutate: (s: DispatchSnapshot) => boolean,
    after?: (s: DispatchSnapshot) => void) {
    return this.transaction(() => {
      const s = this.get(scope, id)
      if (!s || s.dispatch.status !== 'active') return
      const before = s.targets.map(t => JSON.stringify(t))
      const d = s.dispatch
      d.updatedAt = new Date(now).toISOString()
      d.version++
      if (!mutate(s)) return
      const next = snapshot(d, s.targets)
      after?.(next)
      this.db.prepare(`UPDATE boss_dispatches SET version=version+1,status=?,updated_at=?,closed_at=?,
        boss_card_message_id=?,last_notified_version=? WHERE id=? AND owner_open_id=? AND account_id=?`)
        .run(d.status,d.updatedAt,d.closedAt,d.bossCardMessageId,d.lastNotifiedVersion,id,scope.ownerOpenId,scope.accountId)
      s.targets.forEach((t,i) => {
        if (before[i] === JSON.stringify(t)) return
        t.updatedAt = d.updatedAt
        this.db.prepare(`UPDATE boss_dispatch_targets SET status=?,sent_message_id=?,delivery_status=?,acknowledged_at=?,
          last_reply_at=?,reply_summary=?,verification_status=?,remind_at=?,reminded_at=?,escalated_at=?,completed_at=?,
          updated_at=? WHERE dispatch_id=? AND id=?`).run(t.status,t.sentMessageId,t.deliveryStatus,t.acknowledgedAt,
            t.lastReplyAt,t.replySummary,t.verificationStatus,t.remindAt,t.remindedAt,t.escalatedAt,t.completedAt,t.updatedAt,id,t.id)
      })
      return next
    })
  }

  bindBossCard(scope: DispatchScope, id: string, remote: string) {
    return this.db.prepare(`UPDATE boss_dispatches SET boss_card_message_id=? WHERE id=? AND owner_open_id=?
      AND account_id=? AND boss_card_message_id='' AND status<>'cancelled'`)
      .run(remote,id,scope.ownerOpenId,scope.accountId).changes === 1
  }

  // 供 dispose 后迟到回执与启动恢复原子对齐：严格按原 owner+account 作用域补齐已送达/失败状态，绝不复活已取消单
  reconcileTargetSent(scope: DispatchScope, id: string, targetId: string, remote: string, now: number) {
    return this.transaction(() => {
      const s = this.get(scope, id)
      const t = s?.targets.find(x => x.id === targetId)
      if (!s || !t || (t.deliveryStatus === 'accepted' && (t.sentMessageId || !remote))) return false
      const iso = new Date(now).toISOString()
      const changed = this.db.prepare(`UPDATE boss_dispatch_targets
        SET delivery_status='accepted', sent_message_id=CASE WHEN sent_message_id='' THEN ? ELSE sent_message_id END, updated_at=?
        WHERE dispatch_id=? AND id=?`).run(remote, iso, id, targetId).changes === 1
      if (changed) {
        s.dispatch.updatedAt = iso
        this.event(s, 'sent', t.id, '', '', remote)
      }
      return changed
    })
  }

  reconcileTargetFailed(scope: DispatchScope, id: string, targetId: string, status: 'failed' | 'unknown', now: number) {
    return this.transaction(() => {
      const s = this.get(scope, id)
      const t = s?.targets.find(x => x.id === targetId)
      if (!s || !t || t.deliveryStatus === 'accepted' || t.deliveryStatus === status) return false
      const iso = new Date(now).toISOString()
      return this.db.prepare(`UPDATE boss_dispatch_targets
        SET delivery_status=?, updated_at=? WHERE dispatch_id=? AND id=? AND delivery_status<>'accepted'`)
        .run(status, iso, id, targetId).changes === 1
    })
  }

  reconcileReminderAccepted(scope: DispatchScope, id: string, targetId: string, outboxId: string, remote: string, now: number) {
    return this.change(scope, id, now, s => {
      const t = s.targets.find(x => x.id === targetId)
      if (!t || t.status !== 'pending' || t.remindedAt !== null || t.remindAt !== null) return false
      t.remindedAt = now
      t.remindAt = addWorkingMinutes(now, 60)
      return this.event(s, 'reminded', t.id, 'reminder:' + outboxId, '', remote)
    })
  }

}
