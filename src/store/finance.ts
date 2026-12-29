import { runInTransaction } from '../inbox.ts'
import type { Domain } from '../knowledge.ts'
import type { FinanceApprovalStatus, FinanceStatusUpdateResult, FinanceDispatchPrepareResult, FinanceApproval, ApprovalAuditSyncState, ApprovalAuditRecord, PendingCard } from './types.ts'
import type { Store } from '../store.ts'

const financeApprovalFields = `approval_id approvalId,owner_open_id ownerOpenId,card_id cardId,domain,scenario,
  applicant_open_id applicantOpenId,applicant_name applicantName,amount_cny amountCny,summary,
  original_text originalText,evidence_links_json evidenceLinks,boss_decision bossDecision,
  approved_at approvedAt,finance_open_id financeOpenId,finance_name financeName,
  finance_card_id financeCardId,finance_message_id financeMessageId,status,voucher_note voucherNote,
  handled_by handledBy,handled_at handledAt,created_at createdAt,updated_at updatedAt,
  version,dispatch_version dispatchVersion,feishu_instance_id feishuInstanceId`

function decodeFinanceApproval(row: Record<string, unknown>): FinanceApproval {
  const clean = Object.fromEntries(Object.entries(row).filter(([, v]) => v !== null))
  return {
    ...clean,
    amountCny: row.amountCny === null || row.amountCny === undefined ? null : Number(row.amountCny),
    evidenceLinks: JSON.parse(String(row.evidenceLinks || '[]')),
    version: Number(row.version ?? 1),
    dispatchVersion: Number(row.dispatchVersion ?? 0),
    feishuInstanceId: row.feishuInstanceId ? String(row.feishuInstanceId) : undefined,
  } as FinanceApproval
}

const approvalAuditFields = `record_id recordId,owner_open_id ownerOpenId,card_id cardId,
  finance_approval_id financeApprovalId,domain,scenario,applicant_open_id applicantOpenId,
  applicant_name applicantName,amount_cny amountCny,summary,boss_decision bossDecision,
  feishu_approval_code feishuApprovalCode,feishu_instance_id feishuInstanceId,
  sync_state syncState,sync_error syncError,version,approved_at approvedAt,
  synced_at syncedAt,created_at createdAt,updated_at updatedAt`

function decodeApprovalAudit(row: Record<string, unknown>): ApprovalAuditRecord {
  const clean = Object.fromEntries(Object.entries(row).filter(([, v]) => v !== null))
  return {
    ...clean,
    amountCny: row.amountCny === null || row.amountCny === undefined ? null : Number(row.amountCny),
    feishuApprovalCode: String(row.feishuApprovalCode ?? ''),
    feishuInstanceId: String(row.feishuInstanceId ?? ''),
    syncError: String(row.syncError ?? ''),
    version: Number(row.version ?? 1),
  } as ApprovalAuditRecord
}

function utc8DateStamp(now = new Date()) {
  const shifted = new Date(now.getTime() + 8 * 3600_000)
  return shifted.toISOString().slice(0, 10).replaceAll('-', '')
}

export class FinanceRepository {
  private readonly store: Pick<Store, 'db' | 'getCard'>

  constructor(store: Pick<Store, 'db' | 'getCard'>) { this.store = store }

