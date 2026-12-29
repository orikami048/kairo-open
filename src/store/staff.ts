import { randomUUID } from 'node:crypto'
import { runInTransaction } from '../inbox.ts'
import type { Domain, IssueType } from '../knowledge.ts'
import type { PersonNameSource, PersonProfile, StaffPrefStatus, StaffIntake, StaffThreadTurn, StaffPreference, Task, StaffMessageKind, StaffMessage, StaffThreadSummary } from './types.ts'
import { getUserRole, isPlaceholderStaffName, LOCAL_BOSS_ID } from './types.ts'
import type { Store } from '../store.ts'

function nameSourceRank(source: PersonNameSource | string | undefined, currentName: string, openId: string): number {
  if (source === 'manual') return 4
  if (source === 'feishu_contact') return 3
  if (source === 'alias') return 2
  if (source === 'placeholder') return 1
  // 历史未标记来源的非占位姓名（可能是旧版老板手动备注）保守视为高优先级，绝不被通讯录静默覆盖
  return isPlaceholderStaffName(currentName, openId) ? 1 : 4
}

export class StaffRepository {
  private readonly store: Pick<Store, 'db'>

  constructor(store: Pick<Store, 'db'>) { this.store = store }

  getPersonName(openId: string): string | undefined {
    const row = this.store.db.prepare('SELECT name FROM people_permissions WHERE open_id=?').get(openId) as { name?: string } | undefined
    const name = (row?.name || '').trim()
    return name && name !== openId ? name : undefined
  }

  getPersonProfile(openId: string): PersonProfile | undefined {
    const row = this.store.db.prepare(`SELECT open_id openId, name, name_source nameSource,
      name_lookup_status nameLookupStatus, name_lookup_error nameLookupError, name_lookup_at nameLookupAt
      FROM people_permissions WHERE open_id=?`).get(openId) as Record<string, unknown> | undefined
    if (!row) return undefined
    const name = String(row.name || '').trim()
    return {
      openId: String(row.openId || openId),
      name: name && name !== openId ? name : '',
      nameSource: String(row.nameSource || '') as PersonNameSource,
      nameLookupStatus: String(row.nameLookupStatus || ''),
      nameLookupError: String(row.nameLookupError || ''),
      nameLookupAt: row.nameLookupAt ? String(row.nameLookupAt) : null,
    }
  }

  recordPersonLookupDiag(openId: string, status: string, error = '') {
    if (!openId) return
    const cleanStatus = status.trim().slice(0, 40)
    const cleanError = error.trim().slice(0, 300)
    this.store.db.prepare(`INSERT INTO people_permissions(
      open_id, name, role, allowed_domains_json, updated_at, name_source, name_lookup_status, name_lookup_error, name_lookup_at
    ) VALUES (?, ?, 'staff', '[]', datetime('now'), '', ?, ?, datetime('now'))
    ON CONFLICT(open_id) DO UPDATE SET
      name_lookup_status=excluded.name_lookup_status,
      name_lookup_error=excluded.name_lookup_error,
      name_lookup_at=excluded.name_lookup_at`).run(openId, openId, cleanStatus, cleanError)
  }

  recordPerson(id: string, person: ReturnType<typeof getUserRole>) {
    const existing = this.store.db.prepare('SELECT name, name_source nameSource FROM people_permissions WHERE open_id=?')
      .get(id) as { name?: string, nameSource?: string } | undefined
    const incomingName = (person.name || '').trim()
    const incomingSource: PersonNameSource = !incomingName || isPlaceholderStaffName(incomingName, id)
      ? 'placeholder'
      : (person.whitelisted ? 'alias' : '')
    let finalName = incomingName || id
    let finalSource: PersonNameSource = incomingSource
    if (existing) {
      const prevName = (existing.name || '').trim()
      const prevSource = (existing.nameSource || '') as PersonNameSource
      const prevRank = nameSourceRank(prevSource, prevName, id)
      const nextRank = incomingName && incomingName !== id
        ? (incomingSource === 'placeholder' ? 1 : incomingSource === 'alias' ? 2 : 3)
        : 0
      if (prevName && prevName !== id && prevRank >= nextRank) {
        finalName = prevName
        finalSource = prevSource
      }
    }
    this.store.db.prepare(`INSERT INTO people_permissions(open_id,name,role,allowed_domains_json,updated_at,name_source)
      VALUES (?,?,?,?,datetime('now'),?) ON CONFLICT(open_id) DO UPDATE SET
      name=excluded.name,
      name_source=excluded.name_source,
      role=excluded.role,allowed_domains_json=excluded.allowed_domains_json,updated_at=excluded.updated_at`)
      .run(id, finalName, person.role, JSON.stringify(person.allowedDomains), finalSource)
  }

