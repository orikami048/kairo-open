import {
  InvalidKnowledgePath,
  PROTECTED_KNOWLEDGE_SCOPES,
  createBusinessDomain,
  createKnowledgeFile,
  deleteBusinessDomain,
  deleteKnowledgeFile,
  knowledgeIndex,
  listBusinessDomains,
  readKnowledgeFile,
  renameBusinessDomain,
  renameKnowledgeFile,
  writeKnowledgeFile,
} from './knowledge.ts'
import { SCHEDULE_MCP_TOOLS, scheduleRpc } from './schedule-tools.ts'
import type { Schedules } from './schedules.ts'
import type { Store } from './store.ts'

type Fields = Record<string, unknown>

const PROTOCOL_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']
const MEMORY_FILES = ['decisions.md', 'declined.md'] as const

function tool(
  name: string,
  description: string,
  properties: Fields,
  required: string[],
  hints: { readOnly?: boolean, destructive?: boolean, idempotent?: boolean } = {},
) {
  return {
    name,
    description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
    annotations: {
      readOnlyHint: !!hints.readOnly,
      destructiveHint: !!hints.destructive,
      idempotentHint: !!hints.idempotent,
      openWorldHint: false,
    },
  }
}

const nameField = { type: 'string', pattern: '\\S', maxLength: 32, description: '业务线名称（1-32 字符，避开路径符号与保留名）' }
const scopeField = { type: 'string', pattern: '\\S', maxLength: 32, description: '知识库目录或业务线名称（读取/写入记忆文件时传 memory）' }
const fileField = { type: 'string', pattern: '\\.md$', maxLength: 120, description: 'Markdown 文件名（含 .md 后缀）' }

export const WORKSPACE_MCP_TOOLS = [
  tool(
    'domain_list',
    '列出当前所有业务线、知识库目录及受保护系统目录（私人、综合、记忆文件不可重命名或删除）。',
    {},
    [],
    { readOnly: true, idempotent: true },
  ),
  tool(
    'domain_create',
    '创建新业务线，同步显示在知识库目录与参谋台业务线选择器中。',
    { name: nameField },
    ['name'],
    { readOnly: false, destructive: false, idempotent: false },
  ),
  tool(
    'domain_rename',
    '重命名已有非受保护业务线，同步更新知识库目录、业务线选择器与相关标签。私人、综合、记忆文件不可重命名。',
    {
      from: { ...nameField, description: '原业务线名称' },
      to: { ...nameField, description: '新业务线名称' },
    },
    ['from', 'to'],
    { readOnly: false, destructive: true, idempotent: false },
  ),
  tool(
    'domain_delete',
    '删除指定非受保护业务线及其知识库目录。私人、综合、记忆文件受保护不可删除。',
    { name: nameField },
    ['name'],
    { readOnly: false, destructive: true, idempotent: false },
  ),
  tool(
    'knowledge_list',
    '列出知识库目录及 .md 文档清单，可按 scope 过滤。',
    { scope: { ...scopeField, description: '可选：仅查看指定目录或 memory 的文档列表' } },
    [],
    { readOnly: true, idempotent: true },
  ),
  tool(
    'knowledge_read',
    '读取指定知识库目录或记忆文件中的 .md 文档正文。',
    { scope: scopeField, file: fileField },
    ['scope', 'file'],
    { readOnly: true, idempotent: true },
  ),
  tool(
    'knowledge_create',
    '在指定业务线或目录新建一篇 .md 文档，可选写入初始 Markdown 正文。',
    {
      scope: { ...scopeField, description: '目标业务线或目录名称（如 销售、私人 或新业务线名）' },
      title: { type: 'string', pattern: '\\S', maxLength: 60, description: '文档标题（1-60 字符）' },
      content: { type: 'string', maxLength: 200000, description: '可选：初始 Markdown 正文' },
    },
    ['scope', 'title'],
    { readOnly: false, destructive: false, idempotent: false },
  ),
  tool(
    'knowledge_write',
    '更新指定知识库文档或记忆文件的完整 Markdown 正文。',
    {
      scope: scopeField,
      file: fileField,
      content: { type: 'string', maxLength: 200000, description: '完整 Markdown 正文' },
    },
    ['scope', 'file', 'content'],
    { readOnly: false, destructive: true, idempotent: true },
  ),
  tool(
    'knowledge_rename',
    '重命名指定非记忆 .md 文档。记忆文件不可重命名。',
    {
      scope: scopeField,
      file: fileField,
      title: { type: 'string', pattern: '\\S', maxLength: 80, description: '新文档名称（不需要带 .md 后缀）' },
    },
    ['scope', 'file', 'title'],
    { readOnly: false, destructive: true, idempotent: false },
  ),
  tool(
    'knowledge_delete',
    '删除指定非记忆 .md 文档。记忆文件（decisions.md / declined.md）不可删除。',
    { scope: scopeField, file: fileField },
    ['scope', 'file'],
    { readOnly: false, destructive: true, idempotent: false },
  ),
]

