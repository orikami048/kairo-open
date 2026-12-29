import { randomUUID } from 'node:crypto'
import { runInTransaction } from '../inbox.ts'
import type { PendingCard, CardDeliveryProvider, CardDeliveryState, CardDelivery } from './types.ts'
import { LOCAL_BOSS_ID } from './types.ts'
import type { Store } from '../store.ts'

const cardFields = `card_id cardId,message_id messageId,kind,target_open_id targetOpenId,
  domain,issue_type issueType,title,body,options_json options,recommend_index recommendIndex,
  payload_json payload,state,choice_index choiceIndex,free_text freeText,session_id sessionId,
  hop_count hopCount`

const cardDeliveryFields = `id,card_id cardId,card_version cardVersion,provider,account_id accountId,
  recipient_id recipientId,remote_message_id remoteMessageId,wx_code wxCode,
  delivery_state deliveryState,is_failover isFailover,error,created_at createdAt,updated_at updatedAt`

function decodeCardDelivery(row: Record<string, unknown>): CardDelivery {
  const clean = Object.fromEntries(Object.entries(row).filter(([, v]) => v !== null))
  return {
    ...clean,
    cardVersion: Number(row.cardVersion ?? 1),
    wxCode: row.wxCode === null || row.wxCode === undefined ? undefined : Number(row.wxCode),
    isFailover: Number(row.isFailover ?? 0) === 1,
    error: String(row.error ?? ''),
  } as CardDelivery
}

function decodeCard(row: Record<string, unknown>) {
  return {
    ...Object.fromEntries(Object.entries(row).filter(([, v]) => v !== null)),
    options: JSON.parse(String(row.options)), payload: JSON.parse(String(row.payload)),
  } as PendingCard
}

export class CardsRepository {
  private readonly store: Pick<Store, 'db' | 'logEvent'>

  constructor(store: Pick<Store, 'db' | 'logEvent'>) { this.store = store }

  listCards(limit = 50, owner?: string) {
    if (owner) {
      return this.store.db.prepare(`SELECT ${cardFields},created_at createdAt,updated_at updatedAt FROM pending_cards
        WHERE json_extract(payload_json,'$.financeApproval') IS NULL
        AND (target_open_id=? OR (target_open_id=? AND (message_id IS NULL OR message_id LIKE 'wx:%')))
        ORDER BY state='open' DESC,updated_at DESC,rowid DESC LIMIT ?`).all(owner, LOCAL_BOSS_ID, limit)
        .map(row => decodeCard(row) as PendingCard & { createdAt: string, updatedAt: string })
    }
    return this.store.db.prepare(`SELECT ${cardFields},created_at createdAt,updated_at updatedAt FROM pending_cards
      WHERE json_extract(payload_json,'$.financeApproval') IS NULL
      ORDER BY state='open' DESC,updated_at DESC,rowid DESC LIMIT ?`).all(limit)
      .map(row => decodeCard(row) as PendingCard & { createdAt: string, updatedAt: string })
  }

  listDecidedCards(owner: string, limit = 100): PendingCard[] {
    return this.store.db.prepare(`SELECT ${cardFields} FROM pending_cards
      WHERE state='decided'
      AND (
        target_open_id=?
        OR target_open_id=?
        OR (
          json_extract(payload_json,'$.financeApproval.approvalId') IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM finance_approvals fa
            WHERE fa.approval_id = json_extract(payload_json,'$.financeApproval.approvalId')
            AND fa.owner_open_id = ?
          )
        )
      )
      ORDER BY updated_at ASC, rowid ASC LIMIT ?`).all(owner, LOCAL_BOSS_ID, owner, limit)
      .map(row => decodeCard(row))
  }

  listOpenCards(owner: string, limit = 20) {
    return this.store.db.prepare(`SELECT ${cardFields} FROM pending_cards
      WHERE state='open' AND json_extract(payload_json,'$.financeApproval') IS NULL
      AND (target_open_id=? OR (target_open_id=? AND (message_id IS NULL OR message_id LIKE 'wx:%')))
      ORDER BY updated_at DESC,rowid DESC LIMIT ?`).all(owner, LOCAL_BOSS_ID, limit)
      .map(row => decodeCard(row))
  }

  createCard(c: PendingCard) {
    this.store.db.prepare(`INSERT INTO pending_cards VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'),datetime('now'))`)
      .run(c.cardId, c.messageId ?? null, c.kind, c.targetOpenId, c.domain, c.issueType, c.title, c.body,
        JSON.stringify(c.options), c.recommendIndex, JSON.stringify(c.payload), c.state,
        c.choiceIndex ?? null, c.freeText ?? null, c.sessionId ?? null, c.hopCount)
  }

  setMessageId(id: string, messageId: string) {
    this.store.db.prepare("UPDATE pending_cards SET message_id=?,updated_at=datetime('now') WHERE card_id=?").run(messageId, id)
  }

  getCard(id: string): PendingCard | undefined {
    const row = this.store.db.prepare(`SELECT ${cardFields} FROM pending_cards WHERE card_id=?`).get(id)
    if (row) return decodeCard(row)
  }

  bindLocalCard(id: string, bossOpenId: string) {
    this.store.db.prepare(`UPDATE pending_cards SET target_open_id=?
      WHERE card_id=? AND target_open_id=? AND state='open' AND (message_id IS NULL OR message_id LIKE 'wx:%')`)
      .run(bossOpenId, id, LOCAL_BOSS_ID)
  }