  // 保存或更新员工显示姓名（遵守 manual > feishu_contact > alias > placeholder 优先级），同步回填历史汇报、财务台账与活跃协同
  setPersonName(openId: string, rawName: string, source: PersonNameSource = 'manual'): boolean {
    const name = rawName.trim().slice(0, 40)
    if (!openId || !name || name === openId) return false
    const effectiveSource: PersonNameSource = source || (isPlaceholderStaffName(name, openId) ? 'placeholder' : 'manual')
    return runInTransaction(this.store.db, () => {
      const existing = this.store.db.prepare('SELECT name, name_source nameSource FROM people_permissions WHERE open_id=?')
        .get(openId) as { name?: string, nameSource?: string } | undefined
      const prevName = (existing?.name || '').trim()
      const prevSource = (existing?.nameSource || '') as PersonNameSource
      if (existing && prevName && prevName !== openId) {
        const prevRank = nameSourceRank(prevSource, prevName, openId)
        const nextRank = nameSourceRank(effectiveSource, name, openId)
        if (nextRank < prevRank) return false
        if (nextRank === prevRank && effectiveSource !== 'manual' && effectiveSource !== prevSource) return false
      }
      this.store.db.prepare(`INSERT INTO people_permissions(
          open_id,name,role,allowed_domains_json,updated_at,name_source,name_lookup_status,name_lookup_error,name_lookup_at
        ) VALUES (?,?,'staff','[]',datetime('now'),?,?,?,CASE WHEN ?='feishu_contact' THEN datetime('now') ELSE NULL END)
        ON CONFLICT(open_id) DO UPDATE SET
          name=excluded.name,
          name_source=excluded.name_source,
          name_lookup_status=CASE WHEN excluded.name_source='feishu_contact' THEN 'ok' ELSE people_permissions.name_lookup_status END,
          name_lookup_error=CASE WHEN excluded.name_source='feishu_contact' THEN '' ELSE people_permissions.name_lookup_error END,
          name_lookup_at=CASE WHEN excluded.name_source='feishu_contact' THEN datetime('now') ELSE people_permissions.name_lookup_at END,
          updated_at=excluded.updated_at`)
        .run(
          openId, name, effectiveSource,
          effectiveSource === 'feishu_contact' ? 'ok' : '',
          '',
          effectiveSource,
        )
      // 仅更新结构化 owner_name，并仅替换全局唯一 openId（绝不做 prevName 全局正文 replace，防止把「核对财务报表」改坏）
      this.store.db.prepare(`UPDATE topics_tasks
        SET owner_name=?, state_card=replace(state_card, ?, ?)
        WHERE owner_open_id=?`).run(name, openId, name, openId)
      const prevWasPlaceholder = !prevName || isPlaceholderStaffName(prevName, openId)
      if (prevWasPlaceholder && prevName && prevName !== openId) {
        this.store.db.prepare(`UPDATE finance_approvals
          SET applicant_name=?, updated_at=datetime('now')
          WHERE applicant_open_id=? AND (applicant_name='' OR applicant_name=? OR applicant_name=? OR applicant_name LIKE '员工(%')`)
          .run(name, openId, openId, prevName)
      } else {
        this.store.db.prepare(`UPDATE finance_approvals
          SET applicant_name=?, updated_at=datetime('now')
          WHERE applicant_open_id=? AND (applicant_name='' OR applicant_name=? OR applicant_name LIKE '员工(%')`)
          .run(name, openId, openId)
      }
      this.store.db.prepare(`UPDATE boss_dispatch_targets
        SET display_name=?, updated_at=datetime('now')
        WHERE employee_open_id=? AND dispatch_id IN (SELECT id FROM boss_dispatches WHERE status='active')`)
        .run(name, openId)
      return true
    })
  }

