import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { ScheduleError, Schedules } from '../src/schedules.ts'
import type { Schedule, ScheduleInput } from '../src/schedules.ts'

const owner = 'boss'
const daily: ScheduleInput = { title: '晨报', prompt: '汇总昨天的进展', kind: 'daily', time: '08:00' }
const once: ScheduleInput = { ...daily, kind: 'once', date: '2026-12-18' }
const due = '2026-12-18T00:00:00.000Z' // 新加坡周五 08:00

function setup(t: TestContext, initial = '2026-12-17T23:59:59.999Z') {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  let now = Date.parse(initial)
  const open = () => new Schedules(db, () => now)
  const set = (iso: string) => { now = Date.parse(iso) }
  return { s: open(), open, set }
}

async function run(s: Schedules, who = owner) {
  const calls: Schedule[] = []
  await s.tick(who, async job => {
    calls.push(job)
    return '完成 ' + job.title
  })
  return calls
}

test('持久化配置和执行记录，返回对象只有公开字段，修改返回值不影响数据库', async t => {
  const { s, open, set } = setup(t)
  const job = s.create(owner, { ...daily, title: '  晨报 ', prompt: '  汇总昨天的进展\n' })
  assert.ok(job.id)
  assert.deepEqual(job, { ...daily, id: job.id, enabled: true, running: false, nextRunAt: due,
    lastRunAt: null, lastStatus: null, lastResult: null })
  const second = open()
  assert.deepEqual(second.list(owner), [job])
  assert.deepEqual(await run(second), [])
  set(due)
  assert.deepEqual(await run(second), [{ ...job, running: true }])
  const saved = { ...job, lastRunAt: due, lastStatus: 'success', lastResult: '完成 晨报',
    nextRunAt: '2026-12-19T00:00:00.000Z' }
  job.title = '不应写入'
  assert.deepEqual(open().list(owner), [saved])
  assert.deepEqual(await run(s), [])
  second.remove(owner, job.id)
  assert.deepEqual(s.list(owner), [])
  assert.throws(() => s.remove(owner, job.id), ScheduleError)
})

test('拒绝非法字段、非普通对象、空值、类型转换、越界文本和伪造内部状态', t => {
  const { s } = setup(t)
  for (const value of [null, undefined, 0, [], '任务', {}, new Date(), Object.create(daily),
    Object.defineProperty({ ...daily }, 'title', { get() { throw new Error('不能执行 getter') } })]) {
    assert.throws(() => s.create(owner, value), ScheduleError)
  }
  const job = s.create(owner, { ...daily, title: '标'.repeat(80), prompt: '文'.repeat(4000) })
  for (const patch of [
    { title: '' }, { title: '\n ' }, { title: 1 }, { title: 'a'.repeat(81) }, { title: 'a\0b' },
    { prompt: ' ' }, { prompt: false }, { prompt: 'a'.repeat(4001) }, { prompt: undefined },
    { kind: 'monthly' }, { kind: 'once' }, { kind: 'weekly' }, { weekday: 3 }, { date: once.date },
    { enabled: 'false' }, { enabled: 1 }, { enabled: null }, { time: 800 },
    { id: 'x' }, { owner: 'x' }, { running: true }, { nextRunAt: due }, { lastResult: 'x' },
    { run_token: 'x' }, { engine: 'other' }, { ['__proto__']: {} }, { [Symbol()]: true },
  ]) {
    assert.throws(() => s.create(owner, { ...daily, ...patch }), ScheduleError)
    assert.throws(() => s.update(owner, job.id, patch), ScheduleError)
  }
  for (const patch of [null, [], {}, false]) assert.throws(() => s.update(owner, job.id, patch), ScheduleError)
  assert.deepEqual(s.list(owner), [job])
})

