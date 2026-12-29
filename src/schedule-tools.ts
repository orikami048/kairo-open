import { Schedules, ScheduleError } from './schedules.ts'
import type { Schedule } from './schedules.ts'

type Fields = Record<string, unknown>
type Change = (action: 'create' | 'update' | 'remove', job: Schedule) => void

const versions = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']
const idField = { type: 'string', pattern: '\\S', description: '任务 ID' }
const fields = {
  title: { type: 'string', pattern: '\\S', maxLength: 80, description: '任务标题' },
  prompt: { type: 'string', pattern: '\\S', maxLength: 4000, description: '交给本机只读 Codex 的任务说明' },
  kind: { type: 'string', enum: ['once', 'daily', 'weekdays', 'weekly'], description: '单次、每天、周一至周五或每周' },
  time: { type: 'string', pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$', description: '新加坡时间 HH:mm（UTC+8）' },
  date: { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$', description: '仅单次任务需要，YYYY-MM-DD' },
  weekday: { type: 'integer', minimum: 1, maximum: 7, description: '仅每周任务需要，周一为 1，周日为 7' },
  enabled: { type: 'boolean', description: '是否启用，创建时默认启用' },
}

function tool(name: string, description: string, properties: Fields, required: string[], constraints: Fields = {}) {
  return {
    name, description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false, ...constraints },
    annotations: {
      readOnlyHint: name === 'schedule_list',
      destructiveHint: name === 'schedule_update' || name === 'schedule_remove',
      idempotentHint: name !== 'schedule_create',
      openWorldHint: false,
    },
  }
}

export const SCHEDULE_MCP_TOOLS = [
  tool('schedule_list', '列出当前老板的定时任务和提示词，不包含历史输出。', {}, []),
  tool('schedule_create', '按新加坡时间创建本机只读 Codex 任务。结果仅在定时任务页展示，不自动发送飞书。',
    fields, ['title', 'prompt', 'kind', 'time'], {
      oneOf: [
        { properties: { kind: { const: 'once' } }, required: ['date'], not: { required: ['weekday'] } },
        { properties: { kind: { const: 'weekly' } }, required: ['weekday'], not: { required: ['date'] } },
        { properties: { kind: { enum: ['daily', 'weekdays'] } }, not: { anyOf: [{ required: ['date'] }, { required: ['weekday'] }] } },
      ],
    }),
  tool('schedule_update', '按 ID 局部修改定时任务，只传要改的字段。enabled 为 false 暂停，为 true 恢复。',
    { id: idField, ...fields }, ['id'], { minProperties: 2 }),
  tool('schedule_remove', '按 ID 删除当前老板的定时任务。', { id: idField }, ['id']),
]
const tools = SCHEDULE_MCP_TOOLS

function object(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
}

function nonempty(value: unknown, limit = Infinity): value is string {
  return typeof value === 'string' && !!value.trim() && [...value].length <= limit
}

function validFields(input: Fields) {
  for (const [key, value] of Object.entries(input)) {
    switch (key) {
      case 'title':
        if (!nonempty(value, fields.title.maxLength)) return false
        break
      case 'prompt':
        if (!nonempty(value, fields.prompt.maxLength)) return false
        break
      case 'kind':
        if (typeof value !== 'string' || !fields.kind.enum.includes(value)) return false
        break
      case 'time':
        if (typeof value !== 'string' || !new RegExp(fields.time.pattern).test(value)) return false
        break
      case 'date': {
        if (typeof value !== 'string' || !new RegExp(fields.date.pattern).test(value)) return false
        const date = new Date(value)
        if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) return false
        break
      }
      case 'weekday':
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 7) return false
        break
      case 'enabled':
        if (typeof value !== 'boolean') return false
        break
      default: return false
    }
  }
  return true
}

function metadata(job: Schedule) {
  const { id, title, prompt, kind, time, date, weekday, enabled, nextRunAt, running, lastRunAt, lastStatus } = job
  return { id, title, prompt, kind, time, date, weekday, enabled, nextRunAt, running, lastRunAt, lastStatus }
}