  findFinanceAnomalies(ownerOpenId: string): Array<{ approvalId: string, issue: string }> {
    const anomalies: Array<{ approvalId: string, issue: string }> = []
    const multiOpen = this.store.db.prepare(`SELECT json_extract(payload_json,'$.financeApproval.approvalId') approvalId, count(*) cnt
      FROM pending_cards
      WHERE state='open' AND json_extract(payload_json,'$.financeApproval.approvalId') IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM finance_approvals fa
        WHERE fa.approval_id = json_extract(payload_json,'$.financeApproval.approvalId') AND fa.owner_open_id=?
      )
      GROUP BY approvalId HAVING cnt > 1`).all(ownerOpenId) as Array<{ approvalId: string, cnt: number }>
    for (const row of multiOpen) {
      anomalies.push({ approvalId: row.approvalId, issue: `存在 ${row.cnt} 张有效财务执行卡，请立即核对并作废旧卡` })
    }
    const hasOutbox = !!this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='outbox'").get()
    const unpushed = this.store.db.prepare(`SELECT approval_id approvalId, finance_open_id financeOpenId
      FROM finance_approvals
      WHERE owner_open_id=? AND status='pending_finance' AND finance_open_id!='' AND finance_message_id IS NULL`)
      .all(ownerOpenId) as Array<{ approvalId: string, financeOpenId: string }>
    for (const row of unpushed) {
      if (hasOutbox) {
        const queued = this.store.db.prepare(`SELECT 1 FROM outbox
          WHERE aggregate_id=? AND effect_type='finance_dispatch' AND state IN ('pending','retry_wait','sending') LIMIT 1`)
          .get(row.approvalId)
        if (queued) continue
      }
      anomalies.push({ approvalId: row.approvalId, issue: '待财务打款但尚未送达财务飞书，可在「财务台账」一键补发' })
    }
    return anomalies
  }

