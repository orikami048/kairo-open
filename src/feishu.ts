import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { Client, defaultHttpInstance, Domain, EventDispatcher, LoggerLevel, WSClient } from '@larksuiteoapi/node-sdk'
import type { HttpInstance, HttpRequestOptions, Logger } from '@larksuiteoapi/node-sdk'
import { buildExternalApprovalDefinition, buildExternalInstancePayload, isFeishuApprovalCodeMissingError, isFeishuApprovalPermissionError } from './feishu-approval.ts'
import type { FeishuApprovalSyncResult, FeishuExternalApprovalInput } from './feishu-approval.ts'
import type { DispatchCardAction, DispatchCardActionKind } from './dispatch/contracts.ts'
import type { PendingCard } from './store.ts'

export interface IncomingMessage {
  messageId: string
  openId: string
  text: string
  attachments?: string[]
  replyTo?: string
  rawContent?: string
  chatType?: string
  chatId?: string
  mentioned?: boolean
  mentionNames?: string[]
  occurredAt?: number
}

export interface CardAction {
  operatorOpenId: string
  cardId: string
  choiceIndex?: number
  note?: string
  messageId?: string
  optionsVersion?: number
}

export interface Handlers {
  // 在向飞书 SDK 返回 ACK 前同步落盘 raw_events + inbox，彻底关闭 ACK 前崩溃丢消息窗口
  acceptIncomingMessage?(msg: IncomingMessage): { shouldProcess: boolean, inboxId?: string }
  handleIncomingMessage(msg: IncomingMessage): Promise<void>
  handleCardAction(action: CardAction): CardResponse
  handleDispatchCardAction?(action: DispatchCardAction): Promise<CardResponse> | CardResponse
}

export type DeliveryResult =
  | { status: 'accepted', remoteId?: string }
  | { status: 'retryable', reason: string }
  | { status: 'unknown', reason: string }
  | { status: 'rejected', reason: string }

export function normalizeDelivery(result: DeliveryResult | void): DeliveryResult {
  if (result && typeof result === 'object' && 'status' in result) return result
  return { status: 'accepted' }
}

export interface SendOptions {
  uuid?: string
  noRetry?: boolean
}

export interface DownloadedResource {
  buffer: Buffer
  contentType?: string
  fileName?: string
}

export interface UserNameLookupResult {
  name?: string
  status: 'ok' | 'no_scope' | 'out_of_contact_range' | 'not_found' | 'transient'
  code?: number
  reason?: string
  retryable: boolean
}

export interface FeishuTransport {
  sendText(openId: string, text: string, opts?: SendOptions): Promise<DeliveryResult | void>
  sendBossNotice?(text: string, opts?: SendOptions): Promise<DeliveryResult | void>
  sendCard(openId: string, card: PendingCard, opts?: SendOptions): Promise<string>
  patchCard(messageId: string, card: PendingCard): Promise<DeliveryResult | void>
  sendRawCard?(openId: string, card: unknown, opts?: SendOptions): Promise<string>
  patchRawCard?(messageId: string, card: unknown, retry?: boolean): Promise<void>
  isConnected?(): boolean
  getUserName?(openId: string): Promise<string | undefined>
  lookupUserName?(openId: string, force?: boolean): Promise<UserNameLookupResult>
  addReaction?(messageId: string, emojiType?: string): Promise<void>
  downloadResource?(messageId: string, fileKey: string, type: 'image' | 'file'): Promise<DownloadedResource | undefined>
  uploadImage?(buffer: Buffer): Promise<string | undefined>
  sendImage?(openId: string, imageKey: string, opts?: SendOptions): Promise<DeliveryResult | void>
  sendFile?(openId: string, buffer: Buffer, fileName: string, opts?: SendOptions): Promise<DeliveryResult | void>
  supportsExternalApproval?(): boolean
  syncExternalApproval?(
    input: FeishuExternalApprovalInput,
    cachedApprovalCode?: string,
    opts?: { beforeSubmit?: () => string | null },
  ): Promise<FeishuApprovalSyncResult>
  start(handlers: Handlers): Promise<void>
}

const plain = (content: string) => ({ tag: 'plain_text', content })
const paragraph = (text: string) => ({ tag: 'div', text: plain(text) })
const md = (content: string) => ({ tag: 'markdown', content })

export function renderThinkingCard(domain: string, elapsedSec: number, stage: string, failed?: string, detail?: string) {
  if (failed) {
    return {
      schema: '2.0',
      config: { update_multi: true, enable_forward: false },
      header: { template: 'grey', title: plain('⚠️ Kairo 本轮未能完成') },
      body: { elements: [md(`**业务分舱：** ${domain}`), paragraph(failed)] },
    }
  }
  const spinner = ['◐', '◓', '◑', '◒'][elapsedSec % 4]
  const title = elapsedSec > 0
    ? `${spinner} Kairo 处理中 · ${elapsedSec}s`
    : '◐ Kairo 处理中…'
  const elements: unknown[] = [md(`**业务分舱：** ${domain}`), paragraph(stage)]
  if (detail) elements.push(paragraph(detail))
  return {
    schema: '2.0',
    config: { update_multi: true, enable_forward: false },
    header: { template: 'indigo', title: plain(title) },
    body: { elements },
  }
}