export const WORKSPACE_MCP_TOOL_NAMES = WORKSPACE_MCP_TOOLS.map(item => item.name)
export const WORKSPACE_MCP_READONLY_TOOLS = WORKSPACE_MCP_TOOLS.filter(item => item.annotations.readOnlyHint)
export const WORKSPACE_MCP_READONLY_TOOL_NAMES = new Set(WORKSPACE_MCP_READONLY_TOOLS.map(item => item.name))

function isPlainObject(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
}

function nonemptyString(value: unknown, limit = Infinity): value is string {
  return typeof value === 'string' && !!value.trim() && [...value.trim()].length <= limit
}

function toolContent(value: unknown, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], isError }
}

function callWorkspaceTool(
  spec: typeof WORKSPACE_MCP_TOOLS[number],
  args: Fields,
  store: Store,
  onChange: (reason: string) => void,
) {
  const { name } = spec
  const { properties, required } = spec.inputSchema
  if (Object.keys(args).some(key => !Object.hasOwn(properties, key))
    || required.some(key => !Object.hasOwn(args, key))) {
    return toolContent({ error: '工具参数无效，请检查必填字段和参数名。' }, true)
  }

  const baseDir = store.baseDir
  switch (name) {
    case 'domain_list': {
      const knowledge = knowledgeIndex(baseDir)
      return toolContent({
        domains: listBusinessDomains(baseDir),
        knowledgeFolders: Object.keys(knowledge),
        protected: [...PROTECTED_KNOWLEDGE_SCOPES],
        knowledge,
      })
    }
    case 'domain_create': {
      if (!nonemptyString(args.name, 32)) return toolContent({ error: '业务线名称需为 1–32 个字符。' }, true)
      const res = createBusinessDomain(baseDir, args.name)
      onChange('knowledge')
      return toolContent({ ok: true, ...res })
    }
    case 'domain_rename': {
      if (!nonemptyString(args.from, 32) || !nonemptyString(args.to, 32)) {
        return toolContent({ error: '原名称与新名称均需为 1–32 个字符。' }, true)
      }
      const res = renameBusinessDomain(baseDir, args.from, args.to)
      const tagsMigrated = res.from !== res.to ? store.renameTagDomain(res.from, res.to) : 0
      onChange('knowledge')
      if (tagsMigrated > 0) onChange('tags')
      return toolContent({ ok: true, ...res, tagsMigrated })
    }
    case 'domain_delete': {
      if (!nonemptyString(args.name, 32)) return toolContent({ error: '请提供要删除的业务线名称。' }, true)
      const res = deleteBusinessDomain(baseDir, args.name)
      onChange('knowledge')
      return toolContent({ ok: true, ...res })
    }
    case 'knowledge_list': {
      const index = knowledgeIndex(baseDir)
      if (args.scope === undefined) {
        return toolContent({
          knowledge: index,
          memory: [...MEMORY_FILES],
          protected: [...PROTECTED_KNOWLEDGE_SCOPES],
        })
      }
      if (!nonemptyString(args.scope, 32)) return toolContent({ error: '目录名称无效。' }, true)
      const target = args.scope.trim()
      if (target === 'memory' || target === '记忆文件') {
        return toolContent({ scope: 'memory', files: [...MEMORY_FILES] })
      }
      const match = Object.keys(index).find(k => k.toLowerCase() === target.toLowerCase())
      if (!match) return toolContent({ error: `目录「${target}」不存在。` }, true)
      return toolContent({ scope: match, files: index[match] })
    }
    case 'knowledge_read': {
      if (!nonemptyString(args.scope, 32) || !nonemptyString(args.file, 120)) {
        return toolContent({ error: '请提供有效的目录和 .md 文件名。' }, true)
      }
      const scope = args.scope.trim() === '记忆文件' ? 'memory' : args.scope.trim()
      const file = args.file.trim()
      return toolContent({ scope, file, content: readKnowledgeFile(baseDir, scope, file) })
    }
    case 'knowledge_create': {
      if (!nonemptyString(args.scope, 32) || !nonemptyString(args.title, 60)) {
        return toolContent({ error: '目录名称与文档标题不能为空，标题最多 60 个字符。' }, true)
      }
      if (args.content !== undefined && (typeof args.content !== 'string' || args.content.length > 200000)) {
        return toolContent({ error: '文档正文必须为字符串且不超过 200000 字符。' }, true)
      }
      const rawScope = args.scope.trim()
      const scope = Object.keys(knowledgeIndex(baseDir)).find(d => d.toLowerCase() === rawScope.toLowerCase()) ?? rawScope
      const doc = createKnowledgeFile(baseDir, scope, args.title.trim(), args.content as string | undefined)
      onChange('knowledge')
      return toolContent({ ok: true, ...doc })
    }
    case 'knowledge_write': {
      if (!nonemptyString(args.scope, 32) || !nonemptyString(args.file, 120)
        || typeof args.content !== 'string' || args.content.length > 200000) {
        return toolContent({ error: '请提供有效的目录、文件名和 Markdown 正文。' }, true)
      }
      const scope = args.scope.trim() === '记忆文件' ? 'memory' : args.scope.trim()
      const file = args.file.trim()
      writeKnowledgeFile(baseDir, scope, file, args.content)
      onChange('knowledge')
      return toolContent({ ok: true, scope, file })
    }
    case 'knowledge_rename': {
      if (!nonemptyString(args.scope, 32) || !nonemptyString(args.file, 120) || !nonemptyString(args.title, 80)) {
        return toolContent({ error: '请提供有效的目录、原文件名和新文档名称。' }, true)
      }
      const scope = args.scope.trim()
      const file = args.file.trim()
      const renamed = renameKnowledgeFile(baseDir, scope, file, args.title.trim())
      onChange('knowledge')
      return toolContent({ ok: true, scope: renamed.scope, from: file, file: renamed.file })
    }
    case 'knowledge_delete': {
      if (!nonemptyString(args.scope, 32) || !nonemptyString(args.file, 120)) {
        return toolContent({ error: '请提供有效的目录和文件名。' }, true)
      }
      const scope = args.scope.trim()
      const file = args.file.trim()
      deleteKnowledgeFile(baseDir, scope, file)
      onChange('knowledge')
      return toolContent({ ok: true, scope, file })
    }
    default:
      return toolContent({ error: '不支持的工具。' }, true)
  }
}