function content(value: unknown, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], isError }
}

function callTool(spec: typeof tools[number], args: Fields, schedules: Schedules, owner: string, onChange: Change) {
  const invalid = () => content({ error: '定时任务参数无效，请检查必填项、字段和时间格式。' }, true)
  const { name } = spec
  const { properties, required } = spec.inputSchema
  if (!nonempty(owner) || Object.keys(args).some(key => !Object.hasOwn(properties, key))
    || required.some(key => !Object.hasOwn(args, key))) return invalid()

  if (name === 'schedule_list') return content(schedules.list(owner).map(metadata))
  const { id, ...input } = args
  if (!validFields(input)) return invalid()
  if (name === 'schedule_create') {
    if ((input.kind === 'once') !== ('date' in input) || (input.kind === 'weekly') !== ('weekday' in input)) return invalid()
    const job = schedules.create(owner, input)
    onChange('create', job)
    return content(metadata(job))
  }

  if (!nonempty(id)) return invalid()
  if (name === 'schedule_update' && !Object.keys(input).length) return invalid()
  const previous = schedules.list(owner).find(job => job.id === id)
  if (!previous) return content({ error: '未找到定时任务。' }, true)
  if (name === 'schedule_remove') {
    schedules.remove(owner, id)
    onChange('remove', previous)
    return content({ id })
  }

  const kind = input.kind ?? previous.kind
  if (kind === 'once' ? !(input.date ?? previous.date) : 'date' in input) return invalid()
  if (kind === 'weekly' ? !(input.weekday ?? previous.weekday) : 'weekday' in input) return invalid()
  const job = schedules.update(owner, id, input)
  onChange('update', job)
  return content(metadata(job))
}

export function scheduleRpc(message: unknown, schedules: Schedules, owner: string, onChange: Change): Fields | undefined {
  const invalid = { jsonrpc: '2.0', id: null, error: { code: -32600, message: '无效的 JSON-RPC 请求' } }
  if (!object(message) || message.jsonrpc !== '2.0') return invalid
  const { id, method } = message
  if (typeof method !== 'string') {
    if (!('method' in message) && ('result' in message || 'error' in message)) return undefined
    return invalid
  }
  if (!Object.hasOwn(message, 'id')) return undefined
  if (typeof id !== 'string' && !Number.isSafeInteger(id)) return invalid
  const result = (value: unknown) => ({ jsonrpc: '2.0', id, result: value })
  const error = (code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } })
  const badParams = () => error(-32602, '无效的方法参数')
  const params = message.params === undefined ? {} : message.params
  if (!object(params) || ('_meta' in params && !object(params._meta))) return badParams()
  const only = (...keys: string[]) => Object.keys(params).every(key => key === '_meta' || keys.includes(key))

  switch (method) {
    case 'initialize': {
      const { protocolVersion, capabilities, clientInfo } = params
      if (!only('protocolVersion', 'capabilities', 'clientInfo') || !nonempty(protocolVersion) || !object(capabilities) || !object(clientInfo)
        || !nonempty(clientInfo.name) || typeof clientInfo.version !== 'string') return badParams()
      return result({
        protocolVersion: versions.includes(protocolVersion) ? protocolVersion : versions.at(-1),
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'kairo-schedules', version: '1.0.0' },
      })
    }
    case 'ping': return only() ? result({}) : badParams()
    case 'tools/list':
      return only('cursor') && (!('cursor' in params) || typeof params.cursor === 'string')
        ? result({ tools: structuredClone(tools) })
        : badParams()
    case 'tools/call': {
      const args = params.arguments === undefined ? {} : params.arguments
      const spec = tools.find(item => item.name === params.name)
      if (!spec || !only('name', 'arguments') || !object(args)) return badParams()
      try {
        return result(callTool(spec, args, schedules, owner, onChange))
      } catch (err) {
        if (err instanceof ScheduleError) return result(content({ error: '任务操作失败，请检查任务 ID 和调度设置。' }, true))
        return error(-32603, '定时任务服务内部错误')
      }
    }
    default: return error(-32601, '不支持的方法')
  }
}