  claimCard(id: string, operator: string, index?: number, note?: string) {
    return runInTransaction(this.store.db, () => {
      const won = this.store.db.prepare(`UPDATE pending_cards SET state='decided',choice_index=?,free_text=?,
        updated_at=datetime('now') WHERE card_id=? AND target_open_id=? AND state='open'`)
        .run(index ?? null, note ?? null, id, operator).changes === 1
      if (won) {
        this.store.db.prepare("INSERT INTO card_actions VALUES (?,?,?,datetime('now'))").run(id, id, operator)
        if (!this.store.logEvent('card:' + id, operator, 'card.action.trigger', { cardId: id, index, note })) {
          this.store.logEvent('card:' + id + ':' + randomUUID().slice(0, 8), operator, 'card.action.trigger', { cardId: id, index, note })
        }
      }
      return won
    })
  }

  finishCard(id: string, result: string, state: 'done' | 'closed' = 'done') {
    this.store.db.prepare("UPDATE pending_cards SET state=?,body=?,updated_at=datetime('now') WHERE card_id=?")
      .run(state, result, id)
  }

  // 仅更新仍处于 open 的卡片内容（供紧急直通卡片异步 AI 补充分析使用，绝不覆盖已拍板/已结单卡片）
  updateOpenCard(id: string, patch: { title?: string, body?: string, options?: string[], payload?: PendingCard['payload'] }): boolean {
    const current = this.getCard(id)
    if (!current || current.state !== 'open') return false
    return this.store.db.prepare(`UPDATE pending_cards
      SET title=?, body=?, options_json=?, payload_json=?, updated_at=datetime('now')
      WHERE card_id=? AND state='open'`)
      .run(
        patch.title ?? current.title,
        patch.body ?? current.body,
        JSON.stringify(patch.options ?? current.options),
        JSON.stringify(patch.payload ?? current.payload),
        id,
      ).changes === 1
  }

  reopenCard(id: string, body: string) {
    runInTransaction(this.store.db, () => {
      this.store.db.prepare("UPDATE pending_cards SET state='open',choice_index=NULL,free_text=NULL,body=?,updated_at=datetime('now') WHERE card_id=?")
        .run(body, id)
      this.store.db.prepare('DELETE FROM card_actions WHERE card_id=?').run(id)
    })
  }

  recordCardDelivery(input: {
    cardId: string
    cardVersion?: number
    provider: CardDeliveryProvider
    accountId: string
    recipientId: string
    remoteMessageId?: string
    wxCode?: number
    deliveryState: CardDeliveryState
    isFailover?: boolean
    error?: string
  }): CardDelivery {
    const cardVersion = input.cardVersion ?? 1
    const now = new Date().toISOString()
    const id = randomUUID().replaceAll('-', '')
    return runInTransaction(this.store.db, () => {
      this.store.db.prepare(`INSERT INTO card_deliveries(
        id, card_id, card_version, provider, account_id, recipient_id,
        remote_message_id, wx_code, delivery_state, is_failover, error, created_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(card_id, card_version, provider, account_id, recipient_id) DO UPDATE SET
        remote_message_id = COALESCE(excluded.remote_message_id, card_deliveries.remote_message_id),
        wx_code = COALESCE(excluded.wx_code, card_deliveries.wx_code),
        delivery_state = excluded.delivery_state,
        is_failover = CASE WHEN excluded.is_failover = 1 THEN 1 ELSE card_deliveries.is_failover END,
        error = excluded.error,
        updated_at = excluded.updated_at`).run(
        id,
        input.cardId,
        cardVersion,
        input.provider,
        input.accountId,
        input.recipientId,
        input.remoteMessageId ?? null,
        input.wxCode ?? null,
        input.deliveryState,
        input.isFailover ? 1 : 0,
        (input.error || '').slice(0, 400),
        now,
        now,
      )
      const row = this.store.db.prepare(`SELECT ${cardDeliveryFields} FROM card_deliveries
        WHERE card_id=? AND card_version=? AND provider=? AND account_id=? AND recipient_id=?`)
        .get(input.cardId, cardVersion, input.provider, input.accountId, input.recipientId) as Record<string, unknown>
      return decodeCardDelivery(row)
    })
  }

  listCardDeliveries(cardId: string): CardDelivery[] {
    return (this.store.db.prepare(`SELECT ${cardDeliveryFields} FROM card_deliveries WHERE card_id=? ORDER BY created_at ASC, rowid ASC`)
      .all(cardId) as Record<string, unknown>[]).map(decodeCardDelivery)
  }

  hasCardDeliveryMessage(cardId: string, provider: CardDeliveryProvider, remoteMessageId: string): boolean {
    if (!remoteMessageId) return false
    return !!this.store.db.prepare(`SELECT 1 FROM card_deliveries
      WHERE card_id=? AND provider=? AND remote_message_id=? AND delivery_state IN ('delivered','synced') LIMIT 1`)
      .get(cardId, provider, remoteMessageId)
  }

  markCardDeliverySynced(cardId: string, provider: CardDeliveryProvider, remoteMessageId?: string): boolean {
    const now = new Date().toISOString()
    if (remoteMessageId) {
      return Number(this.store.db.prepare(`UPDATE card_deliveries SET delivery_state='synced', updated_at=?
        WHERE card_id=? AND provider=? AND remote_message_id=? AND delivery_state='delivered'`)
        .run(now, cardId, provider, remoteMessageId).changes) > 0
    }
    return Number(this.store.db.prepare(`UPDATE card_deliveries SET delivery_state='synced', updated_at=?
      WHERE card_id=? AND provider=? AND delivery_state='delivered'`)
      .run(now, cardId, provider).changes) > 0
  }
}
