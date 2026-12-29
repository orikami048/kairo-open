import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'

export const WX_BASE = 'https://ilinkai.weixin.qq.com'
export const WX_CDN_BASE = 'https://novac2c.cdn.weixin.qq.com/c2c'
const WX_MAX_MEDIA_BYTES = 8 * 1024 * 1024

export interface WxAccount {
  bot: string
  user?: string
  token: string
  base: string
}

export interface WxMediaItem {
  type: 'image' | 'file'
  url?: string
  encryptQueryParam?: string
  aesKey?: string
  fileName?: string
  size?: number
}

export interface WxMessage {
  id: string
  user: string
  text: string
  context: string
  occurredAt?: number
  media?: WxMediaItem[]
}

export interface WxApi {
  qr(signal: AbortSignal): Promise<{ key: string, content: string }>
  poll(key: string, base: string, signal: AbortSignal, code?: string): Promise<{
    status: string, base?: string, account?: WxAccount
  }>
  updates(account: WxAccount, cursor: string, signal: AbortSignal): Promise<{
    cursor: string, messages: WxMessage[], timedOut?: boolean
  }>
  send(account: WxAccount, msg: WxMessage, text: string, signal: AbortSignal): Promise<void>
  getConfig?(account: WxAccount, userId: string, contextToken: string, signal: AbortSignal): Promise<{ typingTicket?: string }>
  sendTyping?(account: WxAccount, userId: string, typingTicket: string, status: 1 | 2, signal: AbortSignal): Promise<void>
  downloadMedia?(account: WxAccount, item: WxMediaItem, signal: AbortSignal): Promise<{ buffer: Buffer, fileName: string, mimeType: string }>
  sendMedia?(account: WxAccount, msg: WxMessage, file: { buffer: Buffer, fileName: string, kind: 'image' | 'file' }, signal: AbortSignal): Promise<void>
}

export class WxExpired extends Error {
  constructor() {
    super('微信登录已过期 (-14)')
    this.name = 'WxExpired'
  }
}

type Fields = Record<string, unknown>

function object(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function required(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('微信接口字段无效')
  return value
}

function origin(base: string): string {
  // Check the raw authority since URL normalizes explicit :443 away.
  if (!/^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*weixin\.qq\.com\/?$/i.test(base)) {
    throw new Error('微信接口地址无效')
  }
  return base.toLowerCase().replace(/\/$/, '')
}

function decode(body: string): Fields {
  // Node exposes the original numeric literal even when the JS number was rounded.
  const data: unknown = JSON.parse(body, (key: string, value: unknown, context?: { source?: string }) =>
    key === 'message_id' && typeof value === 'number' ? context?.source : value)
  if (!object(data)) throw new Error('微信响应无效')
  const codes = [data.ret, data.errcode]
  if (codes.includes(-14) || codes.includes('-14')) throw new WxExpired()
  if (codes.some(code => code !== undefined && code !== 0 && code !== '0')) {
    throw new Error('微信接口返回错误')
  }
  return data
}

function safeWxMediaUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  try {
    const parsed = new URL(raw.trim())
    if (parsed.protocol !== 'https:') return undefined
    if (!/(?:^|\.)weixin\.qq\.com$/i.test(parsed.hostname)) return undefined
    return parsed.toString()
  } catch {
    return undefined
  }
}