test('严格校验墙上时间、实际日历日期、星期和模式专属字段，含闰年', t => {
  const { s } = setup(t)
  for (const time of ['8:00', '08:0', '08:00:00', '24:00', '09:60', ' 08:00', '08:00Z', '08:00\n'])
    assert.throws(() => s.create(owner, { ...daily, time }), ScheduleError)
  for (const date of ['0000-01-01', '2028-2-29', '2027-02-29', '2100-02-29', '2027-04-31',
    '2027-01-00', '2027-13-01', '2027-01-01Z', null, 20270201])
    assert.throws(() => s.create(owner, { ...once, date, enabled: false }), ScheduleError)
  for (const weekday of [0, 8, 2.1, NaN, Infinity, '1', null, undefined])
    assert.throws(() => s.create(owner, { ...daily, kind: 'weekly', weekday }), ScheduleError)
  assert.throws(() => s.create(owner, { ...once, weekday: 1 }), ScheduleError)
  assert.throws(() => s.create(owner, { ...once, kind: 'weekly', weekday: 1 }), ScheduleError)
  assert.throws(() => s.create(owner, { ...once, time: '07:59' }), ScheduleError)
  const leap = s.create(owner, { ...once, date: '2028-02-29', time: '00:00' })
  assert.equal(leap.nextRunAt, '2028-02-28T16:00:00.000Z')
})

test('按 owner 精确隔离所有接口，外部 id 等同不存在，拒绝空身份', async t => {
  const { s, set } = setup(t)
  const other = "' OR 1=1 --"
  const a = s.create(owner, daily)
  const b = s.create(other, daily)
  assert.notEqual(a.id, b.id)
  for (const who of ['', '   ', owner + '\0other', '\ud800']) {
    assert.throws(() => s.list(who), ScheduleError)
    assert.throws(() => s.create(who, daily), ScheduleError)
    assert.throws(() => s.update(who, a.id, { enabled: false }), ScheduleError)
    assert.throws(() => s.remove(who, a.id), ScheduleError)
    await assert.rejects(run(s, who), ScheduleError)
  }
  for (const id of [a.id, 'missing', other]) {
    assert.throws(() => s.update(other, id, { title: '改名' }), /任务不存在/)
    assert.throws(() => s.remove(other, id), /任务不存在/)
  }
  set(due)
  assert.deepEqual(await run(s, other), [{ ...b, running: true }])
  assert.deepEqual(s.list(owner), [a])
  assert.deepEqual(await run(s), [{ ...a, running: true }])
  assert.deepEqual(s.list(other).map(job => job.id), [b.id])
})

test('固定 UTC+8 跨年、午夜、周日到周一和周五到下周工作日', async t => {
  const { s, set } = setup(t, '2026-12-31T15:59:59.999Z')
  for (const kind of ['daily', 'weekdays'] as const)
    assert.equal(s.create(owner, { ...daily, kind, time: '00:00' }).nextRunAt, '2026-12-31T16:00:00.000Z')
  set('2026-12-31T16:00:00Z')
  assert.equal((await run(s)).length, 2)
  assert.deepEqual(s.list(owner).map(job => job.nextRunAt), ['2027-01-01T16:00:00.000Z', '2027-01-03T16:00:00.000Z'])
  set('2027-01-02T16:00:00Z') // 本地周日
  const weekly = { ...daily, kind: 'weekly', time: '00:00' }
  const sunday = s.create(owner, { ...weekly, weekday: 7 })
  assert.equal(sunday.nextRunAt, '2027-01-02T16:00:00.000Z')
  assert.equal(s.create(owner, { ...weekly, weekday: 1 }).nextRunAt, '2027-01-03T16:00:00.000Z')
  await run(s)
  assert.equal(s.list(owner).find(job => job.id === sunday.id)?.nextRunAt, '2027-01-09T16:00:00.000Z')
  set('2027-01-02T16:00:00.001Z')
  assert.equal(s.create(owner, { ...weekly, weekday: 7 }).nextRunAt, '2027-01-09T16:00:00.000Z')
  assert.equal(s.create(owner, { ...daily, kind: 'weekdays' }).nextRunAt, '2027-01-04T00:00:00.000Z')
})