  createFinanceApproval(input: {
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
    financeOpenId?: string
    financeName?: string
  }): { approval: FinanceApproval, created: boolean } {
    return runInTransaction(this.store.db, () => {
      const existing = this.store.db.prepare(`SELECT ${financeApprovalFields} FROM finance_approvals WHERE card_id=?`)
        .get(input.cardId) as Record<string, unknown> | undefined
      if (existing) {
        return { approval: decodeFinanceApproval(existing), created: false }
      }
      const now = new Date()
      const stamp = utc8DateStamp(now)
      const prefix = `APV-${stamp}-`
      const last = this.store.db.prepare(
        'SELECT MAX(CAST(substr(approval_id, ?) AS INTEGER)) maxSeq FROM finance_approvals WHERE approval_id LIKE ?',
      ).get(prefix.length + 1, prefix + '%') as { maxSeq?: number | null } | undefined
      const seq = last?.maxSeq ? Number(last.maxSeq) + 1 : 1
      const approvalId = prefix + String(seq).padStart(3, '0')
      const iso = now.toISOString()
      this.store.db.prepare(`INSERT INTO finance_approvals (
        approval_id, owner_open_id, card_id, domain, scenario,
        applicant_open_id, applicant_name, amount_cny, summary, original_text,
        evidence_links_json, boss_decision, approved_at, finance_open_id, finance_name,
        finance_card_id, finance_message_id, status, voucher_note, handled_by,
        handled_at, created_at, updated_at, version, dispatch_version, feishu_instance_id
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(
          approvalId, input.ownerOpenId, input.cardId, input.domain, input.scenario.slice(0, 60),
          input.applicantOpenId, input.applicantName.slice(0, 60), input.amountCny,
          input.summary.slice(0, 400), input.originalText.slice(0, 1200),
          JSON.stringify(input.evidenceLinks.slice(0, 20)), input.bossDecision.slice(0, 800),
          iso, input.financeOpenId || '', input.financeName || '', null, null,
          'pending_finance', '', '', null, iso, iso, 1, 0, '',
        )
      const row = this.store.db.prepare(`SELECT ${financeApprovalFields} FROM finance_approvals WHERE approval_id=?`)
        .get(approvalId) as Record<string, unknown>
      return { approval: decodeFinanceApproval(row), created: true }
    })
  }

  createApprovalAuditRecord(input: {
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
    syncState?: ApprovalAuditSyncState
  }): { record: ApprovalAuditRecord, created: boolean } {
    return runInTransaction(this.store.db, () => {
      const existing = this.store.db.prepare(`SELECT ${approvalAuditFields} FROM approval_audit_records WHERE card_id=?`)
        .get(input.cardId) as Record<string, unknown> | undefined
      if (existing) return { record: decodeApprovalAudit(existing), created: false }
      const now = new Date()
      const stamp = utc8DateStamp(now)
      let recordId = input.financeApprovalId?.trim() || ''
      if (!recordId) {
        const prefix = `KR-${stamp}-`
        const last = this.store.db.prepare(
          'SELECT MAX(CAST(substr(record_id, ?) AS INTEGER)) maxSeq FROM approval_audit_records WHERE record_id LIKE ?',
        ).get(prefix.length + 1, prefix + '%') as { maxSeq?: number | null } | undefined
        const seq = last?.maxSeq ? Number(last.maxSeq) + 1 : 1
        recordId = prefix + String(seq).padStart(3, '0')
      }
      const iso = now.toISOString()
      const state: ApprovalAuditSyncState = input.syncState ?? 'pending'
      this.store.db.prepare(`INSERT INTO approval_audit_records(
        record_id, owner_open_id, card_id, finance_approval_id, domain, scenario,
        applicant_open_id, applicant_name, amount_cny, summary, boss_decision,
        feishu_approval_code, feishu_instance_id, sync_state, sync_error, version,
        approved_at, synced_at, created_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        recordId, input.ownerOpenId, input.cardId, input.financeApprovalId ?? null,
        input.domain, input.scenario.slice(0, 60), input.applicantOpenId,
        input.applicantName.slice(0, 60), input.amountCny, input.summary.slice(0, 400),
        input.bossDecision.slice(0, 800), '', '', state, '', 1, iso, null, iso, iso,
      )
      const row = this.store.db.prepare(`SELECT ${approvalAuditFields} FROM approval_audit_records WHERE record_id=?`)
        .get(recordId) as Record<string, unknown>
      return { record: decodeApprovalAudit(row), created: true }
    })
  }

  getApprovalAuditById(ownerOpenId: string, recordId: string): ApprovalAuditRecord | undefined {
    const row = this.store.db.prepare(`SELECT ${approvalAuditFields} FROM approval_audit_records WHERE owner_open_id=? AND record_id=?`)
      .get(ownerOpenId, recordId) as Record<string, unknown> | undefined
    return row ? decodeApprovalAudit(row) : undefined
  }

  getApprovalAuditByFinanceId(ownerOpenId: string, financeApprovalId: string): ApprovalAuditRecord | undefined {
    const row = this.store.db.prepare(`SELECT ${approvalAuditFields} FROM approval_audit_records WHERE owner_open_id=? AND finance_approval_id=?`)
      .get(ownerOpenId, financeApprovalId) as Record<string, unknown> | undefined
    return row ? decodeApprovalAudit(row) : undefined
  }

  getApprovalAuditByCardId(ownerOpenId: string, cardId: string): ApprovalAuditRecord | undefined {
    const row = this.store.db.prepare(`SELECT ${approvalAuditFields} FROM approval_audit_records WHERE owner_open_id=? AND card_id=?`)
      .get(ownerOpenId, cardId) as Record<string, unknown> | undefined
    return row ? decodeApprovalAudit(row) : undefined
  }

  listApprovalAuditRecords(ownerOpenId: string, limit = 100): ApprovalAuditRecord[] {
    return (this.store.db.prepare(`SELECT ${approvalAuditFields} FROM approval_audit_records
      WHERE owner_open_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(ownerOpenId, limit) as Array<Record<string, unknown>>).map(decodeApprovalAudit)
  }

  markApprovalAuditSynced(recordId: string, feishuApprovalCode: string, feishuInstanceId: string, expectedVersion?: number): ApprovalAuditRecord | undefined {
    return runInTransaction(this.store.db, () => {
      const iso = new Date().toISOString()
      const changed = expectedVersion !== undefined
        ? this.store.db.prepare(`UPDATE approval_audit_records
            SET feishu_approval_code=?, feishu_instance_id=?, sync_state='synced', sync_error='', synced_at=?, updated_at=?
            WHERE record_id=? AND version=?`).run(feishuApprovalCode, feishuInstanceId, iso, iso, recordId, expectedVersion).changes
        : this.store.db.prepare(`UPDATE approval_audit_records
            SET feishu_approval_code=?, feishu_instance_id=?, sync_state='synced', sync_error='', synced_at=?, updated_at=?
            WHERE record_id=?`).run(feishuApprovalCode, feishuInstanceId, iso, iso, recordId).changes
      if (changed !== 1) return undefined
      const row = this.store.db.prepare(`SELECT ${approvalAuditFields} FROM approval_audit_records WHERE record_id=?`)
        .get(recordId) as Record<string, unknown> | undefined
      if (!row) return undefined
      const rec = decodeApprovalAudit(row)
      if (rec.financeApprovalId) {
        this.store.db.prepare('UPDATE finance_approvals SET feishu_instance_id=?, updated_at=? WHERE approval_id=?')
          .run(feishuInstanceId, iso, rec.financeApprovalId)
      }
      return rec
    })
  }

  markApprovalAuditFailed(recordId: string, error: string, state: 'pending' | 'failed' = 'failed', expectedVersion?: number) {
    const iso = new Date().toISOString()
    if (expectedVersion !== undefined) {
      this.store.db.prepare(`UPDATE approval_audit_records SET sync_state=?, sync_error=?, updated_at=? WHERE record_id=? AND version=?`)
        .run(state, error.slice(0, 400), iso, recordId, expectedVersion)
      return
    }
    this.store.db.prepare(`UPDATE approval_audit_records SET sync_state=?, sync_error=?, updated_at=? WHERE record_id=?`)
      .run(state, error.slice(0, 400), iso, recordId)
  }

  bumpApprovalAuditVersion(recordId: string): ApprovalAuditRecord | undefined {
    return runInTransaction(this.store.db, () => {
      const iso = new Date().toISOString()
      this.store.db.prepare(`UPDATE approval_audit_records SET version=version+1, sync_state='pending', sync_error='', updated_at=? WHERE record_id=?`)
        .run(iso, recordId)
      const row = this.store.db.prepare(`SELECT ${approvalAuditFields} FROM approval_audit_records WHERE record_id=?`)
        .get(recordId) as Record<string, unknown> | undefined
      return row ? decodeApprovalAudit(row) : undefined
    })
  }

  getFinanceApproval(ownerOpenId: string, approvalId: string): FinanceApproval | undefined {
    const row = this.store.db.prepare(`SELECT ${financeApprovalFields} FROM finance_approvals WHERE owner_open_id=? AND approval_id=?`)
      .get(ownerOpenId, approvalId) as Record<string, unknown> | undefined
    return row ? decodeFinanceApproval(row) : undefined
  }

  getFinanceApprovalById(approvalId: string): FinanceApproval | undefined {
    const row = this.store.db.prepare(`SELECT ${financeApprovalFields} FROM finance_approvals WHERE approval_id=?`)
      .get(approvalId) as Record<string, unknown> | undefined
    return row ? decodeFinanceApproval(row) : undefined
  }

  getFinanceApprovalByCardId(ownerOpenId: string, cardId: string): FinanceApproval | undefined {
    const row = this.store.db.prepare(`SELECT ${financeApprovalFields} FROM finance_approvals WHERE owner_open_id=? AND card_id=?`)
      .get(ownerOpenId, cardId) as Record<string, unknown> | undefined
    return row ? decodeFinanceApproval(row) : undefined
  }

  listFinanceApprovals(ownerOpenId: string, limit = 100): FinanceApproval[] {
    return this.store.db.prepare(`SELECT ${financeApprovalFields} FROM finance_approvals WHERE owner_open_id=?
      ORDER BY CASE status WHEN 'pending_finance' THEN 0 WHEN 'returned' THEN 1 WHEN 'paid' THEN 2 ELSE 3 END,
      created_at DESC, rowid DESC LIMIT ?`).all(ownerOpenId, limit)
      .map(row => decodeFinanceApproval(row as Record<string, unknown>))
  }

  prepareFinanceDispatch(input: {
    ownerOpenId: string
    approvalId: string
    financeOpenId: string
    financeName: string
    financeCard: PendingCard
  }): FinanceDispatchPrepareResult {
    return runInTransaction(this.store.db, () => {
      const existingRow = this.store.db.prepare(`SELECT ${financeApprovalFields} FROM finance_approvals WHERE owner_open_id=? AND approval_id=?`)
        .get(input.ownerOpenId, input.approvalId) as Record<string, unknown> | undefined
      if (!existingRow) {
        return { ok: false, reason: 'not_found' }
      }
      const existing = decodeFinanceApproval(existingRow)
      if (existing.status === 'paid' || existing.status === 'cancelled') {
        return { ok: false, reason: 'terminal', approval: existing }
      }

      let closedPrevCard: PendingCard | undefined
      if (existing.financeCardId) {
        const prev = this.store.getCard(existing.financeCardId)
        if (prev && prev.state === 'open') {
          this.store.db.prepare("UPDATE pending_cards SET state='closed',body=?,updated_at=datetime('now') WHERE card_id=? AND state='open'")
            .run(`已重新派发至最新财务执行单（${existing.approvalId}），本卡片已失效。`, prev.cardId)
          closedPrevCard = this.store.getCard(prev.cardId)
        }
      }

      const nextDispatchVersion = existing.dispatchVersion + 1
      const c: PendingCard = {
        ...input.financeCard,
        payload: {
          ...input.financeCard.payload,
          financeApproval: input.financeCard.payload.financeApproval
            ? { ...input.financeCard.payload.financeApproval, dispatchVersion: nextDispatchVersion }
            : undefined,
        },
      }
      this.store.db.prepare(`INSERT INTO pending_cards VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'),datetime('now'))`)
        .run(c.cardId, c.messageId ?? null, c.kind, c.targetOpenId, c.domain, c.issueType, c.title, c.body,
          JSON.stringify(c.options), c.recommendIndex, JSON.stringify(c.payload), c.state,
          c.choiceIndex ?? null, c.freeText ?? null, c.sessionId ?? null, c.hopCount)

      const now = new Date().toISOString()
      const changed = this.store.db.prepare(`UPDATE finance_approvals
        SET finance_open_id=?, finance_name=?, finance_card_id=?, finance_message_id=NULL,
            status='pending_finance', version=version+1, dispatch_version=?, updated_at=?
        WHERE owner_open_id=? AND approval_id=? AND status IN ('pending_finance','returned') AND version=?`)
        .run(input.financeOpenId, input.financeName, c.cardId, nextDispatchVersion, now,
          input.ownerOpenId, input.approvalId, existing.version).changes
      if (changed !== 1) {
        return { ok: false, reason: 'terminal', approval: this.getFinanceApproval(input.ownerOpenId, input.approvalId) }
      }
      const updated = this.getFinanceApproval(input.ownerOpenId, input.approvalId)!
      return { ok: true, approval: updated, closedPrevCard }
    })
  }

  // 仅回填外部消息 ID，绝不修改审批状态（防止迟到回执复活已付款或已作废单据）。
  bindFinanceMessageId(approvalId: string, financeCardId: string, financeMessageId: string): FinanceApproval | undefined {
    const changed = this.store.db.prepare(`UPDATE finance_approvals
      SET finance_message_id=?, updated_at=?
      WHERE approval_id=? AND finance_card_id=?`)
      .run(financeMessageId, new Date().toISOString(), approvalId, financeCardId).changes
    return changed === 1 ? this.getFinanceApprovalById(approvalId) : undefined
  }

  updateFinanceApprovalStatus(
    approvalId: string,
    status: FinanceApprovalStatus,
    voucherNote: string,
    handledBy: string,
    opts: { expectedVersion?: number, activeCardId?: string, requireFinanceOpenId?: string, ownerOpenId?: string } = {},
  ): FinanceStatusUpdateResult {
    return runInTransaction(this.store.db, () => {
      const row = (opts.ownerOpenId
        ? this.store.db.prepare(`SELECT ${financeApprovalFields} FROM finance_approvals WHERE owner_open_id=? AND approval_id=?`).get(opts.ownerOpenId, approvalId)
        : this.store.db.prepare(`SELECT ${financeApprovalFields} FROM finance_approvals WHERE approval_id=?`).get(approvalId)
      ) as Record<string, unknown> | undefined
      if (!row) {
        return { ok: false, reason: 'not_found' }
      }
      const current = decodeFinanceApproval(row)
      if (current.status === 'paid' || current.status === 'cancelled') {
        return { ok: false, reason: 'terminal', approval: current }
      }
      if (opts.activeCardId) {
        if (current.status !== 'pending_finance' || current.financeCardId !== opts.activeCardId) {
          return { ok: false, reason: 'stale_card', approval: current }
        }
        if (opts.requireFinanceOpenId && current.financeOpenId !== opts.requireFinanceOpenId) {
          return { ok: false, reason: 'unauthorized', approval: current }
        }
      }
      if (opts.expectedVersion !== undefined && current.version !== opts.expectedVersion) {
        return { ok: false, reason: 'conflict', approval: current }
      }
      const now = new Date().toISOString()
      const changed = this.store.db.prepare(`UPDATE finance_approvals
        SET status=?, voucher_note=?, handled_by=?, handled_at=?, version=version+1, updated_at=?
        WHERE approval_id=? AND status IN ('pending_finance','returned') AND version=?
          AND (? IS NULL OR (status='pending_finance' AND finance_card_id=?))`)
        .run(status, voucherNote.trim().slice(0, 600), handledBy, now, now,
          approvalId, current.version, opts.activeCardId ?? null, opts.activeCardId ?? null).changes
      if (changed !== 1) {
        return { ok: false, reason: 'conflict', approval: this.getFinanceApprovalById(approvalId) }
      }
      const updated = this.getFinanceApprovalById(approvalId)!
      return { ok: true, approval: updated }
    })
  }

  appendFinanceNote(approvalId: string, note: string, handledBy: string, activeCardId?: string): FinanceApproval | undefined {
    const now = new Date().toISOString()
    const existing = this.getFinanceApprovalById(approvalId)
    if (!existing || existing.status !== 'pending_finance') return undefined
    if (activeCardId && existing.financeCardId !== activeCardId) return undefined
    const merged = existing.voucherNote ? `${existing.voucherNote}\n${note.trim()}` : note.trim()
    const changed = this.store.db.prepare(`UPDATE finance_approvals
      SET voucher_note=?, handled_by=?, updated_at=?
      WHERE approval_id=? AND status='pending_finance' AND (? IS NULL OR finance_card_id=?)`)
      .run(merged.slice(0, 600), handledBy, now, approvalId, activeCardId ?? null, activeCardId ?? null).changes
    return changed ? this.getFinanceApprovalById(approvalId) : undefined
  }

  financeSummary(ownerOpenId: string) {
    const row = this.store.db.prepare(`SELECT
      count(*) FILTER(WHERE status='pending_finance') pendingCount,
      COALESCE(SUM(CASE WHEN status='pending_finance' THEN COALESCE(amount_cny,0) ELSE 0 END), 0) pendingAmount,
      count(*) FILTER(WHERE status='paid') paidCount,
      COALESCE(SUM(CASE WHEN status='paid' THEN COALESCE(amount_cny,0) ELSE 0 END), 0) paidAmount,
      count(*) FILTER(WHERE status='returned') returnedCount
      FROM finance_approvals WHERE owner_open_id=?`).get(ownerOpenId) as Record<string, number>
    return {
      pendingCount: Number(row.pendingCount || 0),
      pendingAmount: Math.round(Number(row.pendingAmount || 0) * 100) / 100,
      paidCount: Number(row.paidCount || 0),
      paidAmount: Math.round(Number(row.paidAmount || 0) * 100) / 100,
      returnedCount: Number(row.returnedCount || 0),
    }
  }
}
