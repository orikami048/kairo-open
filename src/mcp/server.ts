import type { IncomingMessage, ServerResponse } from 'node:http'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import {
  CallToolRequestSchema, CallToolResultSchema, ListToolsRequestSchema, ListToolsResultSchema,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { ENGINES } from '../adapters/types.ts'
import { InvalidKnowledgePath, listBusinessDomains } from '../knowledge.ts'
import { privateTurn } from '../memory.ts'
import { SCHEDULE_MCP_TOOLS, scheduleRpc } from '../schedule-tools.ts'
import type { Schedules } from '../schedules.ts'
import { LOCAL_BOSS_ID, type Conversation, type PendingCard } from '../store/types.ts'
import type { Store } from '../store.ts'
import { WORKSPACE_MCP_TOOLS, workspaceMcpRpc } from '../workspace-mcp.ts'
import type { McpAuthManager, McpAuthResult, McpScope } from './auth.ts'

export interface KairoMcpToolMeta {
  name: string
  scope: McpScope
  readOnly: boolean
  destructive: boolean
  description: string
}

export interface KairoMcpDeps {
  auth: McpAuthManager
  store: Store
  schedules: Schedules
  getOwner: () => string
  getHealth: () => unknown
  listDispatches: (opts: { activeOnly?: boolean; limit?: number }) => unknown[]
  getDispatch: (id: string) => unknown | undefined
  // 宿主需隔离 MCP 聊天，禁止在此回调中自动派发、审批或执行特权操作。
  sendChat: (opts: { conversationId?: string; text: string; domain?: string; engine?: string }) => Promise<{
    ok: boolean; conversationId: string; engine: string; answer?: string; status: string
  }>
  onScheduleChange: () => void
  onWorkspaceChange: (reason: string) => void
  redact: (value: unknown) => unknown
}

type Identity = Extract<McpAuthResult, { ok: true }>
type Args = Record<string, unknown>
type Outcome = { value: unknown; errorCode?: string }
const failure = (errorCode: string, error: string): Outcome => ({ value: { error }, errorCode })
const missing = (what: string) => failure('NOT_FOUND', '未找到' + what + '。')

function tool<S extends z.ZodObject>(
  name: string, scope: McpScope, description: string, schema: S,
  execute: (args: z.output<S>, deps: KairoMcpDeps) => Outcome | Promise<Outcome>,
) {
  const readOnly = scope === 'read'
  const { $schema, ...inputSchema } = z.toJSONSchema(schema)
  return {
    spec: {
      name, description, inputSchema,
      annotations: { readOnlyHint: readOnly, destructiveHint: false, idempotentHint: readOnly, openWorldHint: !readOnly },
    },
    run(args: Args, deps: KairoMcpDeps) {
      const parsed = schema.safeParse(args)
      if (!parsed.success) return failure('INVALID_ARGUMENTS', '工具参数无效，请检查字段、类型和长度。')
      return execute(parsed.data, deps)
    },
  }
}

// 复用原始 JSON Schema（含 oneOf / minProperties）与业务层校验。
// 先解开旧 RPC 的 JSON 文本，再统一对字段脱敏，避免转义字符掩盖敏感值。
function legacyTool(spec: typeof WORKSPACE_MCP_TOOLS[number], workspace: boolean) {
  return {
    spec,
    run(args: Args, deps: KairoMcpDeps, auth: Identity): Outcome {
      const rpc = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: spec.name, arguments: args } }
      const reply = workspace
        ? workspaceMcpRpc(rpc, deps.store, deps.onWorkspaceChange, { readOnly: auth.scope === 'read' })
        : scheduleRpc(rpc, deps.schedules, deps.getOwner(), deps.onScheduleChange)
      const result = CallToolResultSchema.safeParse(reply?.result)
      const block = result.success && result.data.content[0]
      if (!block || block.type !== 'text') return failure('TOOL_ERROR', '工具调用失败。')
      return { value: JSON.parse(block.text), errorCode: result.data.isError ? 'TOOL_ERROR' : undefined }
    },
  }
}

function summary({ id, engine, title }: Conversation) {
  // 标题由首条消息截取。截满 64 个字符时，隐私标记可能在被截掉的后半段。
  return { id, engine, title: title.length >= 64 || privateTurn(title) ? '已隐藏标题' : title }
}

function conversation(deps: KairoMcpDeps, id: string, limit: number): Outcome {
  const owner = deps.getOwner()
  const current = deps.store.conversation(owner, id)
  if (!current || current.specialistId) return missing('会话')
  const rows = deps.store.listChatMessages(limit + 1, owner, id)
  // 多取一条以判断窗口首条回复的来源。若开头缺少上文，等下一条老板消息再显示回复。
  let hidden = rows.length > limit
  const messages = rows.filter((msg, i) => {
    if (msg.sender === 'boss') hidden = privateTurn(msg.text)
    return !hidden && i >= rows.length - limit
  })
  return { value: { ...summary(current), messages } }
}