export function workspaceMcpRpc(
  message: unknown,
  store: Store,
  onChange: (reason: string) => void,
  options?: { readOnly?: boolean },
): Fields | undefined {
  const invalid = { jsonrpc: '2.0', id: null, error: { code: -32600, message: '无效的 JSON-RPC 请求' } }
  if (!isPlainObject(message) || message.jsonrpc !== '2.0') return invalid
  const { id, method } = message
  if (typeof method !== 'string') {
    if (!('method' in message) && ('result' in message || 'error' in message)) return undefined
    return invalid
  }
  if (!Object.hasOwn(message, 'id')) return undefined
  if (typeof id !== 'string' && !Number.isSafeInteger(id)) return invalid
  const result = (value: unknown) => ({ jsonrpc: '2.0', id, result: value })
  const error = (code: number, msg: string) => ({ jsonrpc: '2.0', id, error: { code, message: msg } })
  const badParams = () => error(-32602, '无效的方法参数')
  const params = message.params === undefined ? {} : message.params
  if (!isPlainObject(params) || ('_meta' in params && !isPlainObject(params._meta))) return badParams()
  const only = (...keys: string[]) => Object.keys(params).every(key => key === '_meta' || keys.includes(key))

  switch (method) {
    case 'initialize': {
      const { protocolVersion, capabilities, clientInfo } = params
      if (!only('protocolVersion', 'capabilities', 'clientInfo') || !nonemptyString(protocolVersion)
        || !isPlainObject(capabilities) || !isPlainObject(clientInfo)
        || !nonemptyString(clientInfo.name) || typeof clientInfo.version !== 'string') return badParams()
      return result({
        protocolVersion: PROTOCOL_VERSIONS.includes(protocolVersion) ? protocolVersion : PROTOCOL_VERSIONS.at(-1),
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'kairo-workspace', version: '1.0.0' },
      })
    }
    case 'ping':
      return only() ? result({}) : badParams()
    case 'tools/list':
      return only('cursor') && (!('cursor' in params) || typeof params.cursor === 'string')
        ? result({ tools: structuredClone(options?.readOnly ? WORKSPACE_MCP_READONLY_TOOLS : WORKSPACE_MCP_TOOLS) })
        : badParams()
    case 'tools/call': {
      const args = params.arguments === undefined ? {} : params.arguments
      const spec = WORKSPACE_MCP_TOOLS.find(item => item.name === params.name)
      if (!spec || !only('name', 'arguments') || !isPlainObject(args)) return badParams()
      if (options?.readOnly && !WORKSPACE_MCP_READONLY_TOOL_NAMES.has(spec.name)) {
        return result(toolContent({ error: '当前助手为只读模式，禁止修改或删除业务线与知识库。' }, true))
      }
      try {
        return result(callWorkspaceTool(spec, args, store, onChange))
      } catch (err) {
        if (err instanceof InvalidKnowledgePath) return result(toolContent({ error: err.message }, true))
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return result(toolContent({ error: '文档或目录不存在。' }, true))
        return error(-32603, '知识库工作区服务内部错误')
      }
    }
    default:
      return error(-32601, '不支持的方法')
  }
}

