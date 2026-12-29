import { randomUUID } from 'node:crypto'
import { TURN_LIMIT } from '../memory.ts'
import type { Conversation, ChatMessage } from './types.ts'
import type { Store } from '../store.ts'

export class ConversationsRepository {
  private readonly store: Pick<Store, 'db'>

  constructor(store: Pick<Store, 'db'>) { this.store = store }

  conversation(owner: string, id: string): Conversation | undefined {
    const row = this.store.db.prepare('SELECT id,engine,title,specialist_id,account_id FROM web_conversations WHERE owner=? AND id=?')
      .get(owner, id) as { id: string, engine: Conversation['engine'], title: string, specialist_id?: string | null, account_id?: string | null } | undefined
    if (!row) return undefined
    return {
      id: row.id,
      engine: row.engine,
      title: row.title,
      ...(row.specialist_id ? { specialistId: row.specialist_id } : {}),
      ...(row.account_id ? { accountId: row.account_id } : {}),
    }
  }

  conversations(owner: string) {
    return this.store.db.prepare('SELECT id,engine,title FROM web_conversations WHERE owner=? AND specialist_id IS NULL ORDER BY updated DESC,rowid DESC')
      .all(owner) as unknown as Conversation[]
  }

  specialistConversations(owner: string, specialistId: string, accountId?: string): Conversation[] {
    const rows = accountId !== undefined
      ? this.store.db.prepare("SELECT id,engine,title,specialist_id,account_id FROM web_conversations WHERE owner=? AND specialist_id=? AND COALESCE(account_id,'')=? ORDER BY updated DESC,rowid DESC")
          .all(owner, specialistId, accountId) as Array<{ id: string, engine: Conversation['engine'], title: string, specialist_id: string, account_id?: string | null }>
      : this.store.db.prepare('SELECT id,engine,title,specialist_id,account_id FROM web_conversations WHERE owner=? AND specialist_id=? ORDER BY updated DESC,rowid DESC')
          .all(owner, specialistId) as Array<{ id: string, engine: Conversation['engine'], title: string, specialist_id: string, account_id?: string | null }>
    return rows.map(row => ({
      id: row.id,
      engine: row.engine,
      title: row.title,
      specialistId: row.specialist_id,
      ...(row.account_id ? { accountId: row.account_id } : {}),
    }))
  }

  countSpecialistConversations(owner: string, specialistId: string, accountId?: string): number {
    const row = accountId !== undefined
      ? this.store.db.prepare("SELECT count(*) c FROM web_conversations WHERE owner=? AND specialist_id=? AND COALESCE(account_id,'')=?")
          .get(owner, specialistId, accountId) as { c?: number } | undefined
      : this.store.db.prepare('SELECT count(*) c FROM web_conversations WHERE owner=? AND specialist_id=?')
          .get(owner, specialistId) as { c?: number } | undefined
    return Number(row?.c ?? 0)
  }