test('局部更新切换模式会清除旧字段，暂停期间不补跑，恢复从当前时间排期', async t => {
  const { s, set } = setup(t)
  const { id } = s.create(owner, { ...once, enabled: false })
  assert.equal(s.list(owner)[0].nextRunAt, null)
  assert.equal(s.update(owner, id, { enabled: true }).nextRunAt, due)
  const weekly = s.update(owner, id, { kind: 'weekly', weekday: 5 })
  assert.ok(!('date' in weekly))
  assert.equal(weekly.nextRunAt, due)
  assert.throws(() => s.update(owner, id, { kind: 'once' }), ScheduleError)
  assert.throws(() => s.update(owner, id, { weekday: null }), ScheduleError)
  assert.deepEqual(s.list(owner), [weekly])
  const paused = s.update(owner, id, { kind: 'daily', enabled: false })
  assert.ok(!('weekday' in paused))
  assert.equal(paused.nextRunAt, null)
  set('2026-12-20T04:00:00Z')
  assert.deepEqual(await run(s), [])
  assert.equal(s.update(owner, id, { enabled: true }).nextRunAt, '2026-12-21T00:00:00.000Z')
  assert.equal(s.update(owner, id, { time: '23:59' }).nextRunAt, '2026-12-20T15:59:00.000Z')
})

test('停机后只补一次，编辑文案保留欠跑计划，按结束时间跳过执行期间错过的周期', async t => {
  const { s, open, set } = setup(t)
  const { id } = s.create(owner, daily)
  const wake = '2027-02-01T23:59:59.000Z'
  set(wake)
  const other = open()
  const updated = other.update(owner, id, { title: '新标题', prompt: '新指令', enabled: true })
  assert.equal(updated.nextRunAt, due)
  const calls: Schedule[] = []
  await other.tick(owner, async job => {
    calls.push(job)
    set('2027-02-02T00:00:00.000Z')
    return '补跑'
  })
  assert.deepEqual(calls, [{ ...updated, running: true }])
  assert.deepEqual(await run(s), [])
  assert.deepEqual(s.list(owner), [{ ...updated, lastRunAt: wake, lastResult: '补跑', lastStatus: 'success',
    nextRunAt: '2027-02-03T00:00:00.000Z' }])
})

test('单次成功或失败都停用，错误只记简短首行，其他任务照常执行，周期失败后可成功', async t => {
  const { s, set } = setup(t)
  const first = s.create(owner, once)
  const second = s.create(owner, { ...once, title: '第二个' })
  const third = s.create(owner, daily)
  set('2026-12-20T01:00:00Z')
  await s.tick(owner, async job => {
    if (job.id === first.id) throw new Error('  执行失败\n不应展示详情')
    if (job.id === third.id) throw '超时'.repeat(300)
    return '第二个结果'
  })
  const jobs = s.list(owner)
  assert.deepEqual(jobs.filter(job => !job.enabled).map(job =>
    [job.id, job.nextRunAt, job.running, job.lastStatus, job.lastResult]), [
    [first.id, null, false, 'failed', '执行失败'], [second.id, null, false, 'success', '第二个结果'],
  ])
  assert.equal(jobs[0].lastStatus, 'failed')
  assert.equal(jobs[0].lastResult?.length, 240)
  assert.equal(jobs[0].nextRunAt, '2026-12-21T00:00:00.000Z')
  assert.deepEqual(await run(s), [])
  assert.throws(() => s.update(owner, first.id, { enabled: true }), ScheduleError)
  assert.equal(s.update(owner, first.id, { enabled: true, date: '2026-12-22' }).nextRunAt, '2026-12-22T00:00:00.000Z')
  set('2026-12-21T00:00:00Z')
  assert.deepEqual((await run(s)).map(job => job.id), [third.id])
  assert.equal(s.list(owner).find(job => job.id === third.id)?.lastStatus, 'success')
})

test('并发 tick 互斥，等待上一任务时要重新检查其他任务的归属、状态、配置和领取结果', async t => {
  const { s, open, set } = setup(t)
  const [a, b, c, d, e] = ['A', 'B', 'C', 'D', 'E'].map(title => s.create(owner, { ...daily, title }))
  set(due)
  const other = open()
  const gate = Promise.withResolvers<string>()
  const calls: Schedule[] = []
  const pending = s.tick(owner, async job => {
    calls.push(job)
    return gate.promise
  })
  assert.deepEqual(other.list(owner).filter(job => job.running), [{ ...a, running: true }])
  other.update(owner, b.id, { enabled: false })
  other.remove(owner, c.id)
  other.update(owner, d.id, { time: '09:00' })
  other.update(owner, e.id, { prompt: '修改后' })
  assert.deepEqual(await run(other), [{ ...e, prompt: '修改后', running: true }])
  assert.deepEqual(await run(s), [])
  gate.resolve('A 的结果')
  await pending
  assert.deepEqual(calls, [{ ...a, running: true }])
  assert.equal(s.list(owner).find(job => job.id === a.id)?.lastResult, 'A 的结果')
})

