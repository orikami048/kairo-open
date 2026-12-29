import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { scheduleRpc } from '../src/schedule-tools.ts'
import { Schedules, ScheduleError } from '../src/schedules.ts'
import type { Schedule } from '../src/schedules.ts'

const daily = { title: '日报', prompt: '汇总昨天的工作', kind: 'daily', time: '09:00' }

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const schedules = new Schedules(db)
  const changes: [string, Schedule][] = []
  const send = (message: unknown, owner = 'a') =>
    scheduleRpc(message, schedules, owner, (action, job) => changes.push([action, job]))
  const rpc = (method: string, params?: unknown, owner?: string) =>
    send({ jsonrpc: '2.0', id: 0, method, params }, owner)!
  function call(name: string, args: unknown = {}, owner = 'a', failure = false) {
    const response = rpc('tools/call', { name, arguments: args }, owner)
    assert.equal(response.id, 0)
    assert.equal(response.error, undefined)
    const result = response.result as { isError: boolean, content: { type: string, text: string }[] }
    assert.equal(result.isError, failure)
    assert.equal(result.content[0].type, 'text')
    assert.doesNotMatch(JSON.stringify(response), /lastResult|历史秘密|内部路径/)
    return JSON.parse(result.content[0].text)
  }
  return { schedules, changes, send, rpc, call }
}

test('握手协商版本，发现工具，忽略通知并区分协议错误', t => {
  const { rpc, send, changes } = fixture(t)
  for (const protocolVersion of ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25', 'unknown']) {
    const result = rpc('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'test', version: '1' } }).result
    assert.equal((result as { protocolVersion: string }).protocolVersion, protocolVersion === 'unknown' ? '2025-11-25' : protocolVersion)
  }
  assert.equal(send({ jsonrpc: '2.0', method: 'notifications/initialized' }), undefined)
  assert.equal(send({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'schedule_create', arguments: daily } }), undefined)
  assert.deepEqual(changes, [])
  assert.deepEqual(rpc('ping'), { jsonrpc: '2.0', id: 0, result: {} })
  const { tools } = rpc('tools/list').result as { tools: { name: string, description: string,
    inputSchema: { additionalProperties: boolean }, annotations: { readOnlyHint: boolean } }[] }
  assert.deepEqual(tools.map(tool => tool.name), ['schedule_list', 'schedule_create', 'schedule_update', 'schedule_remove'])
  for (const tool of tools) {
    assert.match(tool.description, /\p{Script=Han}/u)
    assert.equal(tool.inputSchema.additionalProperties, false)
    assert.equal(tool.annotations.readOnlyHint, tool.name === 'schedule_list')
  }
  const code = (response: Record<string, unknown>) => (response.error as { code: number }).code
  assert.equal(code(send(null)!), -32600)
  assert.equal(code(rpc('shutdown')), -32601)
  assert.equal(code(rpc('initialize', [])), -32602)
  assert.equal(code(rpc('tools/call', { name: 'exec' })), -32602)
  assert.equal(code(rpc('tools/call', { name: 'schedule_list', arguments: null })), -32602)
})

test('隔离老板，支持暂停恢复，每次写入只通知一次且删除传原任务', t => {
  const { call, changes, schedules } = fixture(t)
  const created = call('schedule_create', daily)
  const { id } = created
  assert.equal(created.enabled, true)
  assert.equal(created.prompt, daily.prompt)
  assert.deepEqual(call('schedule_list'), [created])
  assert.deepEqual(call('schedule_list', {}, 'b'), [])
  call('schedule_update', { id, enabled: false }, 'b', true)
  call('schedule_remove', { id }, 'b', true)
  const paused = call('schedule_update', { id, enabled: false })
  assert.equal(paused.enabled, false)
  assert.equal(paused.prompt, daily.prompt)
  assert.equal(call('schedule_update', { id, enabled: true }).enabled, true)
  const before = schedules.list('a')[0]
  call('schedule_remove', { id })
  assert.deepEqual(changes.map(([action, job]) => [action, job.id]), [
    ['create', id], ['update', id], ['update', id], ['remove', id],
  ])
  assert.deepEqual(changes[3][1], before)
  assert.deepEqual(call('schedule_list'), [])
})

test('拒绝未知字段、错误类型、无效日期及不匹配的调度参数', t => {
  const { call, changes } = fixture(t)
  for (const patch of [
    { title: ' ' }, { title: '中'.repeat(81) }, { prompt: 'a'.repeat(4001) }, { prompt: null },
    { kind: 'hourly' }, { enabled: 1 }, { time: '9:00' }, { time: '24:00' }, { time: '10:60' },
    { kind: 'once' }, { kind: 'once', date: '2099-02-29' }, { date: '2099-01-01' },
    { kind: 'weekly' }, { kind: 'weekly', weekday: 8 }, { weekday: 2 }, { owner: 'b' }, { command: 'echo' },
  ]) call('schedule_create', { ...daily, ...patch }, 'a', true)
  call('schedule_list', { owner: 'b' }, 'a', true)
  assert.deepEqual(changes, [])
  const { id } = call('schedule_create', { ...daily, kind: 'weekly', weekday: 7 })
  for (const patch of [{}, { owner: 'b' }, { weekday: 1.5 }, { running: true }, { lastResult: 'x' }, { kind: 'once' }]) {
    call('schedule_update', { id, ...patch }, 'a', true)
  }
  call('schedule_remove', { id, owner: 'b' }, 'a', true)
  assert.equal(changes.length, 1)
})

test('单次任务局部更新保留日期，切换每周任务时要求星期', t => {
  const { call } = fixture(t)
  const date = '2096-02-29'
  const { id } = call('schedule_create', { ...daily, kind: 'once', date })
  assert.equal(call('schedule_update', { id, time: '10:00' }).date, date)
  call('schedule_update', { id, kind: 'weekly' }, 'a', true)
  const weekly = call('schedule_update', { id, kind: 'weekly', weekday: 1 })
  assert.equal(weekly.kind, 'weekly')
  assert.equal(weekly.weekday, 1)
})

test('工具输出过滤历史和异常详情', t => {
  const { schedules, call, rpc, changes } = fixture(t)
  const job = { ...schedules.create('a', daily), lastResult: '历史秘密' }
  schedules.list = () => [job]
  schedules.create = schedules.update = () => job
  call('schedule_create', daily)
  call('schedule_list')
  call('schedule_update', { id: job.id, title: '新标题' })
  schedules.remove = () => { throw new Error('内部路径') }
  const response = rpc('tools/call', { name: 'schedule_remove', arguments: { id: job.id } })
  assert.equal((response.error as { code: number }).code, -32603)
  assert.doesNotMatch(JSON.stringify(response), /内部路径/)
  schedules.remove = () => { throw Object.setPrototypeOf(new Error('内部路径'), ScheduleError.prototype) }
  call('schedule_remove', { id: job.id }, 'a', true)
  assert.equal(changes.length, 2)
})