export function kairoMcpRpc(
  message: unknown,
  deps: {
    schedules: Schedules
    store: Store
    owner: string
    onScheduleChange: () => void
    onWorkspaceChange: (reason: string) => void
  },
): Fields | undefined {
  const invalid = { jsonrpc: '2.0', id: null, error: { code: -32600, message: '无效的 JSON-RPC 请求' } }
  if (!isPlainObject(message) || message.jsonrpc !== '2.0') return invalid
  const { id, method } = message
  if (typeof method !== 'string') {
    if (!('method' in message) && ('result' in message || 'error' in message)) return undefined
    return invalid
  }
  if (!Object.hasOwn(message, 'id')) return undefined
  if (typeof id !== 'string' && !Number.isSafeInteger(id)) return invalid
  const params = message.params === undefined ? {} : message.params
  if (!isPlainObject(params) || ('_meta' in params && !isPlainObject(params._meta))) {
    return { jsonrpc: '2.0', id, error: { code: -32602, message: '无效的方法参数' } }
  }
  const only = (...keys: string[]) => Object.keys(params).every(key => key === '_meta' || keys.includes(key))

  if (method === 'initialize') {
    const res = scheduleRpc(message, deps.schedules, deps.owner, deps.onScheduleChange)
    if (res && isPlainObject(res.result)) {
      return {
        ...res,
        result: {
          ...res.result,
          serverInfo: { name: 'kairo', version: '1.1.0' },
        },
      }
    }
    return res
  }
  if (method === 'tools/list') {
    if (!only('cursor') || ('cursor' in params && typeof params.cursor !== 'string')) {
      return { jsonrpc: '2.0', id, error: { code: -32602, message: '无效的方法参数' } }
    }
    return {
      jsonrpc: '2.0',
      id,
      result: { tools: structuredClone([...SCHEDULE_MCP_TOOLS, ...WORKSPACE_MCP_TOOLS]) },
    }
  }
  if (method === 'tools/call') {
    const toolName = typeof params.name === 'string' ? params.name : ''
    if (WORKSPACE_MCP_TOOL_NAMES.includes(toolName)) {
      return workspaceMcpRpc(message, deps.store, deps.onWorkspaceChange)
    }
  }
  return scheduleRpc(message, deps.schedules, deps.owner, deps.onScheduleChange)
}

export function parseWorkspaceMcpCall(text: string): { name: string, arguments: Fields } | undefined {
  const raw = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
  if (!/^\{\s*"kairoWorkspaceMcp"\s*:/.test(raw)) return undefined
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!isPlainObject(parsed) || Object.keys(parsed).length !== 1 || !isPlainObject(parsed.kairoWorkspaceMcp)) {
      return undefined
    }
    const call = parsed.kairoWorkspaceMcp
    const keys = Object.keys(call)
    if (!keys.every(k => k === 'name' || k === 'arguments')) return undefined
    if (typeof call.name !== 'string' || !WORKSPACE_MCP_TOOL_NAMES.includes(call.name)) return undefined
    const args = call.arguments === undefined ? {} : call.arguments
    if (!isPlainObject(args)) return undefined
    return { name: call.name, arguments: args }
  } catch {
    return undefined
  }
}
