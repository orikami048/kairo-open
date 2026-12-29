import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

export type McpScope = 'read' | 'control'

export interface McpTokenRecord {
  id: string
  label: string
  scope: McpScope
  prefix: string
  createdAt: number
  lastUsedAt?: number
  revokedAt?: number
}

export interface McpAuditEntry {
  id: number
  ts: number
  clientLabel: string
  tokenId?: string
  scope: McpScope
  tool: string
  ok: boolean
  durationMs: number
  errorCode?: string
}

export type McpAuthResult =
  | { ok: true; clientLabel: string; tokenId?: string; scope: McpScope; via: 'token' | 'legacy_secret' | 'local_default' }
  | { ok: false; status: 401 | 403 | 429; error: string }

const PREFIX_LENGTH = 12
const WINDOW_MS = 60_000

function digest(token: string) {
  return createHash('sha256').update(token).digest('hex')
}

function equal(a: string, b: string) {
  const actual = Buffer.from(a)
  const expected = Buffer.from(b)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

// 防止把误粘贴到客户端名称等元数据中的凭据写入数据库。
function safeMetadata(value: string) {
  return value.replace(/kmcp_[\w-]{43}|\bBearer\s+\S+/gi, '***')
}

export class McpAuthManager {
  private readonly db: DatabaseSync
  private readonly clients = new Map<string, { times: number[]; active: number }>()
  private nextCleanup = 0
  private chatting = false

  constructor(db: DatabaseSync) {
    this.db = db
    db.exec(`
      CREATE TABLE IF NOT EXISTS mcp_tokens (
        id TEXT PRIMARY KEY, label TEXT NOT NULL,
        scope TEXT NOT NULL CHECK(scope IN ('read','control')),
        prefix TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS mcp_tokens_active ON mcp_tokens(prefix) WHERE revoked_at IS NULL;
      CREATE TABLE IF NOT EXISTS mcp_audit_logs (
        id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, client_label TEXT NOT NULL,
        token_id TEXT, scope TEXT NOT NULL CHECK(scope IN ('read','control')),
        tool TEXT NOT NULL, ok INTEGER NOT NULL, duration_ms INTEGER NOT NULL, error_code TEXT
      );
      CREATE TRIGGER IF NOT EXISTS mcp_audit_retention AFTER INSERT ON mcp_audit_logs BEGIN
        DELETE FROM mcp_audit_logs WHERE id <= (
          SELECT id FROM mcp_audit_logs ORDER BY id DESC LIMIT 1 OFFSET 500
        );
      END;
    `)
  }

  isEnabled(getMeta: (k: string) => string | undefined): boolean {
    return getMeta('mcp_enabled') !== '0'
  }

  setEnabled(setMeta: (k: string, v: string, ts?: number) => void, enabled: boolean): void {
    setMeta('mcp_enabled', enabled ? '1' : '0', Date.now())
  }

  listTokens(): McpTokenRecord[] {
    const rows = this.db.prepare(`SELECT id, label, scope, prefix, created_at AS createdAt,
      last_used_at AS lastUsedAt, revoked_at AS revokedAt FROM mcp_tokens
      ORDER BY created_at DESC, rowid DESC`).all()
    return rows.map(row => ({
      id: String(row.id), label: String(row.label), scope: row.scope as McpScope,
      prefix: String(row.prefix), createdAt: Number(row.createdAt),
      ...(row.lastUsedAt == null ? {} : { lastUsedAt: Number(row.lastUsedAt) }),
      ...(row.revokedAt == null ? {} : { revokedAt: Number(row.revokedAt) }),
    }))
  }

  hasActiveTokens(): boolean {
    return !!this.db.prepare('SELECT 1 FROM mcp_tokens WHERE revoked_at IS NULL LIMIT 1').get()
  }

  createToken(label: string, scope: McpScope = 'read'): { token: string; record: McpTokenRecord } {
    if (typeof label !== 'string' || !label.trim() || [...label.trim()].length > 60) {
      throw new Error('客户端名称需为 1–60 个字符')
    }
    if (scope !== 'read' && scope !== 'control') throw new Error('无效的 MCP 权限')
    const token = 'kmcp_' + randomBytes(32).toString('base64url')
    const record = {
      id: randomUUID(), label: safeMetadata(label.trim()), scope, prefix: token.slice(0, PREFIX_LENGTH), createdAt: Date.now(),
    }
    this.db.prepare(`INSERT INTO mcp_tokens(id,label,scope,prefix,token_hash,created_at)
      VALUES (?,?,?,?,?,?)`).run(record.id, record.label, scope, record.prefix, digest(token), record.createdAt)
    return { token, record }
  }

  revokeToken(id: string): boolean {
    return !!this.db.prepare('UPDATE mcp_tokens SET revoked_at=? WHERE id=? AND revoked_at IS NULL')
      .run(Date.now(), id).changes
  }

  authenticate(opts: { bearerToken?: string; legacySecret?: string; isLocalSameOrigin: boolean }): McpAuthResult {
    const secret = opts.legacySecret?.trim()
    if (!secret && !this.hasActiveTokens()) {
      return opts.isLocalSameOrigin
        ? { ok: true, clientLabel: 'local-default', scope: 'control', via: 'local_default' }
        : { ok: false, status: 403, error: '仅允许本机同源访问 MCP' }
    }

    const token = opts.bearerToken ?? ''
    if (secret && equal(token, secret)) {
      return { ok: true, clientLabel: 'legacy-secret', scope: 'control', via: 'legacy_secret' }
    }
    if (token.startsWith('kmcp_')) {
      // 前缀只用于缩小查找范围，认证始终比较完整摘要。
      const hash = digest(token)
      const rows = this.db.prepare(`SELECT id,label,scope,token_hash FROM mcp_tokens
        WHERE prefix=? AND revoked_at IS NULL`).all(token.slice(0, PREFIX_LENGTH))
      for (const row of rows) {
        if (!equal(hash, String(row.token_hash))) continue
        const used = this.db.prepare('UPDATE mcp_tokens SET last_used_at=? WHERE id=? AND revoked_at IS NULL')
          .run(Date.now(), row.id)
        if (used.changes) {
          return { ok: true, clientLabel: String(row.label), tokenId: String(row.id), scope: row.scope as McpScope, via: 'token' }
        }
      }
    }
    return { ok: false, status: 401, error: 'MCP 访问需要有效凭证' }
  }

  acquireRateSlot(clientKey: string, isChat: boolean): { ok: true; release: () => void } | { ok: false; error: string } {
    const now = Date.now()
    const cutoff = now - WINDOW_MS
    if (now >= this.nextCleanup) {
      for (const [key, client] of this.clients) {
        if (!client.active && (client.times.at(-1) ?? 0) <= cutoff) this.clients.delete(key)
      }
      this.nextCleanup = now + WINDOW_MS
    }
    const state = this.clients.get(clientKey) ?? { times: [], active: 0 }
    while (state.times.length && state.times[0] <= cutoff) state.times.shift()
    if (state.times.length >= 60) return { ok: false, error: '每分钟最多 60 次 MCP 请求' }
    if (state.active >= 4) return { ok: false, error: '每个客户端最多并发 4 次 MCP 请求' }
    if (isChat && this.chatting) return { ok: false, error: '已有聊天正在进行，请稍后再试' }
    state.times.push(now)
    state.active++
    if (isChat) this.chatting = true
    this.clients.set(clientKey, state)
    let released = false
    return {
      ok: true,
      release: () => {
        if (released) return
        released = true
        state.active--
        if (isChat) this.chatting = false
      },
    }
  }

  recordAudit(entry: Omit<McpAuditEntry, 'id' | 'ts'>): void {
    this.db.prepare(`INSERT INTO mcp_audit_logs(ts,client_label,token_id,scope,tool,ok,duration_ms,error_code)
      VALUES (?,?,?,?,?,?,?,?)`).run(Date.now(), safeMetadata(entry.clientLabel), entry.tokenId ? safeMetadata(entry.tokenId) : null,
      entry.scope, safeMetadata(entry.tool), Number(entry.ok), Math.max(0, Math.round(entry.durationMs)),
      entry.errorCode ? safeMetadata(entry.errorCode) : null)
  }

  listAudit(limit = 50): McpAuditEntry[] {
    const rows = this.db.prepare(`SELECT id, ts, client_label AS clientLabel, token_id AS tokenId, scope,
      tool, ok, duration_ms AS durationMs, error_code AS errorCode FROM mcp_audit_logs ORDER BY id DESC LIMIT ?`)
      .all(Number.isSafeInteger(limit) ? Math.max(0, Math.min(limit, 500)) : 50)
    return rows.map(row => ({
      id: Number(row.id), ts: Number(row.ts), clientLabel: String(row.clientLabel),
      ...(row.tokenId == null ? {} : { tokenId: String(row.tokenId) }),
      scope: row.scope as McpScope, tool: String(row.tool), ok: !!row.ok, durationMs: Number(row.durationMs),
      ...(row.errorCode == null ? {} : { errorCode: String(row.errorCode) }),
    }))
  }
}