test('租约过期可接管，迟到的旧执行无法释放新锁或覆盖新结果', async t => {
  const { s, open, set } = setup(t, due)
  const job = s.create(owner, once)
  const old = Promise.withResolvers<string>()
  const pending = s.tick(owner, () => old.promise)
  set('2026-12-18T00:29:59.999Z')
  const other = open()
  assert.deepEqual(await run(other), [])
  const takeover = '2026-12-18T00:30:00.000Z'
  set(takeover)
  assert.equal(other.list(owner)[0].running, false)
  const current = Promise.withResolvers<string>()
  const retry = other.tick(owner, () => current.promise)
  old.reject(new Error('旧错误'))
  await pending
  assert.deepEqual(s.list(owner), [{ ...job, running: true }])
  assert.deepEqual(await run(s), [])
  current.resolve('接管成功')
  await retry
  assert.deepEqual(s.list(owner), [{ ...job, enabled: false, nextRunAt: null, lastStatus: 'success',
    lastRunAt: takeover, lastResult: '接管成功' }])
})

test('运行中暂停、改期、切换模式、修改内容或删除，完成时保留最新设置', async t => {
  for (const patch of [{ enabled: false }, { date: '2026-12-19' }, { kind: 'daily', time: '09:00' },
    { prompt: '下一次使用新指令' }, null]) {
    const { s, open } = setup(t, due)
    const { id } = s.create(owner, once)
    const gate = Promise.withResolvers<string>()
    const pending = s.tick(owner, () => gate.promise)
    const other = open()
    const edited = patch ? other.update(owner, id, patch) : other.remove(owner, id)
    if (edited) assert.equal(edited.running, true)
    assert.deepEqual(await run(other), [])
    gate.resolve('原指令结果')
    await pending
    if (!edited) {
      assert.deepEqual(s.list(owner), [])
      continue
    }
    const plan = patch && 'prompt' in patch ? { enabled: false, nextRunAt: null } : {}
    assert.deepEqual(s.list(owner), [{ ...edited, ...plan, running: false, lastStatus: 'success',
      lastRunAt: due, lastResult: '原指令结果' }])
  }
})

test('同一时刻暂停再恢复不重复领取已完成的周期，过期单次不能原样重启', async t => {
  const { s } = setup(t, due)
  const a = s.create(owner, daily)
  const b = s.create(owner, once)
  assert.equal((await run(s)).length, 2)
  s.update(owner, a.id, { enabled: false })
  assert.equal(s.update(owner, a.id, { enabled: true }).nextRunAt, '2026-12-19T00:00:00.000Z')
  assert.throws(() => s.update(owner, b.id, { enabled: true }), ScheduleError)
  assert.deepEqual(await run(s), [])
})

test('共享连接保留原来的锁等待设置，执行回调期间不持有事务', async t => {
  for (const timeout of [0, 2500]) {
    const db = new DatabaseSync(':memory:')
    t.after(() => db.close())
    db.exec('PRAGMA busy_timeout=' + timeout)
    const s = new Schedules(db, () => new Date(due))
    const { id } = s.create(owner, daily)
    assert.throws(() => s.update(owner, id, { time: '24:00' }), ScheduleError)
    let observed: unknown
    await s.tick(owner, async () => {
      db.exec('BEGIN IMMEDIATE')
      observed = db.prepare('PRAGMA busy_timeout').get()?.timeout
      db.exec('COMMIT')
      return '完成'
    })
    assert.equal(observed, timeout)
    assert.equal(s.list(owner)[0].lastStatus, 'success')
    assert.equal(db.prepare('PRAGMA busy_timeout').get()?.timeout, timeout)
  }
})