function cardSummary(card: PendingCard) {
  const { cardId, kind, domain, issueType, title, state } = card
  return { cardId, kind, domain, issueType, title, state }
}

function cardDetail(deps: KairoMcpDeps, id: string): Outcome {
  const owner = deps.getOwner()
  const card = deps.store.getCard(id)
  if (!owner || !card || card.payload.financeApproval != null) return missing('卡片')
  // 与 Store.listCards 的本机未绑定卡片可见范围一致，且不返回内部 payload 和会话凭据。
  const local = card.targetOpenId === LOCAL_BOSS_ID && (card.messageId == null || card.messageId.startsWith('wx:'))
  if (card.targetOpenId !== owner && !local) return missing('卡片')
  const { body, options, recommendIndex, choiceIndex, freeText } = card
  return { value: { ...cardSummary(card), body, options, recommendIndex, choiceIndex, freeText } }
}

const id = z.string().trim().min(1).max(200)
const limit = z.int().min(1).max(200).optional()
const byId = z.strictObject({ id })

const tools = [
  ...SCHEDULE_MCP_TOOLS.map(spec => legacyTool(spec, false)),
  ...WORKSPACE_MCP_TOOLS.map(spec => legacyTool(spec, true)),
  tool('health_get', 'read', '查看 Kairo 服务、连接和运行健康状态。', z.strictObject({}),
    (_, deps) => ({ value: deps.getHealth() })),
  tool('conversation_list', 'read', '列出当前老板最近的普通会话。', z.strictObject({ limit }),
    (args, deps) => ({ value: deps.store.conversations(deps.getOwner()).slice(0, args.limit ?? 50).map(summary) })),
  tool('conversation_get', 'read', '按 ID 查看会话最近消息，过滤私密回合。', z.strictObject({ id, limit }),
    (args, deps) => conversation(deps, args.id, args.limit ?? 80)),
  tool('conversation_chat', 'control', '新建或继续普通会话，仅支持文本，不支持命令、审批或对外派发。', z.strictObject({
    conversationId: id.optional(), text: z.string().max(8000).trim().min(1),
    domain: z.string().trim().min(1).max(32).optional(), engine: z.enum(ENGINES).optional(),
  }), async (args, deps) => {
    if (/^(?:\/|[改删]标签)/.test(args.text) || /```boss-dispatch/i.test(args.text)) {
      return failure('COMMAND_FORBIDDEN', 'MCP 聊天不支持命令或派发指令。')
    }
    if (args.domain && args.domain !== 'auto' && !listBusinessDomains(deps.store.baseDir).includes(args.domain)) {
      return failure('INVALID_ARGUMENTS', '业务线不存在。')
    }
    if (args.conversationId) {
      const current = deps.store.conversation(deps.getOwner(), args.conversationId)
      if (!current || current.specialistId) return missing('会话')
      if (args.engine && args.engine !== current.engine) return failure('INVALID_ARGUMENTS', '已有会话不能更换助手。')
    }
    const reply = await deps.sendChat(args)
    const { ok, conversationId, engine, answer, status } = reply
    return { value: { ok, conversationId, engine, answer, status }, errorCode: ok ? undefined : 'CHAT_FAILED' }
  }),
  tool('schedule_get', 'read', '按 ID 查看定时任务及最近一次结果。', byId, ({ id }, deps) => {
    const job = deps.schedules.list(deps.getOwner()).find(item => item.id === id)
    return job ? { value: job } : missing('定时任务')
  }),
  tool('schedule_runs', 'read', '查看定时任务运行记录，可按任务 ID 过滤。', z.strictObject({ scheduleId: id.optional(), limit }),
    (args, deps) => ({ value: deps.schedules.listRuns(deps.getOwner(), args.scheduleId, args.limit)
      .map(({ owner, ...run }) => run) })),
  tool('card_list', 'read', '列出当前老板的非财务卡片，可仅列出待处理项。', z.strictObject({ openOnly: z.boolean().optional(), limit }),
    (args, deps) => {
      const owner = deps.getOwner()
      if (!owner) return missing('老板')
      const cards = args.openOnly ? deps.store.listOpenCards(owner, args.limit) : deps.store.listCards(args.limit, owner)
      return { value: cards.map(cardSummary) }
    }),
  tool('card_get', 'read', '按 ID 查看非财务卡片的内容和选项。', byId, (args, deps) => cardDetail(deps, args.id)),
  tool('dispatch_list', 'read', '列出协同派发记录，可仅列出进行中的事项。', z.strictObject({ activeOnly: z.boolean().optional(), limit }),
    (args, deps) => ({ value: deps.listDispatches(args) })),
  tool('dispatch_get', 'read', '按 ID 查看协同派发和跟进状态。', byId, (args, deps) => {
    const value = deps.getDispatch(args.id)
    return value == null ? missing('派发记录') : { value }
  }),
]

export const KAIRO_MCP_TOOL_META: readonly KairoMcpToolMeta[] = tools.map(({ spec }) => ({
  name: spec.name, description: spec.description,
  scope: spec.annotations.readOnlyHint ? 'read' : 'control',
  readOnly: spec.annotations.readOnlyHint, destructive: spec.annotations.destructiveHint,
}))

function render(outcome: Outcome, deps: KairoMcpDeps): CallToolResult {
  const text = JSON.stringify(deps.redact(outcome.value), (key, value) => {
    // MCP 令牌仅存摘要，宿主的已知明文密钥列表无法覆盖它们。
    if (/^(?:license|\.?env|authorization|password|(?:.*_)?(?:secret|token)|appSecret|api_?key|mcpSecret|accessToken|refreshToken)$/i.test(key)) {
      return undefined
    }
    return typeof value === 'string' ? value.replace(/kmcp_[\w-]{43}/g, '***') : value
  })
  return { content: [{ type: 'text', text: text ?? 'null' }], isError: !!outcome.errorCode }
}

function object(value: unknown): value is Args {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export async function handleKairoMcpHttp(
  req: IncomingMessage, res: ServerResponse, message: unknown, auth: Identity, deps: KairoMcpDeps,
): Promise<void> {
  // 与 bodyOf 一致，每次 POST 只处理一个信封，防止批量请求共用权限检查和并发槽。
  if (!object(message)) {
    res.writeHead(400, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: deps.redact('无效的 JSON-RPC 请求') } }))
    return
  }
  const start = performance.now()
  const isCall = message.method === 'tools/call'
  const name = isCall && object(message.params) ? message.params.name : undefined
  const selected = tools.find(t => t.spec.name === name)
  const visible = (t: typeof tools[number]) => auth.scope === 'control' || t.spec.annotations.readOnlyHint
  const slot = deps.auth.acquireRateSlot(auth.tokenId ?? auth.via, name === 'conversation_chat' && auth.scope === 'control')
  // SDK 可在进入回调前拒绝格式不合法的请求，仍需记一次失败审计。
  let errorCode: string | undefined = 'INVALID_REQUEST'
  const accept = req.headers.accept
  const rawHeaders = req.rawHeaders
  let server: McpServer | undefined
  try {
    if (!slot.ok) {
      errorCode = 'RATE_LIMITED'
      res.writeHead(429, { 'Content-Type': 'application/json' })
      const id = typeof message.id === 'string' || Number.isSafeInteger(message.id) ? message.id : null
      res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: deps.redact(slot.error) } }))
      return
    }

    // 无状态 transport 不能跨请求复用。通过官方底层处理器直接提供旧工具的 JSON Schema。
    server = new McpServer({ name: 'kairo', version: '1.1.0' })
    server.server.registerCapabilities({ tools: { listChanged: false } })
    server.server.setRequestHandler(ListToolsRequestSchema, () =>
      ListToolsResultSchema.parse(deps.redact({ tools: tools.filter(visible).map(t => t.spec) })))
    server.server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      try {
        let result: Outcome
        if (!selected || selected.spec.name !== params.name) result = failure('UNKNOWN_TOOL', '不支持的工具。')
        else if (!visible(selected)) result = failure('FORBIDDEN', '当前凭证为只读权限，禁止调用此工具。')
        else result = await selected.run(params.arguments ?? {}, deps, auth)
        errorCode = result.errorCode
        return render(result, deps)
      } catch (error) {
        errorCode = error instanceof InvalidKnowledgePath ? 'INVALID_PATH' : 'INTERNAL_ERROR'
        return render(failure(errorCode, error instanceof InvalidKnowledgePath ? '非法知识库路径。' : '工具调用失败。'), deps)
      }
    })
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    await server.connect(transport)

    // Hono 在惰性读取与展开请求头时可能分别读取 headers 和 rawHeaders。
    if (!accept?.includes('application/json') || !accept.includes('text/event-stream')) {
      const supported = 'application/json, text/event-stream'
      req.headers.accept = supported
      req.rawHeaders = [...rawHeaders, 'Accept', supported]
    }
    await transport.handleRequest(req, res, message)
  } finally {
    if (accept === undefined) delete req.headers.accept
    else req.headers.accept = accept
    req.rawHeaders = rawHeaders
    if (slot.ok) slot.release()
    await server?.close()
    if (isCall) {
      deps.auth.recordAudit({
        clientLabel: auth.clientLabel, tokenId: auth.tokenId, scope: auth.scope,
        tool: selected?.spec.name ?? 'unknown', ok: !errorCode,
        durationMs: Math.round(performance.now() - start), errorCode,
      })
    }
  }
}