export function renderReplyCard(domain: string, reply: string) {
  return {
    schema: '2.0',
    config: { update_multi: true, enable_forward: false },
    header: { template: 'wathet', title: plain(domain === '综合' ? 'Kairo' : `Kairo · ${domain}`) },
    body: { elements: [md(reply)] },
  }
}

export function renderStaffThinkingCard(elapsedSec: number, stage: string) {
  const spinner = ['◐', '◓', '◑', '◒'][elapsedSec % 4]
  const dots = '.'.repeat((elapsedSec % 3) + 1)
  const title = elapsedSec > 0
    ? `${spinner} Kairo 正在整理 · ${elapsedSec}s`
    : '◐ Kairo 已收到，正在整理…'
  return {
    schema: '2.0',
    config: { update_multi: true, enable_forward: false },
    header: { template: 'indigo', title: plain(title) },
    body: { elements: [md(`${stage}${dots}`)] },
  }
}

export function renderStaffReplyCard(reply: string, title = 'Kairo 事务助理') {
  return {
    schema: '2.0',
    config: { update_multi: true, enable_forward: false },
    header: { template: 'wathet', title: plain(title) },
    body: { elements: [md(reply)] },
  }
}

export function renderChoiceCard(card: PendingCard) {
  const open = card.state === 'open'
  const isUrgent = Boolean(card.payload.urgent) || card.kind === 'redline_alert'
  const color = open ? (isUrgent ? 'red' : card.payload.financeApproval ? 'orange' : 'blue') : card.state === 'closed' ? 'grey' : 'green'
  const selection = card.freeText ?? card.options[card.choiceIndex ?? -1]
  const callback = (choice_index?: number) => [{
    type: 'callback',
    value: choice_index === undefined
      ? { card_id: card.cardId }
      : {
          card_id: card.cardId,
          choice_index,
          ...(card.payload.optionsVersion !== undefined ? { options_version: card.payload.optionsVersion } : {}),
        },
  }]
  const bossImageKeys = (card.payload.staffRequest?.bossImageKeys ?? [])
    .filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
    .slice(0, 4)
  const imageElements = bossImageKeys.map((imgKey, idx) => ({
    tag: 'img',
    img_key: imgKey,
    preview: true,
    corner_radius: '6px',
    alt: plain(`员工原始材料 ${idx + 1}`),
  }))
  const elements = open ? [
    card.payload.grill ? paragraph(card.body) : md(card.body),
    ...imageElements,
    ...card.options.map((label, index) => ({
      tag: 'interactive_container', width: 'fill', has_border: true,
      border_color: index === card.recommendIndex ? 'blue' : 'grey',
      corner_radius: '8px', padding: '12px 12px 12px 12px',
      behaviors: callback(index), elements: [paragraph(card.payload.grill && index < card.options.length - 3
        ? (index+1) + '. ' + label + (index === card.recommendIndex ? '（推荐）' : '') : label)],
    })),
    {
      tag: 'form', name: 'supplement_' + card.cardId, elements: [
        { tag: 'input', name: 'note', input_type: 'multiline_text', required: true, max_length: 1000,
          placeholder: plain(card.payload.grill ? '其他答案，写下你的选择'
            : card.payload.financeApproval ? '填写水单号/核销备注或退回说明（仅记备注，不自动变更状态；确认打款或退回请点击上方按钮）'
            : card.payload.staffRequest ? '选项都不合适，直接写你要回复给员工的话'
            : card.payload.autoOffer ? '也可直接写下自动回复话术，提交即开启自动处理'
            : '选项都不合适，直接写你的想法') },
        { tag: 'button', name: 'submit_note_' + card.cardId, type: 'primary',
          text: plain(card.payload.grill ? '提交答案'
            : card.payload.financeApproval ? '记录备注'
            : card.payload.staffRequest ? '发给员工'
            : card.payload.autoOffer ? '按此开启自动'
            : '提交文字'),
          form_action_type: 'submit' },
      ],
    },
  ] : [md(card.state === 'decided' ? `**你选了『${selection}』，正在处理…**` : card.body), ...imageElements]
  return {
    schema: '2.0', config: { update_multi: true, enable_forward: false },
    header: { template: color, title: plain(card.title) }, body: { elements },
  }
}

export interface CardResponse {
  toast: { type: 'success' | 'warning' | 'error', content: string }
  card?: { type: 'raw', data: ReturnType<typeof renderChoiceCard> | Record<string, unknown> }
}

export function rejectAction(content: string): CardResponse {
  return { toast: { type: 'warning', content } }
}

// SDK 1.78 的 IHandles 没有声明此回调。按 v2 事件结构检查扩展字段。
interface RawAction {
  operator?: { open_id?: unknown }
  context?: { open_message_id?: string }
  action?: {
    name?: unknown
    value?: {
      card_id?: unknown
      choice_index?: unknown
      options_version?: unknown
      dispatch_action?: unknown
      dispatch_id?: unknown
      target_id?: unknown
      draft_id?: unknown
      employee_open_id?: unknown
      alias?: unknown
    }
    form_value?: { note?: unknown }
  }
}

