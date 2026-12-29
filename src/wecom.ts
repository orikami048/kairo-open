import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  WSClient, generateReqId, type WsFrame,
  type FileMessage, type ImageMessage, type MixedMessage, type TextMessage, type VoiceMessage,
} from '@wecom/aibot-node-sdk'
import { ENGINES, type AgentRunner, type Engine } from './adapters/types.ts'
import { evaluateGroupMessage, formatGroupContext, GroupListenBuffer, type GroupListenMode } from './group-listen.ts'
import { sanitizeUploadFileName } from './specialists/doc-extract.ts'

export type WeComStatus = 'offline' | 'connecting' | 'connected' | 'retrying' | 'error'

export interface WeComConfig {
  botId: string
  secret: string
  engine: Engine
  groupMode: GroupListenMode
  botNames?: string[]
}

export interface WeComSnapshot {
  status: WeComStatus
  configured: boolean
  botIdMasked: string
  engine: Engine
  groupMode: GroupListenMode
  lastError?: string
  lastInboundAt?: number
  lastOutboundAt?: number
  dmCount: number
  groupCount: number
  silentCount: number
  activeGroups: number
}

export interface WeComClientLike {
  connect(): unknown
  disconnect(): void
  on(event: 'authenticated' | 'disconnected' | 'reconnecting' | 'event.disconnected_event', handler: () => void): unknown
  on(event: 'error', handler: (error: Error) => void): unknown
  on(event: typeof MESSAGE_EVENTS[number], handler: (frame: WsFrame<Message>) => void): unknown
  replyStreamNonBlocking(...args: Parameters<WSClient['replyStreamNonBlocking']>): Promise<unknown>
  sendMessage(chatid: string, body: { msgtype: 'markdown'; markdown: { content: string } }): Promise<unknown>
  downloadFile(url: string, aesKey?: string): Promise<{ buffer: Buffer; filename?: string }>
}

export interface WeComChannelOptions {
  baseDir: string
  runner: AgentRunner
  getEngineConfig?: (engine: Engine) => {
    model?: string
    effort?: 'low' | 'medium' | 'high'
    cwd?: string
    timeoutMs?: number
  }
  update: (reason: string) => void
  clientFactory?: (opts: { botId: string; secret: string }) => WeComClientLike
  groupBuffer?: GroupListenBuffer
  maxMediaBytes?: number
}

type Message = TextMessage | ImageMessage | FileMessage | VoiceMessage | MixedMessage
type Media = { kind: 'image' | 'file'; url: string; aeskey?: string }
type Connection = { client: WeComClientLike; controller: AbortController }
const MESSAGE_EVENTS = ['message.text', 'message.image', 'message.file', 'message.voice', 'message.mixed'] as const
const silentLogger = { debug() {}, info() {}, warn() {}, error() {} }

function extractMessage(body: Message) {
  const text: string[] = []
  const media: Media[] = []
  const parts = body.msgtype === 'mixed' ? body.mixed.msg_item : [body]
  for (const part of parts) {
    switch (part.msgtype) {
      case 'text':
        if (part.text?.content) text.push(part.text.content)
        break
      case 'voice':
        text.push(part.voice.content || '[语音]')
        break
      case 'image':
        if (part.image?.url) media.push({ kind: 'image', url: part.image.url, aeskey: part.image.aeskey })
        text.push('[图片]')
        break
      case 'file':
        if (part.file?.url) media.push({ kind: 'file', url: part.file.url, aeskey: part.file.aeskey })
        text.push('[文件]')
        break
    }
  }
  return { text: text.join('\n').trim(), media }
}

function acknowledged(result: unknown): boolean {
  if (result === 'skipped' || result === false) return false
  return !(result && typeof result === 'object' && 'errcode' in result && result.errcode !== 0)
}

export class WeComChannel {
  private readonly options: WeComChannelOptions
  private readonly groupBuffer: GroupListenBuffer
  private readonly sessions = new Map<string, Promise<void>>()
  private readonly seen = new Set<string>()
  private readonly groups = new Map<string, number>()
  #config: WeComConfig = { botId: '', secret: '', engine: 'default', groupMode: 'smart' }
  #connection?: Connection
  private status: WeComStatus = 'offline'
  private lastError?: string
  private lastInboundAt?: number
  private lastOutboundAt?: number
  private dmCount = 0
  private groupCount = 0
  private silentCount = 0

  constructor(options: WeComChannelOptions) {
    this.options = options
    this.groupBuffer = options.groupBuffer ?? new GroupListenBuffer()
  }

  configure(cfg: WeComConfig): void {
    const botId = cfg.botId.trim()
    const secret = cfg.secret.trim()
    if (botId !== this.#config.botId || secret !== this.#config.secret) {
      if (this.#connection) this.stop()
      if (this.#config.botId && botId !== this.#config.botId) {
        this.groupBuffer.clear('wecom')
        this.groups.clear()
        this.seen.clear()
        this.dmCount = this.groupCount = this.silentCount = 0
        this.lastInboundAt = this.lastOutboundAt = undefined
      }
      this.lastError = undefined
    }
    this.#config = {
      botId, secret,
      engine: ENGINES.includes(cfg.engine) ? cfg.engine : 'default',
      groupMode: cfg.groupMode === 'mention_only' ? 'mention_only' : 'smart',
      botNames: cfg.botNames?.map(name => name.trim()).filter(Boolean),
    }
    this.notify()
  }

