import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { BusinessMemory, memorySchema } from './memory.ts'
import { conversationSchema, schema } from './store/schema.ts'
import { StaffRepository } from './store/staff.ts'
import { DispatchRepository } from './store/dispatch.ts'
import { FinanceRepository } from './store/finance.ts'
import { CardsRepository } from './store/cards.ts'
import { ConversationsRepository } from './store/conversations.ts'
import { TagsRepository } from './store/tags.ts'

export * from './store/types.ts'

export class Store {
  readonly db: DatabaseSync
  readonly dispatch: DispatchRepository
  readonly memory: BusinessMemory
  readonly baseDir: string
  private readonly temporary: boolean

  constructor(path = 'data/boss-agent.db', baseDir?: string) {
    this.temporary = path === ':memory:' && !baseDir
    this.baseDir = this.temporary ? mkdtempSync(join(tmpdir(), 'boss-test-')) : resolve(baseDir ?? '.')
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    this.db.exec(schema + memorySchema)
    this.dispatch = new DispatchRepository(this.db)
    const table = this.db.prepare("SELECT sql FROM sqlite_master WHERE name='web_conversations'").get()
    if (!String(table?.sql).includes("'dsh'")) {
      // 旧表缺少新助手的 CHECK 约束，原子迁移并保留会话顺序、消息关联及已有的 specialist_id/account_id 列。
      const prevCols = new Set(
        (this.db.prepare('PRAGMA table_info(web_conversations)').all() as Array<{ name: string }>).map(c => c.name),
      )
      const copyCols = ['rowid', 'id', 'owner', 'engine', 'title', 'updated']
      if (prevCols.has('specialist_id')) copyCols.push('specialist_id')
      if (prevCols.has('account_id')) copyCols.push('account_id')
      const colList = copyCols.join(',')
      try {
        this.db.exec(`BEGIN IMMEDIATE;
          ALTER TABLE web_conversations RENAME TO previous_web_conversations;
          DROP INDEX IF EXISTS conversations_by_owner;
          DROP INDEX IF EXISTS conversations_by_specialist;
          DROP INDEX IF EXISTS conversations_by_specialist_account;
          ${conversationSchema}
          INSERT INTO web_conversations(${colList})
            SELECT ${colList} FROM previous_web_conversations;
          DROP TABLE previous_web_conversations;
          COMMIT;`)
      } catch (error) { if (this.db.isTransaction) this.db.exec('ROLLBACK'); this.db.close(); throw error }
    }
    const convCols = new Set(
      (this.db.prepare('PRAGMA table_info(web_conversations)').all() as Array<{ name: string }>).map(c => c.name),
    )
    if (!convCols.has('specialist_id')) {
      this.db.exec('ALTER TABLE web_conversations ADD COLUMN specialist_id TEXT DEFAULT NULL')
    }
    if (!convCols.has('account_id')) {
      this.db.exec('ALTER TABLE web_conversations ADD COLUMN account_id TEXT DEFAULT NULL')
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS conversations_by_specialist ON web_conversations(owner,specialist_id,updated DESC)')
    this.db.exec('CREATE INDEX IF NOT EXISTS conversations_by_specialist_account ON web_conversations(owner,account_id,specialist_id,updated DESC)')
    const finCols = new Set(
      (this.db.prepare('PRAGMA table_info(finance_approvals)').all() as Array<{ name: string }>).map(c => c.name),
    )
    if (!finCols.has('version')) {
      this.db.exec('ALTER TABLE finance_approvals ADD COLUMN version INTEGER NOT NULL DEFAULT 1')
    }
    if (!finCols.has('dispatch_version')) {
      this.db.exec('ALTER TABLE finance_approvals ADD COLUMN dispatch_version INTEGER NOT NULL DEFAULT 0')
    }
    if (!finCols.has('feishu_instance_id')) {
      this.db.exec("ALTER TABLE finance_approvals ADD COLUMN feishu_instance_id TEXT NOT NULL DEFAULT ''")
    }
    const peopleCols = new Set(
      (this.db.prepare('PRAGMA table_info(people_permissions)').all() as Array<{ name: string }>).map(c => c.name),
    )
    if (!peopleCols.has('name_source')) {
      this.db.exec("ALTER TABLE people_permissions ADD COLUMN name_source TEXT NOT NULL DEFAULT ''")
    }
    if (!peopleCols.has('name_lookup_status')) {
      this.db.exec("ALTER TABLE people_permissions ADD COLUMN name_lookup_status TEXT NOT NULL DEFAULT ''")
    }
    if (!peopleCols.has('name_lookup_error')) {
      this.db.exec("ALTER TABLE people_permissions ADD COLUMN name_lookup_error TEXT NOT NULL DEFAULT ''")
    }
    if (!peopleCols.has('name_lookup_at')) {
      this.db.exec('ALTER TABLE people_permissions ADD COLUMN name_lookup_at TEXT')
    }
    // 幂等回填历史 topics_tasks 到双向员工消息表（按时间升序写入）
    this.db.exec(`INSERT OR IGNORE INTO staff_messages(
      id, employee_open_id, direction, kind, domain, issue_type, verify_status, risk, text, evidence_links_json, card_id, created_at
    )
    SELECT 'task:' || id, owner_open_id, 'in', 'report', domain, issue_type, verify_status, risk,
           latest_report, evidence_links_json, NULL, updated_at
    FROM topics_tasks
    ORDER BY updated_at ASC, rowid ASC`)
    // 同时把历史已结单的员工请示卡片回复回填到双向消息表，让旧会话也能看到右侧老板回复
    this.db.exec(`INSERT OR IGNORE INTO staff_messages(
      id, employee_open_id, direction, kind, domain, issue_type, verify_status, risk, text, evidence_links_json, card_id, created_at
    )
    SELECT 'boss-reply:' || card_id,
           json_extract(payload_json, '$.staffRequest.employeeOpenId'),
           'out', 'boss_reply', domain, issue_type, '', 'normal',
           body, '[]', card_id, updated_at
    FROM pending_cards
    WHERE state='done'
      AND json_extract(payload_json, '$.staffRequest.employeeOpenId') IS NOT NULL
      AND length(trim(body)) > 0
    ORDER BY updated_at ASC, rowid ASC`)
    this.memory = new BusinessMemory(this.db)
  }

  close() {
    this.db.close()
    if (this.temporary) {
      try { rmSync(this.baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch {}
    }
  }

  logEvent(id: string, actor: string, type: string, payload: unknown, source = 'feishu') {
    return this.db.prepare(`INSERT INTO raw_events VALUES (?,?,?,?,?,datetime('now')) ON CONFLICT DO NOTHING`)
      .run(id, source, actor, type, JSON.stringify(payload)).changes === 1
  }

  getMeta(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM runtime_meta WHERE key=?').get(key) as { value?: string } | undefined
    return row?.value
  }

  setMeta(key: string, value: string, now = Date.now()) {
    this.db.prepare(`INSERT INTO runtime_meta(key, value, updated_at) VALUES (?,?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`)
      .run(key, value, now)
  }

  briefingCounts() {
    const row = this.db.prepare(`SELECT count(*) FILTER(WHERE verify_status='verified') verified,
      count(*) FILTER(WHERE verify_status='unverified_claim') pending,
      count(*) FILTER(WHERE verify_status='blocked') blocked,
      count(*) FILTER(WHERE verify_status='in_progress') ongoing,
      (SELECT count(*) FROM pending_cards WHERE (kind='redline_alert' OR json_extract(payload_json,'$.urgent')=1) AND state='open' AND json_extract(payload_json,'$.financeApproval') IS NULL) alerts,
      (SELECT count(*) FROM pending_cards WHERE kind!='redline_alert' AND COALESCE(json_extract(payload_json,'$.urgent'),0)!=1 AND state='open' AND json_extract(payload_json,'$.financeApproval') IS NULL) choices
      FROM topics_tasks`).get()!
    return { ...row } as Record<'verified' | 'pending' | 'blocked' | 'ongoing' | 'alerts' | 'choices', number>
  }

  briefing(ownerOpenId?: string) {
    const row = this.briefingCounts()
    const autoTotal = ownerOpenId ? this.staffAutoTotal(ownerOpenId) : 0
    const fin = ownerOpenId ? this.financeSummary(ownerOpenId) : null
    const finLine = fin && (fin.pendingCount + fin.paidCount + fin.returnedCount > 0)
      ? `\n财务台账：待打款 ${fin.pendingCount} 笔（¥${fin.pendingAmount}）· 已打款 ${fin.paidCount} 笔` +
        (fin.returnedCount > 0 ? ` · 退回补材料 ${fin.returnedCount} 笔` : '')
      : ''
    return `简报\n已验真 ${row.verified} · 待核实 ${row.pending} · 卡点 ${row.blocked} · 进行中 ${row.ongoing}\n红线 ${row.alerts} · 待拍板 ${row.choices}` +
      (autoTotal > 0 ? `\n自动代办 ${autoTotal} 次` : '') + finLine
  }

  private readonly staff = new StaffRepository(this)
  getPersonName = this.staff.getPersonName.bind(this.staff)
  getPersonProfile = this.staff.getPersonProfile.bind(this.staff)
  recordPersonLookupDiag = this.staff.recordPersonLookupDiag.bind(this.staff)
  recordPerson = this.staff.recordPerson.bind(this.staff)
  setPersonName = this.staff.setPersonName.bind(this.staff)
  listUnresolvedStaffIds = this.staff.listUnresolvedStaffIds.bind(this.staff)
  staffMessageSeq = this.staff.staffMessageSeq.bind(this.staff)
  addStaffMessage = this.staff.addStaffMessage.bind(this.staff)
  listStaffThreads = this.staff.listStaffThreads.bind(this.staff)
  listStaffMessages = this.staff.listStaffMessages.bind(this.staff)
  pendingReport = this.staff.pendingReport.bind(this.staff)
  saveTask = this.staff.saveTask.bind(this.staff)
  listTasks = this.staff.listTasks.bind(this.staff)
  expireStaleStaffIntakes = this.staff.expireStaleStaffIntakes.bind(this.staff)
  listStaffPreferences = this.staff.listStaffPreferences.bind(this.staff)
  recordStaffChoice = this.staff.recordStaffChoice.bind(this.staff)
  getStaffPreference = this.staff.getStaffPreference.bind(this.staff)
  setStaffPreferenceStatus = this.staff.setStaffPreferenceStatus.bind(this.staff)
  recordStaffAutoHit = this.staff.recordStaffAutoHit.bind(this.staff)
  deleteStaffPreference = this.staff.deleteStaffPreference.bind(this.staff)
  staffAutoTotal = this.staff.staffAutoTotal.bind(this.staff)
  getStaffIntake = this.staff.getStaffIntake.bind(this.staff)
  saveStaffIntake = this.staff.saveStaffIntake.bind(this.staff)
  clearStaffIntake = this.staff.clearStaffIntake.bind(this.staff)

  private readonly finance = new FinanceRepository(this)
  findFinanceAnomalies = this.finance.findFinanceAnomalies.bind(this.finance)
  createFinanceApproval = this.finance.createFinanceApproval.bind(this.finance)
  createApprovalAuditRecord = this.finance.createApprovalAuditRecord.bind(this.finance)
  getApprovalAuditById = this.finance.getApprovalAuditById.bind(this.finance)
  getApprovalAuditByFinanceId = this.finance.getApprovalAuditByFinanceId.bind(this.finance)
  getApprovalAuditByCardId = this.finance.getApprovalAuditByCardId.bind(this.finance)
  listApprovalAuditRecords = this.finance.listApprovalAuditRecords.bind(this.finance)
  markApprovalAuditSynced = this.finance.markApprovalAuditSynced.bind(this.finance)
  markApprovalAuditFailed = this.finance.markApprovalAuditFailed.bind(this.finance)
  bumpApprovalAuditVersion = this.finance.bumpApprovalAuditVersion.bind(this.finance)
  getFinanceApproval = this.finance.getFinanceApproval.bind(this.finance)
  getFinanceApprovalById = this.finance.getFinanceApprovalById.bind(this.finance)
  getFinanceApprovalByCardId = this.finance.getFinanceApprovalByCardId.bind(this.finance)
  listFinanceApprovals = this.finance.listFinanceApprovals.bind(this.finance)
  prepareFinanceDispatch = this.finance.prepareFinanceDispatch.bind(this.finance)
  bindFinanceMessageId = this.finance.bindFinanceMessageId.bind(this.finance)
  updateFinanceApprovalStatus = this.finance.updateFinanceApprovalStatus.bind(this.finance)
  appendFinanceNote = this.finance.appendFinanceNote.bind(this.finance)
  financeSummary = this.finance.financeSummary.bind(this.finance)

  private readonly cards = new CardsRepository(this)
  listCards = this.cards.listCards.bind(this.cards)
  listDecidedCards = this.cards.listDecidedCards.bind(this.cards)
  listOpenCards = this.cards.listOpenCards.bind(this.cards)
  createCard = this.cards.createCard.bind(this.cards)
  setMessageId = this.cards.setMessageId.bind(this.cards)
  getCard = this.cards.getCard.bind(this.cards)
  bindLocalCard = this.cards.bindLocalCard.bind(this.cards)
  claimCard = this.cards.claimCard.bind(this.cards)
  finishCard = this.cards.finishCard.bind(this.cards)
  updateOpenCard = this.cards.updateOpenCard.bind(this.cards)
  reopenCard = this.cards.reopenCard.bind(this.cards)
  recordCardDelivery = this.cards.recordCardDelivery.bind(this.cards)
  listCardDeliveries = this.cards.listCardDeliveries.bind(this.cards)
  hasCardDeliveryMessage = this.cards.hasCardDeliveryMessage.bind(this.cards)
  markCardDeliverySynced = this.cards.markCardDeliverySynced.bind(this.cards)

  private readonly conversationRepo = new ConversationsRepository(this)
  conversation = this.conversationRepo.conversation.bind(this.conversationRepo)
  conversations = this.conversationRepo.conversations.bind(this.conversationRepo)
  specialistConversations = this.conversationRepo.specialistConversations.bind(this.conversationRepo)
  countSpecialistConversations = this.conversationRepo.countSpecialistConversations.bind(this.conversationRepo)
  deleteSpecialistConversation = this.conversationRepo.deleteSpecialistConversation.bind(this.conversationRepo)
  createConversation = this.conversationRepo.createConversation.bind(this.conversationRepo)
  cardConversation = this.conversationRepo.cardConversation.bind(this.conversationRepo)
  addChatMessage = this.conversationRepo.addChatMessage.bind(this.conversationRepo)
  listChatMessages = this.conversationRepo.listChatMessages.bind(this.conversationRepo)
  session = this.conversationRepo.session.bind(this.conversationRepo)
  rememberSession = this.conversationRepo.rememberSession.bind(this.conversationRepo)
  clearSession = this.conversationRepo.clearSession.bind(this.conversationRepo)

  private readonly tags = new TagsRepository(this)
  resolveScopedTags = this.tags.resolveScopedTags.bind(this.tags)
  addTag = this.tags.addTag.bind(this.tags)
  updateTag = this.tags.updateTag.bind(this.tags)
  deleteTag = this.tags.deleteTag.bind(this.tags)
  renameTagDomain = this.tags.renameTagDomain.bind(this.tags)
  listTagsWithAging = this.tags.listTagsWithAging.bind(this.tags)
}
