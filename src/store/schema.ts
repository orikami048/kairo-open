export const conversationSchema = `CREATE TABLE IF NOT EXISTS web_conversations (
  id TEXT PRIMARY KEY, owner TEXT NOT NULL, engine TEXT NOT NULL CHECK(engine IN ('default','agy','workbuddy','dsh')),
  title TEXT NOT NULL, updated TEXT NOT NULL, specialist_id TEXT DEFAULT NULL, account_id TEXT DEFAULT NULL
);
CREATE INDEX IF NOT EXISTS conversations_by_owner ON web_conversations(owner,updated DESC);
`
export const schema = `
PRAGMA journal_mode=WAL;
PRAGMA busy_timeout=3000;
PRAGMA recursive_triggers=ON;
CREATE TABLE IF NOT EXISTS people_permissions (
  open_id TEXT PRIMARY KEY, name TEXT, role TEXT CHECK(role IN ('boss','staff')),
  allowed_domains_json TEXT, skills TEXT DEFAULT '', active_task_count INTEGER DEFAULT 0, updated_at TEXT,
  name_source TEXT NOT NULL DEFAULT '',
  name_lookup_status TEXT NOT NULL DEFAULT '',
  name_lookup_error TEXT NOT NULL DEFAULT '',
  name_lookup_at TEXT
);
CREATE TABLE IF NOT EXISTS topics_tasks (
  id TEXT PRIMARY KEY, parent_id TEXT, domain TEXT, issue_type TEXT, risk TEXT CHECK(risk IN ('normal','redline')),
  owner_open_id TEXT, owner_name TEXT, state_card TEXT, latest_report TEXT, evidence_links_json TEXT,
  verify_status TEXT CHECK(verify_status IN ('verified','unverified_claim','blocked','in_progress')),
  status TEXT CHECK(status IN ('open','done')), updated_at TEXT
);
CREATE TABLE IF NOT EXISTS pending_cards (
  card_id TEXT PRIMARY KEY, message_id TEXT, kind TEXT CHECK(kind IN ('knowledge_save','decision_choice','redline_alert','briefing')),
  target_open_id TEXT, domain TEXT, issue_type TEXT, title TEXT, body TEXT, options_json TEXT,
  recommend_index INTEGER, payload_json TEXT, state TEXT CHECK(state IN ('open','decided','done','closed')),
  choice_index INTEGER, free_text TEXT, session_id TEXT, hop_count INTEGER, created_at TEXT, updated_at TEXT
);
CREATE TABLE IF NOT EXISTS chat_messages (
  id TEXT PRIMARY KEY, sender TEXT CHECK(sender IN ('boss','assistant','system')),
  channel TEXT CHECK(channel IN ('feishu','web')), domain TEXT, text TEXT, card_id TEXT, created_at TEXT
);
CREATE INDEX IF NOT EXISTS chat_time ON chat_messages(created_at);
${conversationSchema}
CREATE TABLE IF NOT EXISTS web_conversation_messages (
  message_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_by_conversation ON web_conversation_messages(conversation_id);
CREATE TABLE IF NOT EXISTS raw_events (
  event_id TEXT PRIMARY KEY, source TEXT, actor_open_id TEXT, event_type TEXT, payload_json TEXT, created_at TEXT
);
CREATE TRIGGER IF NOT EXISTS raw_no_update BEFORE UPDATE ON raw_events BEGIN SELECT RAISE(ABORT,'immutable event'); END;
CREATE TRIGGER IF NOT EXISTS raw_no_delete BEFORE DELETE ON raw_events BEGIN SELECT RAISE(ABORT,'immutable event'); END;
CREATE TABLE IF NOT EXISTS card_actions (
  action_key TEXT PRIMARY KEY, card_id TEXT, operator_open_id TEXT, created_at TEXT
);
CREATE TABLE IF NOT EXISTS sessions (
  scope_key TEXT PRIMARY KEY, session_id TEXT, turn_count INTEGER, updated_at TEXT
);
CREATE TABLE IF NOT EXISTS staff_preferences (
  id TEXT PRIMARY KEY, owner_open_id TEXT NOT NULL, domain TEXT NOT NULL,
  scenario TEXT NOT NULL, action_label TEXT NOT NULL, reply_template TEXT NOT NULL,
  hit_count INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL CHECK(status IN ('learning','offered','auto','declined','paused')),
  auto_count INTEGER NOT NULL DEFAULT 0, last_sample TEXT DEFAULT '',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS staff_pref_owner ON staff_preferences(owner_open_id, domain, status);
CREATE TABLE IF NOT EXISTS staff_intakes (
  owner_open_id TEXT NOT NULL, employee_open_id TEXT NOT NULL,
  domain TEXT NOT NULL, issue_type TEXT NOT NULL,
  messages_json TEXT NOT NULL, round INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (owner_open_id, employee_open_id)
);
CREATE TABLE IF NOT EXISTS finance_approvals (
  approval_id TEXT PRIMARY KEY,
  owner_open_id TEXT NOT NULL,
  card_id TEXT NOT NULL UNIQUE,
  domain TEXT NOT NULL,
  scenario TEXT NOT NULL,
  applicant_open_id TEXT NOT NULL,
  applicant_name TEXT NOT NULL,
  amount_cny REAL,
  summary TEXT NOT NULL,
  original_text TEXT NOT NULL,
  evidence_links_json TEXT NOT NULL,
  boss_decision TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  finance_open_id TEXT NOT NULL DEFAULT '',
  finance_name TEXT NOT NULL DEFAULT '',
  finance_card_id TEXT,
  finance_message_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('pending_finance','paid','returned','cancelled')),
  voucher_note TEXT NOT NULL DEFAULT '',
  handled_by TEXT NOT NULL DEFAULT '',
  handled_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  dispatch_version INTEGER NOT NULL DEFAULT 0,
  feishu_instance_id TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS finance_approvals_owner ON finance_approvals(owner_open_id, status, created_at DESC);
CREATE TABLE IF NOT EXISTS approval_audit_records (
  record_id TEXT PRIMARY KEY,
  owner_open_id TEXT NOT NULL,
  card_id TEXT NOT NULL UNIQUE,
  finance_approval_id TEXT,
  domain TEXT NOT NULL,
  scenario TEXT NOT NULL,
  applicant_open_id TEXT NOT NULL,
  applicant_name TEXT NOT NULL,
  amount_cny REAL,
  summary TEXT NOT NULL,
  boss_decision TEXT NOT NULL,
  feishu_approval_code TEXT NOT NULL DEFAULT '',
  feishu_instance_id TEXT NOT NULL DEFAULT '',
  sync_state TEXT NOT NULL CHECK(sync_state IN ('pending','synced','failed','disabled')),
  sync_error TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  approved_at TEXT NOT NULL,
  synced_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS approval_audit_owner ON approval_audit_records(owner_open_id, created_at DESC);
CREATE TABLE IF NOT EXISTS runtime_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS boss_dispatches (
  id TEXT PRIMARY KEY, owner_open_id TEXT NOT NULL, account_id TEXT NOT NULL,
  source_channel TEXT NOT NULL, source_message_id TEXT NOT NULL, source_conversation_id TEXT NOT NULL,
  title TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('ack','task','collect')),
  status TEXT NOT NULL, boss_card_message_id TEXT NOT NULL, version INTEGER NOT NULL,
  ack_due_at INTEGER, due_at INTEGER, notify_policy TEXT NOT NULL, last_notified_version INTEGER NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, closed_at TEXT
);
CREATE INDEX IF NOT EXISTS dispatch_scope ON boss_dispatches(owner_open_id,account_id,status,created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS dispatch_source ON boss_dispatches(owner_open_id,account_id,source_channel,source_message_id)
  WHERE source_message_id <> '';
CREATE TABLE IF NOT EXISTS boss_dispatch_targets (
  id TEXT PRIMARY KEY, dispatch_id TEXT NOT NULL REFERENCES boss_dispatches(id),
  employee_open_id TEXT NOT NULL, display_name TEXT NOT NULL, outbound_text TEXT NOT NULL,
  sent_message_id TEXT NOT NULL, delivery_status TEXT NOT NULL, status TEXT NOT NULL,
  acknowledged_at TEXT, last_reply_at TEXT, reply_summary TEXT NOT NULL, verification_status TEXT NOT NULL,
  remind_at INTEGER, reminded_at INTEGER, escalated_at INTEGER, completed_at TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(dispatch_id,employee_open_id)
);
CREATE INDEX IF NOT EXISTS dispatch_employee ON boss_dispatch_targets(employee_open_id,status);
CREATE INDEX IF NOT EXISTS dispatch_sent ON boss_dispatch_targets(sent_message_id) WHERE sent_message_id <> '';
CREATE INDEX IF NOT EXISTS dispatch_due ON boss_dispatch_targets(status,remind_at);
CREATE TABLE IF NOT EXISTS boss_dispatch_events (
  id TEXT PRIMARY KEY, dispatch_id TEXT NOT NULL REFERENCES boss_dispatches(id),
  target_id TEXT REFERENCES boss_dispatch_targets(id), event_type TEXT NOT NULL,
  source_message_id TEXT NOT NULL, remote_message_id TEXT NOT NULL, summary TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS dispatch_event_source ON boss_dispatch_events(dispatch_id,source_message_id)
  WHERE source_message_id <> '';
CREATE INDEX IF NOT EXISTS dispatch_history ON boss_dispatch_events(dispatch_id,created_at);
CREATE INDEX IF NOT EXISTS dispatch_replay ON boss_dispatch_events(source_message_id) WHERE source_message_id <> '';
CREATE INDEX IF NOT EXISTS dispatch_remote ON boss_dispatch_events(remote_message_id) WHERE remote_message_id <> '';
CREATE TABLE IF NOT EXISTS staff_aliases (
  owner_open_id TEXT NOT NULL, account_id TEXT NOT NULL, employee_open_id TEXT NOT NULL,
  alias TEXT NOT NULL, normalized_alias TEXT NOT NULL, source TEXT NOT NULL, confirmed_at TEXT NOT NULL,
  PRIMARY KEY(owner_open_id,account_id,normalized_alias)
);
CREATE INDEX IF NOT EXISTS aliases_by_staff ON staff_aliases(owner_open_id,account_id,employee_open_id);
CREATE TABLE IF NOT EXISTS card_deliveries (
  id TEXT PRIMARY KEY,
  card_id TEXT NOT NULL,
  card_version INTEGER NOT NULL DEFAULT 1,
  provider TEXT NOT NULL CHECK(provider IN ('feishu','weixin','web')),
  account_id TEXT NOT NULL,
  recipient_id TEXT NOT NULL,
  remote_message_id TEXT,
  wx_code INTEGER,
  delivery_state TEXT NOT NULL CHECK(delivery_state IN ('pending','delivered','failed','synced')),
  is_failover INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(card_id, card_version, provider, account_id, recipient_id)
);
CREATE INDEX IF NOT EXISTS card_deliveries_by_card ON card_deliveries(card_id, card_version);
CREATE INDEX IF NOT EXISTS card_deliveries_by_remote ON card_deliveries(provider, remote_message_id);
CREATE TABLE IF NOT EXISTS staff_messages (
  id TEXT PRIMARY KEY,
  employee_open_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK(direction IN ('in','out')),
  kind TEXT NOT NULL DEFAULT 'report',
  domain TEXT NOT NULL DEFAULT '综合',
  issue_type TEXT NOT NULL DEFAULT '',
  verify_status TEXT NOT NULL DEFAULT '',
  risk TEXT NOT NULL DEFAULT 'normal',
  text TEXT NOT NULL,
  evidence_links_json TEXT NOT NULL DEFAULT '[]',
  card_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS staff_messages_by_emp ON staff_messages(employee_open_id);`