  deleteSpecialistConversation(owner: string, specialistId: string, id: string, accountId?: string): boolean {
    const db = this.store.db
    db.exec('BEGIN IMMEDIATE')
    try {
      const exists = accountId !== undefined
        ? db.prepare("SELECT 1 FROM web_conversations WHERE owner=? AND id=? AND specialist_id=? AND COALESCE(account_id,'')=?")
            .get(owner, id, specialistId, accountId)
        : db.prepare('SELECT 1 FROM web_conversations WHERE owner=? AND id=? AND specialist_id=?')
            .get(owner, id, specialistId)
      if (!exists) {
        db.exec('COMMIT')
        return false
      }
      const msgRows = db.prepare('SELECT message_id FROM web_conversation_messages WHERE conversation_id=?')
        .all(id) as Array<{ message_id: string }>
      db.prepare('DELETE FROM web_conversation_messages WHERE conversation_id=?').run(id)
      const delMsg = db.prepare('DELETE FROM chat_messages WHERE id=?')
      const delOwner = db.prepare('DELETE FROM chat_owners WHERE message_id=?')
      for (const row of msgRows) {
        delOwner.run(row.message_id)
        delMsg.run(row.message_id)
      }
      if (accountId !== undefined) {
        db.prepare("DELETE FROM web_conversations WHERE owner=? AND id=? AND specialist_id=? AND COALESCE(account_id,'')=?").run(owner, id, specialistId, accountId)
      } else {
        db.prepare('DELETE FROM web_conversations WHERE owner=? AND id=? AND specialist_id=?').run(owner, id, specialistId)
      }
      db.prepare('DELETE FROM runtime_meta WHERE key=?').run(`spec-fp:${id}`)
      db.exec('COMMIT')
      return true
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }

  createConversation(owner: string, engine: Conversation['engine'], text: string, specialistId?: string, accountId?: string): Conversation {
    const id = randomUUID()
    const title = text.replace(/^\/(?:grill-me|schedule)\s+/i,'').replace(/\s+/g,' ').trim().slice(0,64)
    const cleanSpec = specialistId?.trim() || null
    const cleanAcc = cleanSpec ? (accountId?.trim() || null) : null
    this.store.db.prepare('INSERT INTO web_conversations(id,owner,engine,title,updated,specialist_id,account_id) VALUES (?,?,?,?,?,?,?)')
      .run(id, owner, engine, title, new Date().toISOString(), cleanSpec, cleanAcc)
    return {
      id,
      engine,
      title,
      ...(cleanSpec ? { specialistId: cleanSpec } : {}),
      ...(cleanAcc ? { accountId: cleanAcc } : {}),
    }
  }

  cardConversation(owner:string, card:string) {
    return this.store.db.prepare('SELECT c.id,c.title,c.engine FROM chat_messages m JOIN web_conversation_messages w ON m.id=w.message_id JOIN web_conversations c ON c.id=w.conversation_id WHERE m.card_id=? AND c.owner=? AND c.specialist_id IS NULL LIMIT 1')
      .get(card,owner) as unknown as Conversation | undefined
  }

  addChatMessage(input: Omit<ChatMessage, 'id' | 'createdAt'>, owner?: string, conversation?: string) {
    const message = { ...input, id: randomUUID(), createdAt: new Date().toISOString() }
    this.store.db.prepare('INSERT INTO chat_messages VALUES (?,?,?,?,?,?,?)')
      .run(message.id, input.sender, input.channel, input.domain ?? null, input.text, input.cardId ?? null, message.createdAt)
    if (owner) this.store.db.prepare('INSERT INTO chat_owners VALUES (?,?)').run(message.id, owner)
    if (conversation && owner) {
      this.store.db.prepare('INSERT INTO web_conversation_messages VALUES (?,?)').run(message.id, conversation)
      this.store.db.prepare('UPDATE web_conversations SET updated=? WHERE id=? AND owner=?').run(message.createdAt,conversation,owner)
    }
    return message
  }

  listChatMessages(limit = 80, owner?: string, conversation?: string) {
    return this.store.db.prepare(`SELECT id,sender,channel,domain,text,card_id cardId,created_at createdAt
      FROM chat_messages WHERE NOT EXISTS (SELECT 1 FROM chat_owners WHERE message_id=id AND owner<>?)
      AND COALESCE((SELECT conversation_id FROM web_conversation_messages WHERE message_id=id),'')=?
      ORDER BY created_at DESC,rowid DESC LIMIT ?`).all(owner ?? null, conversation ?? '', limit).reverse()
      .map(row => Object.fromEntries(Object.entries(row).filter(([, v]) => v !== null)) as unknown as ChatMessage)
  }

  session(scope: string) {
    const row = this.store.db.prepare('SELECT session_id FROM sessions WHERE scope_key=? AND turn_count<?').get(scope, TURN_LIMIT)
    return row?.session_id as string | undefined
  }

  rememberSession(scope: string, id: string) {
    this.store.db.prepare(`INSERT INTO sessions VALUES (?,?,1,datetime('now')) ON CONFLICT(scope_key) DO UPDATE SET
      turn_count=CASE WHEN session_id=excluded.session_id AND turn_count<${TURN_LIMIT} THEN turn_count+1 ELSE 1 END,
      session_id=excluded.session_id,updated_at=excluded.updated_at`).run(scope, id)
  }

  clearSession(scope: string) {
    this.store.db.prepare('DELETE FROM sessions WHERE scope_key=?').run(scope)
  }
}