function sanitizeWxFileName(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string' || !raw.trim()) return fallback
  const cleaned = raw.trim().replace(/[\\/:*?"<>|\x00-\x1f\x7f]+/g, '_').replace(/\.{2,}/g, '.').slice(0, 100)
  return cleaned && cleaned !== '.' ? cleaned : fallback
}

function parseAesKey(raw: unknown): Buffer | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  const s = raw.trim()
  if (/^[0-9a-f]{32}$/i.test(s)) return Buffer.from(s, 'hex')
  try {
    const buf = Buffer.from(s, 'base64')
    if (buf.length === 16) return buf
    const ascii = buf.toString('utf8').trim()
    if (/^[0-9a-f]{32}$/i.test(ascii)) return Buffer.from(ascii, 'hex')
  } catch {}
  return undefined
}

function decryptAes128Ecb(cipherText: Buffer, key: Buffer): Buffer {
  const decipher = createDecipheriv('aes-128-ecb', key, null)
  return Buffer.concat([decipher.update(cipherText), decipher.final()])
}

function encryptAes128Ecb(plainText: Buffer, key: Buffer): Buffer {
  const cipher = createCipheriv('aes-128-ecb', key, null)
  return Buffer.concat([cipher.update(plainText), cipher.final()])
}

function parseMediaItem(item: Fields): WxMediaItem | undefined {
  if (item.type === 2 && object(item.image_item)) {
    const img = item.image_item
    const media = object(img.media) ? img.media : undefined
    const encryptQueryParam = typeof media?.encrypt_query_param === 'string' && media.encrypt_query_param.trim()
      ? media.encrypt_query_param.trim()
      : undefined
    const url = safeWxMediaUrl(img.url ?? img.cdn_url ?? media?.full_url ?? media?.cdn_url)
    const rawKey = media?.aes_key ?? img.aeskey ?? img.aes_key
    const aesKey = typeof rawKey === 'string' && rawKey.trim() ? rawKey.trim() : undefined
    if (!url && !encryptQueryParam) return undefined
    const size = Number(img.mid_size ?? img.hd_size ?? img.size)
    return {
      type: 'image',
      ...(url ? { url } : {}),
      ...(encryptQueryParam ? { encryptQueryParam } : {}),
      ...(aesKey ? { aesKey } : {}),
      fileName: sanitizeWxFileName(img.file_name, 'weixin-image.jpg'),
      ...(Number.isFinite(size) && size > 0 ? { size } : {}),
    }
  }
  if (item.type === 4 && object(item.file_item)) {
    const file = item.file_item
    const media = object(file.media) ? file.media : undefined
    const encryptQueryParam = typeof media?.encrypt_query_param === 'string' && media.encrypt_query_param.trim()
      ? media.encrypt_query_param.trim()
      : undefined
    const url = safeWxMediaUrl(file.url ?? file.cdn_url ?? media?.full_url ?? media?.cdn_url)
    const rawKey = media?.aes_key ?? file.aeskey ?? file.aes_key
    const aesKey = typeof rawKey === 'string' && rawKey.trim() ? rawKey.trim() : undefined
    if (!url && !encryptQueryParam) return undefined
    const size = Number(file.len ?? file.size)
    return {
      type: 'file',
      ...(url ? { url } : {}),
      ...(encryptQueryParam ? { encryptQueryParam } : {}),
      ...(aesKey ? { aesKey } : {}),
      fileName: sanitizeWxFileName(file.file_name, 'weixin-file'),
      ...(Number.isFinite(size) && size > 0 ? { size } : {}),
    }
  }
  return undefined
}

function privateMessages(rows: unknown, account: WxAccount): WxMessage[] {
  if (rows === undefined) return []
  if (!Array.isArray(rows)) throw new Error('微信消息列表无效')
  const messages: WxMessage[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    if (!object(row) || row.message_type !== 1 || row.group_id || row.group_chat_id || row.group || row.is_group) continue
    const { from_user_id: user, message_id: id, item_list: items } = row
    // ilink_user_id identifies the human who scanned, not the bot.
    if (typeof user !== 'string' || !user || user === account.bot ||
        user.endsWith('@chatroom') || user.endsWith('@im.chatroom')) continue
    if (typeof id !== 'string' || !id || seen.has(user + ':' + id) || !Array.isArray(items)) continue
    const parts: string[] = []
    const media: WxMediaItem[] = []
    for (const item of items) {
      if (!object(item)) continue
      if (item.type === 1 && object(item.text_item) && typeof item.text_item.text === 'string') {
        parts.push(item.text_item.text)
      } else {
        const parsed = parseMediaItem(item)
        if (parsed && media.length < 3) media.push(parsed)
      }
    }
    const text = parts.join('\n').trim()
      ? parts.join('\n')
      : media.map(m => m.type === 'image' ? '[图片]' : `[文件: ${m.fileName || '附件'}]`).join('\n')
    if (!text.trim()) continue
    seen.add(user + ':' + id)
    const rawTs = Number(row.create_time_ms ?? row.create_time)
    const occurredAt = Number.isFinite(rawTs) && rawTs > 0
      ? (rawTs < 1e12 ? rawTs * 1000 : rawTs)
      : undefined
    messages.push({
      id, user, text, context: typeof row.context_token === 'string' ? row.context_token : '',
      ...(occurredAt !== undefined ? { occurredAt } : {}),
      ...(media.length ? { media } : {}),
    })
  }
  return messages
}

function* chunks(text: string) {
  let part = ''
  let bytes = 0
  for (const char of text) {
    const size = Buffer.byteLength(char)
    if (bytes + size > 2000) {
      yield part
      part = ''
      bytes = 0
    }
    part += char
    bytes += size
  }
  if (part) yield part
}

export class WeixinApi implements WxApi {
  private readonly request: typeof fetch

  constructor(fetchImpl: typeof fetch = fetch) {
    this.request = fetchImpl
  }

  private async call(base: string, path: string, signal: AbortSignal, longPoll: boolean,
    post?: { token: string, body: Fields }): Promise<Fields> {
    const url = origin(base) + '/ilink/bot/' + path
    const headers: Record<string, string> = {
      'iLink-App-Id': 'bot',
      'iLink-App-ClientVersion': String(0x02040a),
    }
    if (post) {
      headers['Content-Type'] = 'application/json'
      headers.AuthorizationType = 'ilink_bot_token'
      headers.Authorization = 'Bearer ' + required(post.token)
      headers['X-WECHAT-UIN'] = Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64')
    }
    const timeout = AbortSignal.timeout(longPoll ? 40_000 : 15_000)
    const combined = AbortSignal.any([signal, timeout])
    try {
      combined.throwIfAborted()
      const response = await this.request(url, {
        method: post ? 'POST' : 'GET', headers, redirect: 'error', signal: combined,
        body: post ? JSON.stringify({
          ...post.body, base_info: { channel_version: '2.4.10', bot_agent: 'Kairo' },
        }) : undefined,
      })
      const body = await response.text()
      combined.throwIfAborted()
      if (!response.ok) throw new Error('HTTP error')
      return decode(body)
    } catch (error) {
      if (signal.aborted) throw new DOMException('微信请求已取消', 'AbortError')
      if (timeout.aborted || (error instanceof Error && error.name === 'TimeoutError')) {
        if (longPoll) return { __kairoLongPollTimeout: true }
        throw new Error('微信请求超时')
      }
      if (error instanceof WxExpired) throw error
      // Fetch and JSON parse errors may contain credentials or message content.
      throw new Error('微信接口请求失败')
    }
  }

  async qr(signal: AbortSignal) {
    const data = await this.call(WX_BASE, 'get_bot_qrcode?bot_type=3', signal, false)
    return { key: required(data.qrcode), content: required(data.qrcode_img_content) }
  }

  async poll(key: string, base: string, signal: AbortSignal, code?: string) {
    const query = new URLSearchParams({ qrcode: key })
    if (code !== undefined) query.set('verify_code', code)
    const data = await this.call(base, 'get_qrcode_status?' + query, signal, true)
    const status = required(data.status ?? 'wait')
    if (status === 'scaned_but_redirect') {
      const host = required(data.redirect_host)
      return { status, base: origin(/^https:\/\//i.test(host) ? host : 'https://' + host) }
    }
    if (status === 'confirmed') {
      const account: WxAccount = {
        bot: required(data.ilink_bot_id), token: required(data.bot_token),
        base: origin(required(data.baseurl ?? base)),
      }
      if (data.ilink_user_id) account.user = required(data.ilink_user_id)
      return { status, account }
    }
    return { status }
  }

  async updates(account: WxAccount, cursor: string, signal: AbortSignal) {
    const data = await this.call(account.base, 'getupdates', signal, true, {
      token: account.token, body: { get_updates_buf: cursor },
    })
    if (data.__kairoLongPollTimeout === true) {
      return { cursor, messages: [], timedOut: true }
    }
    return {
      cursor: typeof data.get_updates_buf === 'string' ? data.get_updates_buf : cursor,
      messages: privateMessages(data.msgs, account),
    }
  }

  async send(account: WxAccount, msg: WxMessage, text: string, signal: AbortSignal): Promise<void> {
    for (const part of chunks(text)) {
      await this.call(account.base, 'sendmessage', signal, false, {
        token: account.token,
        body: {
          msg: {
            from_user_id: '', to_user_id: msg.user, client_id: randomUUID(),
            message_type: 2, message_state: 2,
            item_list: [{ type: 1, text_item: { text: part } }],
            context_token: msg.context,
          },
        },
      })
    }
  }

  async getConfig(account: WxAccount, userId: string, contextToken: string, signal: AbortSignal): Promise<{ typingTicket?: string }> {
    const data = await this.call(account.base, 'getconfig', signal, false, {
      token: account.token,
      body: { ilink_user_id: userId, context_token: contextToken },
    })
    return typeof data.typing_ticket === 'string' && data.typing_ticket.trim()
      ? { typingTicket: data.typing_ticket.trim() }
      : {}
  }

  async sendTyping(account: WxAccount, userId: string, typingTicket: string, status: 1 | 2, signal: AbortSignal): Promise<void> {
    await this.call(account.base, 'sendtyping', signal, false, {
      token: account.token,
      body: { ilink_user_id: userId, typing_ticket: typingTicket, status },
    })
  }

  async downloadMedia(_account: WxAccount, item: WxMediaItem, signal: AbortSignal): Promise<{ buffer: Buffer, fileName: string, mimeType: string }> {
    const targetUrl = item.url
      ? safeWxMediaUrl(item.url)
      : item.encryptQueryParam
        ? `${WX_CDN_BASE}/download?encrypted_query_param=${encodeURIComponent(item.encryptQueryParam)}`
        : undefined
    if (!targetUrl) throw new Error('微信附件地址无效')
    const timeout = AbortSignal.timeout(20_000)
    const combined = AbortSignal.any([signal, timeout])
    const response = await this.request(targetUrl, { method: 'GET', redirect: 'error', signal: combined })
    if (!response.ok) throw new Error('微信附件下载失败')
    const raw = Buffer.from(await response.arrayBuffer())
    if (raw.length > WX_MAX_MEDIA_BYTES) throw new Error('微信附件超过 8 MB 上限')
    const key = parseAesKey(item.aesKey)
    const buffer = key ? decryptAes128Ecb(raw, key) : raw
    if (buffer.length > WX_MAX_MEDIA_BYTES) throw new Error('微信附件超过 8 MB 上限')
    const fileName = sanitizeWxFileName(item.fileName, item.type === 'image' ? 'weixin-image.jpg' : 'weixin-file')
    const mimeType = response.headers.get('content-type')?.split(';')[0].trim() || (item.type === 'image' ? 'image/jpeg' : 'application/octet-stream')
    return { buffer, fileName, mimeType }
  }

  async sendMedia(account: WxAccount, msg: WxMessage, file: { buffer: Buffer, fileName: string, kind: 'image' | 'file' }, signal: AbortSignal): Promise<void> {
    if (!file.buffer.length || file.buffer.length > WX_MAX_MEDIA_BYTES) {
      throw new Error('微信发送附件需在 1B 到 8MB 之间')
    }
    const fileKey = randomBytes(16).toString('hex')
    const aesKey = randomBytes(16)
    const encrypted = encryptAes128Ecb(file.buffer, aesKey)
    const rawMd5 = createHash('md5').update(file.buffer).digest('hex')
    const uploadMeta = await this.call(account.base, 'getuploadurl', signal, false, {
      token: account.token,
      body: {
        filekey: fileKey,
        media_type: file.kind === 'image' ? 1 : 3,
        to_user_id: msg.user,
        rawsize: file.buffer.length,
        rawfilemd5: rawMd5,
        filesize: encrypted.length,
        aeskey: aesKey.toString('hex'),
        no_need_thumb: true,
      },
    })
    const uploadParam = typeof uploadMeta.upload_param === 'string' && uploadMeta.upload_param.trim()
      ? uploadMeta.upload_param.trim()
      : ''
    const uploadUrl = safeWxMediaUrl(uploadMeta.upload_full_url)
      ?? (uploadParam ? `${WX_CDN_BASE}/upload?encrypted_query_param=${encodeURIComponent(uploadParam)}&filekey=${encodeURIComponent(fileKey)}` : undefined)
    if (!uploadUrl) throw new Error('微信上传凭证无效')
    const uploadRes = await this.request(uploadUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(encrypted),
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
    })
    if (!uploadRes.ok) throw new Error('微信附件上传失败')
    const downloadParam = uploadRes.headers.get('x-encrypted-param')?.trim() || uploadParam
    const media = {
      encrypt_query_param: downloadParam,
      aes_key: Buffer.from(aesKey.toString('hex'), 'utf8').toString('base64'),
      encrypt_type: 1,
    }
    const item = file.kind === 'image'
      ? { type: 2, image_item: { media, mid_size: encrypted.length } }
      : { type: 4, file_item: { media, file_name: sanitizeWxFileName(file.fileName, 'attachment'), len: String(file.buffer.length) } }
    await this.call(account.base, 'sendmessage', signal, false, {
      token: account.token,
      body: {
        msg: {
          from_user_id: '', to_user_id: msg.user, client_id: randomUUID(),
          message_type: 2, message_state: 2,
          item_list: [item],
          context_token: msg.context,
        },
      },
    })
  }
}