function parseContent(type: string, content: string) {
  const text: string[] = [], attachments: string[] = []
  function visit(node: unknown) {
    if (Array.isArray(node)) return node.forEach(visit)
    if (!node || typeof node !== 'object') return
    for (const [key, value] of Object.entries(node)) {
      if (typeof value === 'string') {
        if (['text', 'title', 'href'].includes(key)) text.push(value)
        if (['image_key', 'file_key', 'file_token'].includes(key) && value) attachments.push(key + ':' + value)
      } else visit(value)
    }
  }
  try { visit(JSON.parse(content)) } catch { text.push(content) }
  return { text: text.join(' ').trim() || `[${type}]`, attachments }
}

export function createDispatcher(handlers: Handlers) {
  return new EventDispatcher({ loggerLevel: LoggerLevel.error }).register({
    'im.message.receive_v1': ({ sender, message }) => {
      const openId = sender.sender_id?.open_id
      if (!openId || sender.sender_type !== 'user' || !message.message_id) return
      console.log('收到飞书消息', message.message_id, openId)
      const rawCreate = Number((message as { create_time?: unknown }).create_time)
      const occurredAt = Number.isFinite(rawCreate) && rawCreate > 0
        ? (rawCreate < 1e12 ? rawCreate * 1000 : rawCreate)
        : undefined
      const rawMentions = (message as { mentions?: unknown }).mentions
      const mentionNames = Array.isArray(rawMentions)
        ? rawMentions
            .map(m => (m && typeof m === 'object' && typeof (m as { name?: unknown }).name === 'string') ? (m as { name: string }).name.trim() : '')
            .filter(Boolean)
        : []
      const msg: IncomingMessage = {
        messageId: message.message_id, openId, replyTo: message.parent_id,
        chatType: message.chat_type, chatId: message.chat_id,
        mentioned: mentionNames.length > 0
          ? mentionNames.some(n => /\bkairo\b/i.test(n) || n.toLowerCase().includes('kairo'))
          : (Array.isArray(rawMentions) && rawMentions.length > 0),
        ...(mentionNames.length ? { mentionNames } : {}),
        rawContent: message.content, occurredAt,
        ...parseContent(message.message_type, message.content),
      }
      if (handlers.acceptIncomingMessage) {
        const accepted = handlers.acceptIncomingMessage(msg)
        if (!accepted.shouldProcess) return
      }
      setImmediate(() => {
        void handlers.handleIncomingMessage(msg).catch(() => console.error('飞书消息处理失败', msg.messageId))
      })
    },
    'card.action.trigger': (event: RawAction) => {
      const operatorOpenId = event.operator?.open_id
      const value = event.action?.value
      const note = event.action?.form_value?.note
      // 1) 优先处理老板/员工协同交互卡片回调（严格与审批 pending_cards 隔离）
      const namedDispatchReply = typeof event.action?.name === 'string'
        ? (event.action.name.match(/^dispatch_reply__([A-Za-z0-9_-]+?)__([A-Za-z0-9_-]+)$/)
          ?? event.action.name.match(/^dispatch_reply_([A-Za-z0-9-]+)_([A-Za-z0-9-]+)$/))
        : null
      const dispatchActionKind = (typeof value?.dispatch_action === 'string' && value.dispatch_action)
        ? value.dispatch_action
        : (namedDispatchReply ? 'emp_reply' : '')
      const allowedDispatchKinds = new Set<string>([
        'emp_ack', 'emp_complete', 'emp_block', 'emp_reply',
        'boss_cancel', 'boss_remind', 'alias_confirm', 'alias_cancel',
      ])
      if (dispatchActionKind) {
        if (!allowedDispatchKinds.has(dispatchActionKind)) return rejectAction('无效的协同卡片操作')
        if (typeof operatorOpenId !== 'string' || !operatorOpenId) return rejectAction('缺少操作人身份')
        if (!handlers.handleDispatchCardAction) return rejectAction('当前版本暂未启用协同卡片处理')
        const dispatchId = typeof value?.dispatch_id === 'string' ? value.dispatch_id : namedDispatchReply?.[1]
        const targetId = typeof value?.target_id === 'string' ? value.target_id : namedDispatchReply?.[2]
        const draftId = typeof value?.draft_id === 'string' ? value.draft_id : undefined
        const employeeOpenId = typeof value?.employee_open_id === 'string' ? value.employee_open_id : undefined
        const alias = typeof value?.alias === 'string' ? value.alias : undefined
        const cleanNote = typeof note === 'string' ? note.trim().slice(0, 1000) : undefined
        return handlers.handleDispatchCardAction({
          kind: dispatchActionKind as DispatchCardActionKind,
          operatorOpenId,
          dispatchId,
          targetId,
          draftId,
          employeeOpenId,
          alias,
          note: cleanNote,
          messageId: event.context?.open_message_id,
        })
      }
      // 2) 原有审批与决策选择卡回调（Schema 2.0 表单提交按钮兼容 action.name = submit_note_<cardId>）
      const namedCardId = typeof event.action?.name === 'string'
        ? event.action.name.match(/^submit_note_([A-Za-z0-9_-]+)$/)?.[1] : undefined
      const cardId = typeof value?.card_id === 'string' && value.card_id ? value.card_id : namedCardId
      const choiceIndex = value?.choice_index
      const rawVersion = value?.options_version
      if (rawVersion !== undefined && (typeof rawVersion !== 'number' || !Number.isSafeInteger(rawVersion) || rawVersion < 0)) {
        return rejectAction('卡片版本参数无效，请刷新后重试')
      }
      const optionsVersion = rawVersion
      if (typeof operatorOpenId !== 'string' || !operatorOpenId || !cardId) {
        return rejectAction('缺少操作人或卡片 ID')
      }
      const base = { operatorOpenId, cardId, messageId: event.context?.open_message_id }
      if (typeof choiceIndex === 'number' && Number.isInteger(choiceIndex) && choiceIndex >= 0 && note === undefined) {
        return handlers.handleCardAction({ ...base, choiceIndex, ...(optionsVersion !== undefined ? { optionsVersion } : {}) })
      }
      if (choiceIndex === undefined && typeof note === 'string' && note.trim()) {
        return handlers.handleCardAction({ ...base, note: note.trim() })
      }
      return rejectAction('请选择有效选项或填写文字')
    },
  })
}