  listUnresolvedStaffIds(limit = 50): string[] {
    const rows = this.store.db.prepare(`SELECT openId, COALESCE(p.name, '') name, COALESCE(p.name_source, '') nameSource FROM (
        SELECT t.owner_open_id openId, MAX(t.updated_at) lastAt
        FROM topics_tasks t
        WHERE t.owner_open_id LIKE 'ou_%'
        GROUP BY t.owner_open_id
        UNION
        SELECT m.employee_open_id openId, MAX(m.created_at) lastAt
        FROM staff_messages m
        WHERE m.employee_open_id LIKE 'ou_%'
        GROUP BY m.employee_open_id
        UNION
        SELECT open_id openId, COALESCE(updated_at, '') lastAt
        FROM people_permissions
        WHERE open_id LIKE 'ou_%' AND role='staff'
      ) u
      LEFT JOIN people_permissions p ON p.open_id = u.openId
      GROUP BY openId
      ORDER BY MAX(lastAt) DESC`).all() as Array<{ openId: string, name: string, nameSource: string }>
    const out: string[] = []
    for (const r of rows) {
      if (r.nameSource === 'manual' || r.nameSource === 'feishu_contact') continue
      if (isPlaceholderStaffName(r.name, r.openId)) {
        out.push(r.openId)
        if (out.length >= limit) break
      }
    }
    return out
  }

  staffMessageSeq(): number {
    const row = this.store.db.prepare('SELECT COALESCE(MAX(rowid), 0) seq FROM staff_messages').get() as { seq?: number } | undefined
    return Number(row?.seq ?? 0)
  }

  addStaffMessage(input: {
    id?: string
    employeeOpenId: string
    direction: 'in' | 'out'
    kind?: StaffMessageKind
    domain?: string
    issueType?: string
    verifyStatus?: string
    risk?: 'normal' | 'redline'
    text: string
    evidenceLinks?: string[]
    cardId?: string
    createdAt?: string
  }) {
    const text = input.text.trim()
    if (!input.employeeOpenId || !text) return
    const id = input.id || randomUUID().replaceAll('-', '')
    this.store.db.prepare(`INSERT INTO staff_messages(
      id, employee_open_id, direction, kind, domain, issue_type, verify_status, risk, text, evidence_links_json, card_id, created_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,COALESCE(?, datetime('now')))
    ON CONFLICT(id) DO UPDATE SET
      text=excluded.text, verify_status=excluded.verify_status, risk=excluded.risk,
      evidence_links_json=excluded.evidence_links_json, card_id=COALESCE(excluded.card_id, staff_messages.card_id)`).run(
      id,
      input.employeeOpenId,
      input.direction,
      input.kind ?? (input.direction === 'in' ? 'report' : 'system'),
      input.domain ?? '综合',
      input.issueType ?? '',
      input.verifyStatus ?? '',
      input.risk ?? 'normal',
      text.slice(0, 4000),
      JSON.stringify(input.evidenceLinks ?? []),
      input.cardId ?? null,
      input.createdAt ?? null,
    )
  }