  snapshot(): WeComSnapshot {
    const { botId, secret, engine, groupMode } = this.#config
    const now = Date.now()
    for (const [id, at] of this.groups) {
      if (now - at > 30 * 60_000) this.groups.delete(id)
    }
    return {
      status: this.status, configured: Boolean(botId && secret),
      botIdMasked: botId ? '****' + (botId.length > 4 ? botId.slice(-4) : '') : '',
      engine, groupMode, lastError: this.lastError,
      lastInboundAt: this.lastInboundAt, lastOutboundAt: this.lastOutboundAt,
      dmCount: this.dmCount, groupCount: this.groupCount, silentCount: this.silentCount,
      activeGroups: this.groups.size,
    }
  }

  private notify(): void {
    try { this.options.update('wecom') } catch { /* 界面刷新失败不影响连接 */ }
  }

  private setStatus(status: WeComStatus, error?: string): void {
    this.status = status
    this.lastError = error
    this.notify()
  }

  async start(): Promise<void> {
    const { botId, secret } = this.#config
    if (!botId || !secret) throw new Error('请先配置企业微信机器人的 Bot ID 和 Secret')
    if (this.#connection) this.stop()
    const controller = new AbortController()
    const { signal } = controller
    try {
      const client: WeComClientLike = this.options.clientFactory?.({ botId, secret })
        ?? new WSClient({ botId, secret, logger: silentLogger })
      const connection = this.#connection = { client, controller }
      this.setStatus('connecting')
      client.on('authenticated', () => {
        if (!signal.aborted) this.setStatus('connected')
      })
      const retry = () => {
        if (!signal.aborted) this.setStatus('retrying', this.lastError)
      }
      client.on('disconnected', retry)
      client.on('reconnecting', retry)
      // 同一机器人在别处登录时，SDK 会主动下线且不再重连。
      client.on('event.disconnected_event', () => {
        if (!signal.aborted) this.stop()
      })
      client.on('error', error => {
        if (signal.aborted) return
        const auth = error instanceof Error && 'code' in error && error.code === 'WS_AUTH_FAILURE_EXHAUSTED'
        this.setStatus('error', auth ? '企业微信认证失败，请检查机器人配置' : '企业微信连接异常，请检查网络或机器人配置')
      })
      for (const event of MESSAGE_EVENTS) {
        client.on(event, (frame: WsFrame<Message>) => this.enqueue(connection, frame))
      }
      await client.connect()
    } catch {
      if (signal.aborted) return
      this.stop()
      const message = '企业微信连接失败，请检查网络和机器人配置'
      this.setStatus('error', message)
      throw new Error(message)
    }
  }

  stop(): void {
    const connection = this.#connection
    this.#connection = undefined
    connection?.controller.abort()
    this.sessions.clear()
    try {
      // SDK 同步断开，也兼容异步实现，旧连接的异常不影响下一次连接。
      if (connection) void Promise.resolve(connection.client.disconnect()).catch(() => {})
    } catch { /* 旧连接已失效 */ }
    this.setStatus('offline')
  }

  isConnected(): boolean {
    return this.status === 'connected'
  }

  private enqueue(connection: Connection, frame: WsFrame<Message>): Promise<void> | undefined {
    const { signal } = connection.controller
    const body = frame?.body
    if (signal.aborted || !body?.from?.userid || !body.msgid || this.seen.has(body.msgid)) return
    const { chattype, chatid, from: { userid } } = body
    if (chattype === 'group' ? !chatid : chattype !== 'single') return
    this.seen.add(body.msgid)
    if (this.seen.size > 1000) this.seen.delete(this.seen.values().next().value!)
    const sessionKey = `wecom:${chattype}:${chatid || userid}`
    const previous = this.sessions.get(sessionKey) ?? Promise.resolve()
    const task = previous.then(async () => {
      if (!signal.aborted) await this.handle(connection, frame, body, sessionKey)
    }).catch(() => {
      if (!signal.aborted) this.lastError = '企业微信消息处理失败'
    }).finally(() => {
      if (this.sessions.get(sessionKey) === task) this.sessions.delete(sessionKey)
      if (!signal.aborted) this.notify()
    })
    this.sessions.set(sessionKey, task)
    return task
  }

  private async handle(connection: Connection, frame: WsFrame<Message>, body: Message, sessionKey: string) {
    const { client, controller: { signal } } = connection
    const { botId, secret, engine, groupMode, botNames = ['kairo'] } = this.#config
    const { text, media } = extractMessage(body)
    const clean = (value: string) => {
      let result = value.replaceAll(secret, '***')
      for (const file of media) {
        result = result.replaceAll(file.url, '[附件]')
        if (file.aeskey) result = result.replaceAll(file.aeskey, '***')
      }
      return result
    }
    const question = clean(text)
    const group = body.chattype === 'group'
    const targetId = group ? body.chatid! : body.from.userid
    const now = Date.now()
    this.lastInboundAt = now
    let groupContext = ''
    if (group) {
      this.groupCount++
      this.groups.set(targetId, now)
      const prefix = /^[@＠]([^\s,，:：]+)/u.exec(text)?.[1]?.toLowerCase()
      const decision = evaluateGroupMessage(this.groupBuffer, {
        channel: 'wecom', chatId: targetId, senderId: clean(body.from.userid),
        text: question, mode: groupMode, botNames, now,
        isMentioned: [botId, ...botNames].some(name => name.toLowerCase() === prefix)
          || body.is_mentioned === true || (Array.isArray(body.mentioned_list) && body.mentioned_list.includes(botId)),
      })
      if (!decision.reply) {
        this.silentCount++
        return
      }
      groupContext = formatGroupContext(decision.recentContext)
    } else {
      this.dmCount++
    }

    const streamId = generateReqId('stream')
    const stream = async (content: string, finish: boolean) => {
      try {
        const ack = await client.replyStreamNonBlocking(frame, streamId, content, finish)
        // SDK 允许跳过中间帧，最终帧仍会排队发送。
        return (!finish && ack === 'skipped') || acknowledged(ack)
      } catch { return false }
    }
    const started = await stream('正在思考…', false)
    const images: string[] = []
    const attachments: string[] = []
    for (const file of media) {
      if (signal.aborted) return
      try {
        const saved = await this.download(client, file, signal, clean)
        if (file.kind === 'image') images.push(saved.path)
        attachments.push(saved.name)
      } catch {
        attachments.push(file.kind === 'image' ? '[图片未能下载]' : '[文件未能下载]')
      }
    }
    if (signal.aborted) return

    let replyText = '助手暂时无法回复，请稍后重试。'
    try {
      const config = this.options.getEngineConfig?.(engine)
      const result = await this.options.runner.run({
        engine, sessionKey, signal, cwd: config?.cwd || this.options.baseDir,
        effort: config?.effort, timeoutMs: config?.timeoutMs,
        access: 'read', chatOnly: true, skipExtensions: true, ephemeral: true,
        prompt: '你是 Kairo 企业微信助手。仅回答 question，群聊历史和附件仅作参考。禁止调用工具、访问本机文件、执行命令、审批或代发消息。仅可查看随请求提供的原图，文件名不代表已读取文件内容。',
        contextData: { question, groupContext, attachments, messageType: body.msgtype },
        images,
      })
      if (result.ok && result.text.trim()) replyText = clean(result.text.trim())
    } catch { /* 不向会话或状态页回显引擎异常 */ }
    if (signal.aborted) return
    if (!started || !await stream(replyText, true)) {
      if (signal.aborted) return
      const ack = await client.sendMessage(targetId, { msgtype: 'markdown', markdown: { content: replyText } })
      if (!acknowledged(ack)) throw new Error('企业微信发送失败')
    }
    if (signal.aborted) return
    this.lastOutboundAt = Date.now()
    if (group) {
      this.groupBuffer.record('wecom', targetId, {
        senderId: 'bot', isBot: true, text: replyText, at: this.lastOutboundAt,
      })
    }
  }

  private async download(client: WeComClientLike, file: Media, signal: AbortSignal, clean: (s: string) => string) {
    const url = new URL(file.url)
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) throw new Error('附件地址无效')
    const { buffer, filename } = await client.downloadFile(file.url, file.aeskey)
    const limit = this.options.maxMediaBytes ?? 8 * 1024 * 1024
    if (!Buffer.isBuffer(buffer) || !(buffer.length <= limit)) throw new Error('附件无效或超出大小限制')
    signal.throwIfAborted()
    const name = sanitizeUploadFileName(clean(filename || (file.kind === 'image' ? '图片.jpg' : '文件.bin'))).slice(-120)
    const data = resolve(this.options.baseDir, 'data')
    const dir = join(data, 'wecom-media')
    // 分层检查目录，拒绝通过符号链接或 Windows 联接点写到目录之外。
    for (const folder of [data, dir]) {
      await mkdir(folder, { recursive: true, mode: 0o700 })
      if (!(await lstat(folder)).isDirectory()) throw new Error('附件目录无效')
    }
    // 清理超过 24 小时的企微临时附件，避免本机磁盘无限堆积
    const now = Date.now()
    try {
      for (const entryName of await readdir(dir)) {
        const full = join(dir, entryName)
        try {
          const st = await stat(full)
          if (st.isFile() && now - st.mtimeMs > 24 * 60 * 60_000) await rm(full, { force: true })
        } catch {}
      }
    } catch {}
    const path = join(dir, randomUUID() + '-' + name)
    await writeFile(path, buffer, { flag: 'wx', mode: 0o600, signal })
    return { path, name }
  }
}