export const FEISHU_HTTP_TIMEOUT_MS = 12_000
export const FEISHU_WS_HANDSHAKE_TIMEOUT_MS = 10_000
export const FEISHU_WS_PING_TIMEOUT_SEC = 15

function sanitizeFeishuLogPart(part: unknown, secrets: string[]): string {
  const redact = (text: string) => {
    let out = text
      .replace(/(app_secret|client_secret|authorization|tenant_access_token)["']?\s*[:=]\s*["']?[^\s,"'&}]+/gi, '$1=***')
      .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer ***')
      .replace(/https?:\/\/[^\s"'<>]+/gi, '[url]')
    for (const secret of secrets) {
      if (secret && secret.length >= 4) out = out.replaceAll(secret, '***')
    }
    return out.slice(0, 260)
  }
  if (typeof part === 'string') return redact(part)
  if (typeof part === 'number' || typeof part === 'boolean') return String(part)
  if (part && typeof part === 'object') {
    const err = part as {
      name?: unknown
      code?: unknown
      message?: unknown
      status?: unknown
      response?: { status?: unknown, data?: { code?: unknown, msg?: unknown } }
      isAxiosError?: unknown
    }
    const pieces: string[] = []
    if (typeof err.name === 'string' && err.name) pieces.push(err.name)
    if (typeof err.code === 'string' || typeof err.code === 'number') pieces.push(`code=${err.code}`)
    const status = err.response?.status ?? err.status
    if (typeof status === 'number') pieces.push(`http=${status}`)
    const bizCode = err.response?.data?.code
    if (typeof bizCode === 'number' || typeof bizCode === 'string') pieces.push(`feishuCode=${bizCode}`)
    const msg = typeof err.response?.data?.msg === 'string' && err.response.data.msg
      ? err.response.data.msg
      : typeof err.message === 'string' ? err.message : ''
    if (msg) pieces.push(redact(msg))
    return pieces.length ? pieces.join(' ') : '[object]'
  }
  return ''
}

export function createSafeFeishuLogger(appSecret: string, sink: (line: string) => void = line => console.error(line)): Logger {
  const secrets = appSecret ? [appSecret] : []
  const emit = (level: string, args: unknown[]) => {
    const summary = args.map(a => sanitizeFeishuLogPart(a, secrets)).filter(Boolean).join(' | ')
    if (summary) sink(`[feishu:${level}] ${summary}`)
  }
  return {
    error: (...msg: unknown[]) => emit('error', msg),
    warn: (...msg: unknown[]) => emit('warn', msg),
    info: () => {},
    debug: () => {},
    trace: () => {},
  }
}

export function createBoundedFeishuHttp(timeoutMs = FEISHU_HTTP_TIMEOUT_MS, baseHttp?: HttpInstance): HttpInstance {
  const base = baseHttp ?? (defaultHttpInstance as unknown as HttpInstance)
  const withTimeout = <D>(opts?: HttpRequestOptions<D>): HttpRequestOptions<D> => ({
    ...opts,
    timeout: opts?.timeout && opts.timeout > 0 ? Math.min(opts.timeout, timeoutMs) : timeoutMs,
    maxRedirects: 0,
  } as HttpRequestOptions<D>)
  return {
    request: opts => base.request(withTimeout(opts)),
    get: (url, opts) => base.get(url, withTimeout(opts)),
    delete: (url, opts) => base.delete(url, withTimeout(opts)),
    head: (url, opts) => base.head(url, withTimeout(opts)),
    options: (url, opts) => base.options(url, withTimeout(opts)),
    post: (url, data, opts) => base.post(url, data, withTimeout(opts)),
    put: (url, data, opts) => base.put(url, data, withTimeout(opts)),
    patch: (url, data, opts) => base.patch(url, data, withTimeout(opts)),
  }
}

export class LarkSdkTransport implements FeishuTransport {
  private readonly client: Client
  private readonly ws: WSClient
  readonly httpTimeoutMs: number
  readonly handshakeTimeoutMs: number
  readonly pingTimeoutSec: number
  readonly domain: 'feishu' | 'lark'

  private ready?: () => void
  private failed?: (error?: unknown) => void
  private wsStarted = false
  private readonly userNameCache = new Map<string, { result: UserNameLookupResult, expiresAt: number }>()
  private cachedExternalApprovalCode = ''

  constructor(
    appId: string,
    appSecret: string,
    onStatus?: (state: 'connecting' | 'connected' | 'error', error?: unknown) => void,
    opts?: {
      httpTimeoutMs?: number
      handshakeTimeoutMs?: number
      pingTimeoutSec?: number
      domain?: 'feishu' | 'lark'
      httpInstance?: HttpInstance
      logSink?: (line: string) => void
    },
  ) {
    this.httpTimeoutMs = opts?.httpTimeoutMs ?? FEISHU_HTTP_TIMEOUT_MS
    this.handshakeTimeoutMs = opts?.handshakeTimeoutMs ?? FEISHU_WS_HANDSHAKE_TIMEOUT_MS
    this.pingTimeoutSec = opts?.pingTimeoutSec ?? FEISHU_WS_PING_TIMEOUT_SEC
    this.domain = opts?.domain === 'lark' ? 'lark' : 'feishu'
    const httpInstance = createBoundedFeishuHttp(this.httpTimeoutMs, opts?.httpInstance)
    const logger = createSafeFeishuLogger(appSecret, opts?.logSink)
    const options = {
      appId,
      appSecret,
      domain: this.domain === 'lark' ? Domain.Lark : Domain.Feishu,
      loggerLevel: LoggerLevel.error,
      logger,
      httpInstance,
    }
    this.client = new Client(options)
    this.ws = new WSClient({
      ...options,
      autoReconnect: true,
      handshakeTimeoutMs: this.handshakeTimeoutMs,
      wsConfig: { pingTimeout: this.pingTimeoutSec },
      onReady: () => { console.log('飞书长连接已就绪'); this.ready?.() },
      onError: (err?: unknown) => this.failed ? this.failed(err) : onStatus?.('error', err),
      onReconnecting: () => { if (!this.ready) onStatus?.('connecting') },
      onReconnected: () => onStatus?.('connected'),
    })
  }

  getConnectionStatus(): { state: string, connected: boolean } {
    try {
      const info = (this.ws as unknown as { getConnectionStatus?: () => { state?: string } }).getConnectionStatus?.()
      const state = String(info?.state ?? 'unknown')
      return { state, connected: state === 'connected' }
    } catch {
      return { state: 'unknown', connected: false }
    }
  }

  isConnected(): boolean {
    if (!this.wsStarted) return true
    return this.getConnectionStatus().connected
  }

  async start(handlers: Handlers) {
    this.wsStarted = true
    const signal = Promise.withResolvers<void>()
    this.ready = signal.resolve
    this.failed = (err?: unknown) => {
      const detail = err instanceof Error ? err.message : err ? String(err) : ''
      signal.reject(new Error(detail || '飞书连接失败，请检查应用凭证和长连接配置'))
    }
    const timeout = setTimeout(() => this.failed?.(new Error('飞书连接超时，请检查网络和长连接配置')), 20_000)
    try {
      await Promise.all([signal.promise, this.ws.start({ eventDispatcher: createDispatcher(handlers) })])
    } catch (error) {
      this.close()
      throw error
    } finally {
      clearTimeout(timeout)
      this.ready = this.failed = undefined
    }
  }

  close() {
    this.failed?.()
    try {
      if (typeof this.ws.close === 'function') this.ws.close({ force: true })
    } catch { console.error('飞书长连接关闭失败') }
  }

  private async withRetry<T>(task: () => Promise<T>): Promise<T> {
    let last: unknown
    for (const waitMs of [0, 600, 1500]) {
      if (waitMs) await delay(waitMs)
      try { return await task() } catch (error) { last = error }
    }
    throw last
  }

  private async send(openId: string, type: string, content: unknown, stableUuid?: string, noRetry = false) {
    const uuid = stableUuid || randomUUID()
    const run = async () => {
      const { code, data } = await this.client.im.v1.message.create({
        params: { receive_id_type: 'open_id' },
        data: { receive_id: openId, msg_type: type, content: JSON.stringify(content), uuid },
      })
      if (code || !data?.message_id) throw new Error(`飞书发送失败 ${code}`)
      return data.message_id
    }
    return noRetry ? run() : this.withRetry(run)
  }

  async sendText(openId: string, text: string, opts?: SendOptions): Promise<DeliveryResult> {
    // 给发起人单独回复，避免老板在群里触发的内容广播到群聊。
    const parts = text.match(/[\s\S]{1,3500}/gu) ?? []
    let lastId: string | undefined
    for (let i = 0; i < parts.length; i++) {
      const uuid = opts?.uuid && parts.length === 1 ? opts.uuid : undefined
      lastId = await this.send(openId, 'text', { text: parts[i] }, uuid, !!opts?.noRetry)
    }
    return { status: 'accepted', remoteId: lastId }
  }

  sendCard(openId: string, card: PendingCard, opts?: SendOptions) {
    return this.send(openId, 'interactive', renderChoiceCard(card), opts?.uuid, !!opts?.noRetry)
  }

  sendRawCard(openId: string, card: unknown, opts?: SendOptions) {
    return this.send(openId, 'interactive', card, opts?.uuid, !!opts?.noRetry)
  }

  async patchRawCard(messageId: string, card: unknown, retry = true) {
    const run = async () => {
      const { code } = await this.client.im.v1.message.patch({
        path: { message_id: messageId }, data: { content: JSON.stringify(card) },
      })
      if (code) throw new Error(`飞书更新失败 ${code}`)
    }
    return retry ? this.withRetry(run) : run()
  }

  patchCard(messageId: string, card: PendingCard) {
    return this.patchRawCard(messageId, renderChoiceCard(card), true)
  }

  // 在员工消息气泡上即时贴一个飞书表情回执（如 OnIt 👌），毫秒级确认已收到
  async addReaction(messageId: string, emojiType = 'OnIt') {
    if (!messageId) return
    try {
      await this.client.im.v1.messageReaction.create({
        path: { message_id: messageId },
        data: { reaction_type: { emoji_type: emojiType } },
      })
    } catch { /* 表情回执失败不阻塞主流程 */ }
  }

  private async ensureExternalApprovalCode(linkUrl: string, cached?: string): Promise<{ ok: true, code: string } | { ok: false, rejected: boolean, permissionDenied?: boolean, reason: string }> {
    const existing = (cached || this.cachedExternalApprovalCode || '').trim()
    if (existing) {
      this.cachedExternalApprovalCode = existing
      return { ok: true, code: existing }
    }
    try {
      const res = await this.client.approval.v4.externalApproval.create({
        params: { user_id_type: 'open_id' },
        data: buildExternalApprovalDefinition(linkUrl),
      })
      if (res?.code === 0 && res?.data?.approval_code) {
        this.cachedExternalApprovalCode = res.data.approval_code
        return { ok: true, code: res.data.approval_code }
      }
      const msg = res?.msg || `创建三方审批定义失败 (${res?.code ?? 'unknown'})`
      if (isFeishuApprovalPermissionError(res?.code, msg)) {
        return { ok: false, rejected: true, permissionDenied: true, reason: '飞书应用缺少「审批」权限（approval:approval），请在飞书开放平台开通并发布版本后重试' }
      }
      return { ok: false, rejected: false, reason: msg }
    } catch (err) {
      const data = (err as { response?: { data?: { code?: number, msg?: string } } })?.response?.data
      const code = data?.code
      const msg = data?.msg || (err instanceof Error ? err.message : '创建三方审批定义异常')
      if (isFeishuApprovalPermissionError(code, msg)) {
        return { ok: false, rejected: true, permissionDenied: true, reason: '飞书应用缺少「审批」权限（approval:approval），请在飞书开放平台开通并发布版本后重试' }
      }
      return { ok: false, rejected: false, reason: msg }
    }
  }

  // 同步飞书三方审批留痕（幂等 UPDATE）：拍板即写入飞书审批中心「已发起/已办/抄送我」
  async syncExternalApproval(
    input: FeishuExternalApprovalInput,
    cachedApprovalCode?: string,
    opts?: { beforeSubmit?: () => string | null },
  ): Promise<FeishuApprovalSyncResult> {
    let ensured = await this.ensureExternalApprovalCode(input.linkUrl, cachedApprovalCode)
    if (!ensured.ok) {
      return { status: ensured.rejected ? 'rejected' : 'retryable', permissionDenied: ensured.permissionDenied, reason: ensured.reason }
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const abortReason = opts?.beforeSubmit?.()
      if (abortReason) {
        return { status: 'rejected', reason: abortReason }
      }
      try {
        const res = await this.client.approval.v4.externalInstance.create({
          data: buildExternalInstancePayload(ensured.code, input),
        })
        if (res?.code === 0) {
          return {
            status: 'accepted',
            remoteId: input.instanceId,
            approvalCode: ensured.code,
            instanceId: input.instanceId,
          }
        }
        const msg = res?.msg || `同步飞书审批实例失败 (${res?.code ?? 'unknown'})`
        if (isFeishuApprovalPermissionError(res?.code, msg)) {
          return { status: 'rejected', permissionDenied: true, reason: '飞书应用缺少「审批」权限（approval:approval），请在飞书开放平台开通并发布版本后重试' }
        }
        if (attempt === 0 && isFeishuApprovalCodeMissingError(res?.code, msg)) {
          this.cachedExternalApprovalCode = ''
          ensured = await this.ensureExternalApprovalCode(input.linkUrl, '')
          if (!ensured.ok) return { status: ensured.rejected ? 'rejected' : 'retryable', permissionDenied: ensured.permissionDenied, reason: ensured.reason }
          continue
        }
        return { status: 'retryable', reason: msg }
      } catch (err) {
        const data = (err as { response?: { data?: { code?: number, msg?: string } } })?.response?.data
        const code = data?.code
        const msg = data?.msg || (err instanceof Error ? err.message : '同步飞书审批实例异常')
        if (isFeishuApprovalPermissionError(code, msg)) {
          return { status: 'rejected', permissionDenied: true, reason: '飞书应用缺少「审批」权限（approval:approval），请在飞书开放平台开通并发布版本后重试' }
        }
        if (attempt === 0 && isFeishuApprovalCodeMissingError(code, msg)) {
          this.cachedExternalApprovalCode = ''
          ensured = await this.ensureExternalApprovalCode(input.linkUrl, '')
          if (!ensured.ok) return { status: ensured.rejected ? 'rejected' : 'retryable', permissionDenied: ensured.permissionDenied, reason: ensured.reason }
          continue
        }
        return { status: 'retryable', reason: msg }
      }
    }
    return { status: 'retryable', reason: '飞书审批留痕同步失败' }
  }

  // 上传图片到飞书获取本应用可用的 image_key（用于嵌入老板审批卡或直接发图，最大 10MB）
  async uploadImage(buffer: Buffer): Promise<string | undefined> {
    if (!buffer?.length || buffer.length > 10 * 1024 * 1024) return undefined
    try {
      const res = await this.client.im.image.create({
        data: { image_type: 'message', image: buffer },
      }) as { image_key?: string, data?: { image_key?: string } } | undefined
      const key = (res?.image_key || res?.data?.image_key || '').trim()
      return key || undefined
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.warn('飞书图片上传失败', msg.slice(0, 160))
      return undefined
    }
  }

  async sendImage(openId: string, imageKey: string, opts?: SendOptions): Promise<DeliveryResult> {
    if (!openId || !imageKey) return { status: 'rejected', reason: '缺少图片参数' }
    const id = await this.send(openId, 'image', { image_key: imageKey }, opts?.uuid)
    return { status: 'accepted', remoteId: id }
  }

  async sendFile(openId: string, buffer: Buffer, fileName: string, opts?: SendOptions): Promise<DeliveryResult> {
    if (!openId || !buffer?.length || buffer.length > 10 * 1024 * 1024) {
      return { status: 'rejected', reason: '文件无效或超过 10MB 上限' }
    }
    const cleanName = (fileName || 'attachment.bin').replace(/[\x00-\x1f"\\/:*?<>|]/g, '_').slice(0, 120)
    const ext = cleanName.split('.').pop()?.toLowerCase() || ''
    const fileType = ext === 'pdf' ? 'pdf'
      : ext === 'doc' || ext === 'docx' ? 'doc'
      : ext === 'xls' || ext === 'xlsx' ? 'xls'
      : ext === 'ppt' || ext === 'pptx' ? 'ppt'
      : 'stream'
    try {
      const res = await this.client.im.file.create({
        data: { file_type: fileType, file_name: cleanName, file: buffer },
      }) as { file_key?: string, data?: { file_key?: string } } | undefined
      const fileKey = (res?.file_key || res?.data?.file_key || '').trim()
      if (!fileKey) return { status: 'retryable', reason: '飞书文件上传未返回 file_key' }
      const id = await this.send(openId, 'file', { file_key: fileKey }, opts?.uuid)
      return { status: 'accepted', remoteId: id }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.warn('飞书文件转发失败', cleanName, msg.slice(0, 160))
      return { status: 'retryable', reason: msg }
    }
  }

  // 自动下载飞书消息中的图片/文件资源（需飞书应用开启 im:resource 权限；无权限、超限或失败时静默降级）
  async downloadResource(messageId: string, fileKey: string, type: 'image' | 'file'): Promise<DownloadedResource | undefined> {
    if (!messageId || !fileKey || !/^[A-Za-z0-9._-]{4,160}$/.test(fileKey)) return undefined
    const maxBytes = 10 * 1024 * 1024
    try {
      const res = await this.client.im.messageResource.get({
        path: { message_id: messageId, file_key: fileKey },
        params: { type },
      })
      const headers = (res?.headers ?? {}) as Record<string, unknown>
      const readHeader = (name: string): string | undefined => {
        for (const [k, v] of Object.entries(headers)) {
          if (k.toLowerCase() !== name) continue
          if (typeof v === 'string' && v.trim()) return v.trim()
          if (Array.isArray(v) && typeof v[0] === 'string' && v[0].trim()) return v[0].trim()
        }
        return undefined
      }
      const contentType = readHeader('content-type')
      const disposition = readHeader('content-disposition')
      const utf8Name = disposition?.match(/filename\*=UTF-8''([^;\r\n]+)/i)?.[1]
      const quotedName = disposition?.match(/filename="([^"\r\n]+)"/i)?.[1] ?? disposition?.match(/filename=([^;\r\n]+)/i)?.[1]
      let fileName: string | undefined
      if (utf8Name) {
        try { fileName = decodeURIComponent(utf8Name) } catch { fileName = utf8Name }
      } else if (quotedName) {
        fileName = quotedName.trim()
      }
      const stream = res?.getReadableStream?.()
      if (!stream) return undefined
      const buffer = await new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = []
        let total = 0
        let done = false
        const timer = setTimeout(() => {
          if (done) return
          done = true
          stream.destroy()
          reject(new Error('资源下载超时'))
        }, Math.max(15_000, this.httpTimeoutMs))
        timer.unref()
        stream.on('data', (chunk: Buffer | Uint8Array | string) => {
          if (done) return
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          total += buf.length
          if (total > maxBytes) {
            done = true
            clearTimeout(timer)
            stream.destroy()
            reject(new Error('附件超过 10MB 上限'))
            return
          }
          chunks.push(buf)
        })
        stream.once('end', () => {
          if (done) return
          done = true
          clearTimeout(timer)
          resolve(Buffer.concat(chunks, total))
        })
        stream.once('error', (err: unknown) => {
          if (done) return
          done = true
          clearTimeout(timer)
          reject(err)
        })
      })
      if (!buffer.length) return undefined
      return { buffer, contentType, fileName }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.warn('飞书附件下载失败（若未开通 im:resource 权限请在开放平台勾选）', messageId, fileKey, msg.slice(0, 160))
      return undefined
    }
  }

  private classifyContactLookupFailure(code?: number, msg?: string): UserNameLookupResult {
    const clean = (msg || '').trim()
    if ((code && [99991672, 99991663, 99991668, 99991401].includes(code))
      || /99991672|99991663|99991668|contact:user\.base|permission|scope|权限不足|没有权限|未开通/i.test(clean)) {
      return {
        status: 'no_scope',
        code,
        reason: '飞书应用未开通「获取用户基本信息」(contact:user.base:readonly) 权限，请在飞书开放平台开通并发布版本。',
        retryable: false,
      }
    }
    if ((code && [41050, 40003, 40004, 41003, 41004].includes(code))
      || /41050|no user authority|无用户权限|通讯录权限范围|visibility|visible|not in app/i.test(clean)) {
      return {
        status: 'out_of_contact_range',
        code,
        reason: '该员工不在应用的「通讯录权限范围」内（注意：飞书应用可用范围 ≠ 通讯录权限范围），请在开放平台扩大通讯录可见范围或直接备注姓名。',
        retryable: false,
      }
    }
    if ((code && [41001, 41002, 41011].includes(code))
      || /user not found|not exist|外部|跨租户|离职/i.test(clean)) {
      return {
        status: 'not_found',
        code,
        reason: '当前企业通讯录中未找到该用户（可能为外部联系人或已离职），请直接手动备注姓名。',
        retryable: false,
      }
    }
    return {
      status: 'transient',
      code,
      reason: clean ? `查询飞书通讯录暂时失败（${clean.slice(0, 120)}），稍后会自动重试。` : '查询飞书通讯录暂时超时或限流，稍后会自动重试。',
      retryable: true,
    }
  }

  // 结构化查询飞书通讯录姓名：精确区分缺权限(99991672)、不在通讯录范围(41050)与暂态网络错误
  async lookupUserName(openId: string, force = false): Promise<UserNameLookupResult> {
    if (!/^ou_[\w-]+$/.test(openId)) {
      return { status: 'not_found', reason: '无效的飞书 open_id', retryable: false }
    }
    const cached = this.userNameCache.get(openId)
    if (!force && cached && Date.now() < cached.expiresAt) return cached.result
    try {
      const res = await this.client.contact.v3.user.get({
        path: { user_id: openId },
        params: { user_id_type: 'open_id' },
      })
      const name = (res?.data?.user?.name || res?.data?.user?.en_name || '').trim()
      if (res?.code === 0 && name && name !== openId) {
        const result: UserNameLookupResult = { name, status: 'ok', retryable: false }
        this.userNameCache.set(openId, { result, expiresAt: Date.now() + 24 * 60 * 60_000 })
        return result
      }
      const failed = res?.code === 0
        ? { status: 'not_found' as const, code: 0, reason: '飞书接口未返回有效姓名字段，请直接手动备注姓名。', retryable: false }
        : this.classifyContactLookupFailure(res?.code, res?.msg)
      this.userNameCache.set(openId, { result: failed, expiresAt: Date.now() + (failed.retryable ? 30_000 : 5 * 60_000) })
      return failed
    } catch (err) {
      const data = (err as { response?: { data?: { code?: number, msg?: string } } })?.response?.data
      const code = data?.code
      const msg = data?.msg || (err instanceof Error ? err.message : '')
      const failed = this.classifyContactLookupFailure(code, msg)
      this.userNameCache.set(openId, { result: failed, expiresAt: Date.now() + (failed.retryable ? 30_000 : 5 * 60_000) })
      return failed
    }
  }

  // 自动查询飞书通讯录姓名（兼容旧调用方，内部复用结构化诊断）
  async getUserName(openId: string): Promise<string | undefined> {
    return (await this.lookupUserName(openId)).name
  }
}