  listStaffThreads(opts: { ownerOpenId?: string, status?: string, query?: string, limit?: number } = {}): StaffThreadSummary[] {
    const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 100)))
    const status = opts.status && opts.status !== '全部' ? opts.status : ''
    const q = (opts.query || '').trim().toLowerCase()

    const rows = this.store.db.prepare(`SELECT
      m.employee_open_id employeeOpenId,
      COALESCE(NULLIF(NULLIF(p.name, ''), m.employee_open_id), '') name,
      COALESCE(p.name_source, '') nameSource,
      COALESCE(p.name_lookup_status, '') nameLookupStatus,
      COALESCE(p.name_lookup_error, '') nameLookupError,
      COUNT(*) messageCount,
      SUM(CASE WHEN m.direction = 'in' THEN 1 ELSE 0 END) reportCount,
      SUM(CASE WHEN m.direction = 'in' AND m.verify_status = 'in_progress' THEN 1 ELSE 0 END) inProgressCount,
      SUM(CASE WHEN m.direction = 'in' AND m.verify_status = 'unverified_claim' THEN 1 ELSE 0 END) unverifiedCount,
      SUM(CASE WHEN m.direction = 'in' AND m.verify_status = 'blocked' THEN 1 ELSE 0 END) blockedCount,
      SUM(CASE WHEN m.direction = 'in' AND m.verify_status = 'verified' THEN 1 ELSE 0 END) verifiedCount,
      MAX(m.created_at) lastAt,
      MAX(m.rowid) lastRowId
      FROM staff_messages m
      LEFT JOIN people_permissions p ON p.open_id = m.employee_open_id
      GROUP BY m.employee_open_id
      ORDER BY lastAt DESC, lastRowId DESC`).all() as Array<Record<string, unknown>>

    const openCardsByEmp = new Map<string, number>()
    const openCardRows = opts.ownerOpenId
      ? this.store.db.prepare(`SELECT json_extract(payload_json, '$.staffRequest.employeeOpenId') empId, COUNT(*) c
          FROM pending_cards
          WHERE state='open' AND (target_open_id=? OR target_open_id=?)
            AND json_extract(payload_json, '$.staffRequest.employeeOpenId') IS NOT NULL
          GROUP BY empId`).all(opts.ownerOpenId, LOCAL_BOSS_ID) as Array<{ empId: string, c: number }>
      : this.store.db.prepare(`SELECT json_extract(payload_json, '$.staffRequest.employeeOpenId') empId, COUNT(*) c
          FROM pending_cards
          WHERE state='open' AND json_extract(payload_json, '$.staffRequest.employeeOpenId') IS NOT NULL
          GROUP BY empId`).all() as Array<{ empId: string, c: number }>
    for (const r of openCardRows) {
      if (r.empId) openCardsByEmp.set(String(r.empId), Number(r.c))
    }

    const matchQueryStmt = q
      ? this.store.db.prepare(`SELECT 1 FROM staff_messages
          WHERE employee_open_id=? AND (lower(text) LIKE ? OR lower(domain) LIKE ? OR lower(issue_type) LIKE ?) LIMIT 1`)
      : undefined
    const latestStmt = this.store.db.prepare(`SELECT text, direction, kind, domain, issue_type issueType, verify_status verifyStatus, created_at createdAt
      FROM staff_messages WHERE employee_open_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1`)

    const results: StaffThreadSummary[] = []
    for (const r of rows) {
      const employeeOpenId = String(r.employeeOpenId)
      const name = String(r.name || '')
      if (status) {
        const matched = (status === 'in_progress' && Number(r.inProgressCount) > 0)
          || (status === 'unverified_claim' && Number(r.unverifiedCount) > 0)
          || (status === 'blocked' && Number(r.blockedCount) > 0)
          || (status === 'verified' && Number(r.verifiedCount) > 0)
        if (!matched) continue
      }
      if (q) {
        const like = '%' + q + '%'
        const headMatch = name.toLowerCase().includes(q) || employeeOpenId.toLowerCase().includes(q)
        if (!headMatch && !matchQueryStmt!.get(employeeOpenId, like, like, like)) continue
      }
      const latest = latestStmt.get(employeeOpenId) as Record<string, unknown> | undefined
      results.push({
        employeeOpenId,
        name,
        nameSource: String(r.nameSource || '') as PersonNameSource,
        nameLookupStatus: String(r.nameLookupStatus || ''),
        nameLookupError: String(r.nameLookupError || ''),
        lastText: String(latest?.text || ''),
        lastDirection: (latest?.direction === 'out' ? 'out' : 'in'),
        lastKind: String(latest?.kind || 'report') as StaffMessageKind,
        lastAt: String(latest?.createdAt || r.lastAt || ''),
        lastDomain: String(latest?.domain || '综合'),
        lastIssueType: String(latest?.issueType || ''),
        lastVerifyStatus: String(latest?.verifyStatus || ''),
        messageCount: Number(r.messageCount ?? 0),
        reportCount: Number(r.reportCount ?? 0),
        inProgressCount: Number(r.inProgressCount ?? 0),
        unverifiedCount: Number(r.unverifiedCount ?? 0),
        blockedCount: Number(r.blockedCount ?? 0),
        verifiedCount: Number(r.verifiedCount ?? 0),
        openCardsCount: openCardsByEmp.get(employeeOpenId) ?? 0,
      })
      if (results.length >= limit) break
    }
    return results
  }

  listStaffMessages(
    employeeOpenId: string,
    opts: { beforeRowId?: number, limit?: number, status?: string, query?: string } = {},
  ): { employeeOpenId: string, name: string, messages: StaffMessage[], hasMore: boolean, nextBefore: number | null, total: number } {
    const limit = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 40)))
    const status = opts.status && opts.status !== '全部' ? opts.status : ''
    const q = (opts.query || '').trim().toLowerCase()
    const where: string[] = ['employee_open_id=?']
    const baseArgs: (string | number)[] = [employeeOpenId]
    if (status) {
      where.push("direction='in' AND verify_status=?")
      baseArgs.push(status)
    }
    if (q) {
      where.push('(lower(text) LIKE ? OR lower(domain) LIKE ? OR lower(issue_type) LIKE ?)')
      const like = '%' + q + '%'
      baseArgs.push(like, like, like)
    }
    const totalRow = this.store.db.prepare(`SELECT COUNT(*) c FROM staff_messages WHERE ${where.join(' AND ')}`).get(...baseArgs) as { c?: number }
    const total = Number(totalRow?.c ?? 0)

    const pageWhere = [...where]
    const pageArgs = [...baseArgs]
    if (opts.beforeRowId !== undefined && Number.isSafeInteger(opts.beforeRowId) && opts.beforeRowId > 0) {
      const anchor = this.store.db.prepare('SELECT created_at createdAt, rowid rowId FROM staff_messages WHERE rowid=?')
        .get(opts.beforeRowId) as { createdAt?: string, rowId?: number } | undefined
      if (anchor?.createdAt) {
        pageWhere.push('(created_at < ? OR (created_at = ? AND rowid < ?))')
        pageArgs.push(anchor.createdAt, anchor.createdAt, Number(anchor.rowId))
      } else {
        pageWhere.push('rowid < ?')
        pageArgs.push(opts.beforeRowId)
      }
    }
    pageArgs.push(limit + 1)

    const rawRows = this.store.db.prepare(`SELECT rowid rowId, id, employee_open_id employeeOpenId, direction, kind, domain,
      issue_type issueType, verify_status verifyStatus, risk, text, evidence_links_json evidenceLinks,
      card_id cardId, created_at createdAt
      FROM staff_messages
      WHERE ${pageWhere.join(' AND ')}
      ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(...pageArgs) as Array<Record<string, unknown>>

    const hasMore = rawRows.length > limit
    const slice = (hasMore ? rawRows.slice(0, limit) : rawRows).reverse()
    const messages: StaffMessage[] = slice.map(row => ({
      rowId: Number(row.rowId),
      id: String(row.id),
      employeeOpenId: String(row.employeeOpenId),
      direction: row.direction === 'out' ? 'out' : 'in',
      kind: String(row.kind || 'report') as StaffMessageKind,
      domain: String(row.domain || '综合'),
      issueType: String(row.issueType || ''),
      verifyStatus: String(row.verifyStatus || ''),
      risk: row.risk === 'redline' ? 'redline' : 'normal',
      text: String(row.text || ''),
      evidenceLinks: JSON.parse(String(row.evidenceLinks || '[]')),
      cardId: row.cardId ? String(row.cardId) : undefined,
      createdAt: String(row.createdAt || ''),
    }))
    const nextBefore = hasMore && messages.length ? messages[0].rowId : null
    return {
      employeeOpenId,
      name: this.getPersonName(employeeOpenId) ?? '',
      messages,
      hasMore,
      nextBefore,
      total,
    }
  }

  pendingReport(id: string, owner: string) {
    return this.store.db.prepare(`SELECT domain,issue_type issueType,latest_report text,risk FROM topics_tasks
      WHERE id=? AND owner_open_id=? AND verify_status='unverified_claim' AND parent_id IS NULL`)
      .get(id, owner) as { domain: Domain, issueType: IssueType, text: string, risk: Task['risk'] } | undefined
  }

  saveTask(t: Task) {
    this.store.db.prepare(`INSERT INTO topics_tasks VALUES (?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))
      ON CONFLICT(id) DO UPDATE SET state_card=excluded.state_card,latest_report=excluded.latest_report,
      evidence_links_json=excluded.evidence_links_json,verify_status=excluded.verify_status,
      status=excluded.status,risk=excluded.risk,updated_at=excluded.updated_at
      WHERE owner_open_id=excluded.owner_open_id AND domain=excluded.domain`)
      .run(t.id, t.parentId, t.domain, t.issueType, t.risk, t.ownerOpenId, t.ownerName,
        t.stateCard, t.latestReport, JSON.stringify(t.evidenceLinks), t.verifyStatus,
        t.verifyStatus === 'verified' ? 'done' : 'open')
    this.store.db.prepare(`UPDATE people_permissions SET active_task_count=(
      SELECT count(*) FROM topics_tasks WHERE owner_open_id=? AND status='open') WHERE open_id=?`)
      .run(t.ownerOpenId, t.ownerOpenId)
    this.addStaffMessage({
      id: 'task:' + t.id,
      employeeOpenId: t.ownerOpenId,
      direction: 'in',
      kind: 'report',
      domain: t.domain,
      issueType: t.issueType,
      verifyStatus: t.verifyStatus,
      risk: t.risk,
      text: t.latestReport,
      evidenceLinks: t.evidenceLinks,
    })
  }

  listTasks(limit = 50) {
    return this.store.db.prepare(`SELECT t.id,t.parent_id parentId,t.domain,t.issue_type issueType,t.risk,t.owner_open_id ownerOpenId,
      COALESCE(NULLIF(NULLIF(p.name,''),t.owner_open_id),t.owner_name) ownerName,
      t.state_card stateCard,t.latest_report latestReport,t.evidence_links_json evidenceLinks,
      t.verify_status verifyStatus,t.status,t.updated_at updatedAt
      FROM topics_tasks t
      LEFT JOIN people_permissions p ON p.open_id = t.owner_open_id
      ORDER BY t.updated_at DESC,t.rowid DESC LIMIT ?`)
      .all(limit).map(row => ({
        ...row, evidenceLinks: JSON.parse(String(row.evidenceLinks)),
      } as Task & { status: 'open' | 'done', updatedAt: string }))
  }

  expireStaleStaffIntakes(ownerOpenId: string, maxAgeMs = 24 * 60 * 60_000, now = Date.now()): number {
    const cutoff = new Date(now - maxAgeMs).toISOString()
    return Number(this.store.db.prepare('DELETE FROM staff_intakes WHERE owner_open_id=? AND updated_at<?')
      .run(ownerOpenId, cutoff).changes)
  }

  listStaffPreferences(ownerOpenId: string): StaffPreference[] {
    return this.store.db.prepare(`SELECT id, owner_open_id ownerOpenId, domain, scenario, action_label actionLabel,
      reply_template replyTemplate, hit_count hitCount, status, auto_count autoCount, last_sample lastSample,
      created_at createdAt, updated_at updatedAt FROM staff_preferences WHERE owner_open_id=?
      ORDER BY CASE status WHEN 'auto' THEN 0 WHEN 'offered' THEN 1 WHEN 'learning' THEN 2 WHEN 'paused' THEN 3 ELSE 4 END,
      auto_count DESC, hit_count DESC, updated_at DESC`).all(ownerOpenId) as unknown as StaffPreference[]
  }

  recordStaffChoice(ownerOpenId: string, domain: Domain, scenario: string, actionLabel: string, replyTemplate: string, sample: string) {
    const cleanScenario = scenario.trim().slice(0, 40) || '常规请示'
    const cleanAction = actionLabel.trim().slice(0, 60) || replyTemplate.trim().slice(0, 40)
    const cleanReply = replyTemplate.trim().slice(0, 1000)
    const cleanSample = sample.trim().slice(0, 200)
    const existing = this.store.db.prepare(`SELECT id, hit_count hitCount, status FROM staff_preferences
      WHERE owner_open_id=? AND domain=? AND scenario=? AND action_label=? LIMIT 1`)
      .get(ownerOpenId, domain, cleanScenario, cleanAction) as { id: string, hitCount: number, status: StaffPrefStatus } | undefined
    if (existing) {
      const nextCount = existing.hitCount + 1
      const shouldOffer = existing.status === 'learning' && nextCount >= 3
      const nextStatus: StaffPrefStatus = shouldOffer ? 'offered' : existing.status
      this.store.db.prepare(`UPDATE staff_preferences SET hit_count=?, status=?, reply_template=?, last_sample=?,
        updated_at=datetime('now') WHERE id=?`).run(nextCount, nextStatus, cleanReply, cleanSample, existing.id)
      const pref = this.getStaffPreference(ownerOpenId, existing.id)!
      return { pref, shouldOffer }
    }
    const id = randomUUID()
    this.store.db.prepare(`INSERT INTO staff_preferences VALUES (?,?,?,?,?,?,1,'learning',0,?,datetime('now'),datetime('now'))`)
      .run(id, ownerOpenId, domain, cleanScenario, cleanAction, cleanReply, cleanSample)
    return { pref: this.getStaffPreference(ownerOpenId, id)!, shouldOffer: false }
  }

  getStaffPreference(ownerOpenId: string, id: string): StaffPreference | undefined {
    return this.store.db.prepare(`SELECT id, owner_open_id ownerOpenId, domain, scenario, action_label actionLabel,
      reply_template replyTemplate, hit_count hitCount, status, auto_count autoCount, last_sample lastSample,
      created_at createdAt, updated_at updatedAt FROM staff_preferences WHERE owner_open_id=? AND id=?`)
      .get(ownerOpenId, id) as unknown as StaffPreference | undefined
  }

  setStaffPreferenceStatus(ownerOpenId: string, id: string, status: StaffPrefStatus, replyTemplate?: string) {
    const cleanReply = replyTemplate?.trim().slice(0, 1000)
    const changed = cleanReply
      ? this.store.db.prepare(`UPDATE staff_preferences SET status=?, reply_template=?, updated_at=datetime('now') WHERE owner_open_id=? AND id=?`)
        .run(status, cleanReply, ownerOpenId, id).changes
      : this.store.db.prepare(`UPDATE staff_preferences SET status=?, updated_at=datetime('now') WHERE owner_open_id=? AND id=?`)
        .run(status, ownerOpenId, id).changes
    return changed === 1 ? this.getStaffPreference(ownerOpenId, id) : undefined
  }

  recordStaffAutoHit(ownerOpenId: string, id: string, sample?: string) {
    this.store.db.prepare(`UPDATE staff_preferences SET auto_count=auto_count+1, last_sample=COALESCE(?,last_sample),
      updated_at=datetime('now') WHERE owner_open_id=? AND id=? AND status='auto'`)
      .run(sample ? sample.trim().slice(0, 200) : null, ownerOpenId, id)
  }

  deleteStaffPreference(ownerOpenId: string, id: string) {
    return this.store.db.prepare('DELETE FROM staff_preferences WHERE owner_open_id=? AND id=?').run(ownerOpenId, id).changes === 1
  }

  staffAutoTotal(ownerOpenId: string) {
    const row = this.store.db.prepare('SELECT COALESCE(SUM(auto_count),0) total FROM staff_preferences WHERE owner_open_id=?')
      .get(ownerOpenId) as { total: number } | undefined
    return Number(row?.total ?? 0)
  }

  getStaffIntake(ownerOpenId: string, employeeOpenId: string, maxAgeMs = 24 * 60 * 60 * 1000): StaffIntake | undefined {
    const row = this.store.db.prepare(`SELECT owner_open_id ownerOpenId, employee_open_id employeeOpenId, domain,
      issue_type issueType, messages_json messages, round, updated_at updatedAt
      FROM staff_intakes WHERE owner_open_id=? AND employee_open_id=?`).get(ownerOpenId, employeeOpenId) as
      { ownerOpenId: string, employeeOpenId: string, domain: Domain, issueType: IssueType, messages: string, round: number, updatedAt: string } | undefined
    if (!row) return undefined
    const age = Date.now() - Date.parse(row.updatedAt)
    if (!Number.isFinite(age) || age > maxAgeMs) {
      this.clearStaffIntake(ownerOpenId, employeeOpenId)
      return undefined
    }
    let parsed: unknown = []
    try { parsed = JSON.parse(row.messages) } catch { parsed = [] }
    const rawArr = Array.isArray(parsed) ? parsed : []
    const turns: StaffThreadTurn[] = []
    for (const item of rawArr) {
      if (typeof item === 'string' && item.trim()) {
        turns.push({ role: 'staff', text: item })
      } else if (item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string') {
        const obj = item as {
          role?: unknown, text: string, attachments?: unknown, localImages?: unknown,
          localFiles?: unknown, extractedTexts?: unknown, uninspectedAttachments?: unknown, at?: unknown,
        }
        const role = obj.role === 'secretary' ? 'secretary' : 'staff'
        const strArr = (v: unknown) => Array.isArray(v)
          ? v.filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
          : undefined
        const attachments = strArr(obj.attachments)
        const localImages = strArr(obj.localImages)
        const uninspectedAttachments = strArr(obj.uninspectedAttachments)
        const localFiles = Array.isArray(obj.localFiles)
          ? obj.localFiles.filter((f): f is { path: string, name: string } =>
              !!f && typeof f === 'object' && typeof (f as { path?: unknown }).path === 'string' && typeof (f as { name?: unknown }).name === 'string')
          : undefined
        const extractedTexts = Array.isArray(obj.extractedTexts)
          ? obj.extractedTexts.filter((e): e is { name: string, text: string } =>
              !!e && typeof e === 'object' && typeof (e as { name?: unknown }).name === 'string' && typeof (e as { text?: unknown }).text === 'string')
          : undefined
        turns.push({
          role,
          text: obj.text,
          ...(attachments?.length ? { attachments } : {}),
          ...(localImages?.length ? { localImages } : {}),
          ...(localFiles?.length ? { localFiles } : {}),
          ...(extractedTexts?.length ? { extractedTexts } : {}),
          ...(uninspectedAttachments?.length ? { uninspectedAttachments } : {}),
          ...(typeof obj.at === 'string' && obj.at ? { at: obj.at } : {}),
        })
      }
    }
    const messages = turns.filter(t => t.role === 'staff').map(t => t.text)
    return { ...row, messages, turns }
  }

  saveStaffIntake(
    ownerOpenId: string,
    employeeOpenId: string,
    domain: Domain,
    issueType: IssueType,
    items: Array<string | StaffThreadTurn>,
    round: number,
  ) {
    const turns: StaffThreadTurn[] = items.slice(-20).map(item =>
      typeof item === 'string'
        ? { role: 'staff' as const, text: item }
        : {
            role: item.role === 'secretary' ? 'secretary' as const : 'staff' as const,
            text: item.text,
            ...(item.attachments?.length ? { attachments: item.attachments.slice(0, 12) } : {}),
            ...(item.localImages?.length ? { localImages: item.localImages.slice(0, 6) } : {}),
            ...(item.localFiles?.length ? { localFiles: item.localFiles.slice(0, 4) } : {}),
            ...(item.extractedTexts?.length ? { extractedTexts: item.extractedTexts.slice(0, 4) } : {}),
            ...(item.uninspectedAttachments?.length ? { uninspectedAttachments: item.uninspectedAttachments.slice(0, 12) } : {}),
            ...(item.at ? { at: item.at } : {}),
          },
    )
    this.store.db.prepare(`INSERT INTO staff_intakes VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(owner_open_id, employee_open_id) DO UPDATE SET
      domain=excluded.domain, issue_type=excluded.issue_type, messages_json=excluded.messages_json,
      round=excluded.round, updated_at=excluded.updated_at`)
      .run(ownerOpenId, employeeOpenId, domain, issueType, JSON.stringify(turns), round, new Date().toISOString())
  }

  clearStaffIntake(ownerOpenId: string, employeeOpenId: string) {
    this.store.db.prepare('DELETE FROM staff_intakes WHERE owner_open_id=? AND employee_open_id=?').run(ownerOpenId, employeeOpenId)
  }
}
