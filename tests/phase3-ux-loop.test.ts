import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Store } from '../src/store.ts'
import { createCodeVersionMonitor } from '../src/web/code-version.ts'
import { createWebServer } from '../src/web.ts'

const envDefaults = `FEISHU_APP_ID=cli_test_p3
FEISHU_APP_SECRET=secret-p3
BOSS_OPEN_ID=ou_boss
STAFF_WHITELIST_JSON=[]
`

test('Phase 3: /api/state 返回 dispatchSummary + GET /api/dispatches 支持按员工筛选', async t => {
  const store = new Store(':memory:')
  writeFileSync(join(store.baseDir, '.env'), envDefaults)
  store.setPersonName('ou_emp1', '小王', 'manual')
  store.setPersonName('ou_emp2', '小李', 'manual')

  const web = await createWebServer({
    port: 0,
    store,
    transportFactory: () => ({
      async start() {},
      async sendText() { return { status: 'accepted' } },
      async sendCard() { return 'om_c' },
      async patchCard() { return { status: 'accepted' } },
      async sendRawCard() { return 'om_raw_' + Math.random().toString(36).slice(2) },
      async patchRawCard() {},
      close() {},
    }),
  })
  t.after(async () => {
    await web.close()
    store.close()
  })

  await fetch(web.url + '/api/feishu/start', { method: 'POST', headers: { Origin: web.url } })
  await web.app.dispatch.createDirectTracked({ employeeOpenId: 'ou_emp1', displayName: '小王', text: '任务一', mode: 'task', title: '任务一' })
  await web.app.dispatch.createDirectTracked({ employeeOpenId: 'ou_emp2', displayName: '小李', text: '通知二', mode: 'ack', title: '通知二' })

  const stateRes = await (await fetch(web.url + '/api/state')).json() as {
    dispatchSummary: { activeCount: number, blockedCount: number, byEmployee: Record<string, { active: number, pending: number }> }
    agentsSummary: Record<'default' | 'agy' | 'workbuddy', { status: string, modelCount: number }>
    server: { canRestart: boolean, uiChanged: boolean, restartRequired: boolean }
  }
  assert.equal(stateRes.dispatchSummary.activeCount, 2)
  assert.equal(stateRes.dispatchSummary.byEmployee.ou_emp1?.active, 1)
  assert.equal(stateRes.dispatchSummary.byEmployee.ou_emp2?.active, 1)
  assert.ok(stateRes.agentsSummary.default && stateRes.agentsSummary.agy && stateRes.agentsSummary.workbuddy)
  assert.equal(typeof stateRes.server.canRestart, 'boolean')

  const filtered = await (await fetch(web.url + '/api/dispatches?active=1&employeeOpenId=ou_emp1')).json() as {
    dispatches: Array<{ dispatch: { title: string } }>
  }
  assert.equal(filtered.dispatches.length, 1)
  assert.equal(filtered.dispatches[0].dispatch.title, '任务一')

  // P2-06 + P2-07 回归：SQL 全量聚合不受 50 条截断，签名包含员工维度变化；按员工 DB 查询不丢早期记录
  for (let i = 0; i < 55; i++) {
    await web.app.dispatch.createDirectTracked({
      employeeOpenId: 'ou_emp2',
      displayName: '小李',
      text: `批量通知 ${i}`,
      mode: 'ack',
      title: `批量通知 ${i}`,
    })
  }
  const fullState = await (await fetch(web.url + '/api/state')).json() as {
    dispatchSummary: { activeCount: number, byEmployee: Record<string, { active: number }>, signature: string }
  }
  assert.equal(fullState.dispatchSummary.activeCount, 57, 'activeSummary 应基于数据库全量统计，不得截断在 50 条')
  assert.equal(fullState.dispatchSummary.byEmployee.ou_emp1?.active, 1)
  assert.equal(fullState.dispatchSummary.byEmployee.ou_emp2?.active, 56)
  assert.ok(fullState.dispatchSummary.signature.includes('ou_emp1:1'))

  const emp1History = await (await fetch(web.url + '/api/dispatches?active=0&employeeOpenId=ou_emp1&limit=10')).json() as {
    dispatches: Array<{ dispatch: { title: string } }>
  }
  assert.equal(emp1History.dispatches.length, 1)
  assert.equal(emp1History.dispatches[0].dispatch.title, '任务一')
})

test('Phase 3: 前后端代码版本指纹监控 + 安全重启防并发与忙时保护', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'kairo-p3-ver-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'public'), { recursive: true })
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'public', 'app.js'), 'console.log(1)\n')
  writeFileSync(join(dir, 'src', 'web.ts'), 'export const v = 1\n')

  const mon = createCodeVersionMonitor(dir, 0)
  const s0 = mon.snapshot(true)
  assert.equal(s0.uiChanged, false)
  assert.equal(s0.restartRequired, false)

  writeFileSync(join(dir, 'public', 'app.js'), 'console.log(123456)\n')
  assert.equal(mon.pollChanged(), true)
  const s1 = mon.snapshot(true)
  assert.equal(s1.uiChanged, true)
  assert.equal(s1.restartRequired, false)

  writeFileSync(join(dir, 'src', 'web.ts'), 'export const v = 22222\n')
  const s2 = mon.snapshot(true)
  assert.equal(s2.restartRequired, true)

  // 安全重启：有在途 AI 任务时拒绝中断重启，任务结束后可安全重启
  const store = new Store(':memory:', dir)
  writeFileSync(join(dir, '.env'), envDefaults)
  const gate = Promise.withResolvers<void>()
  let started = false
  let restartCalls = 0
  const web = await createWebServer({
    port: 0,
    store,
    onRestart: () => { restartCalls++ },
    runner: {
      async run() {
        started = true
        await gate.promise
        return { ok: true, text: 'done' }
      },
    },
  })
  t.after(async () => {
    gate.resolve()
    await web.close()
    store.close()
  })

  const chatPromise = fetch(web.url + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: web.url },
    body: JSON.stringify({ text: '帮我分析下' }),
  })
  while (!started) await new Promise(r => setTimeout(r, 10))
  const busyRestart = await (await fetch(web.url + '/api/system/restart', {
    method: 'POST',
    headers: { Origin: web.url },
  })).json() as { ok: boolean, detail: string }
  assert.equal(busyRestart.ok, false)
  assert.match(busyRestart.detail, /正在执行/)
  assert.equal(restartCalls, 0)

  gate.resolve()
  await chatPromise
  const okRestart = await (await fetch(web.url + '/api/system/restart', {
    method: 'POST',
    headers: { Origin: web.url },
  })).json() as { ok: boolean, restarting: boolean }
  assert.equal(okRestart.ok, true)
  assert.equal(okRestart.restarting, true)
})

test('Phase 3: Agents SWR 缓存过期时先秒返旧缓存且 /api/state 携带零开销摘要', async t => {
  const store = new Store(':memory:')
  writeFileSync(join(store.baseDir, '.env'), envDefaults)
  // 预置一条已过期的模型缓存（48 小时前）与已过期检测缓存（2 小时前）
  const oldTs = Date.now() - 48 * 60 * 60_000
  const fpDefault = `${process.env.CODEX_HOME || ''}|`
  store.setMeta('models_cache:default', JSON.stringify({
    bin: fpDefault,
    models: [{ id: 'gpt-5-codex', label: 'GPT-5 Codex', efforts: ['low', 'medium', 'high'] }],
    cachedAt: oldTs,
  }))
  store.setMeta('agent_check_cache:default', JSON.stringify({
    bin: fpDefault,
    result: { ok: true, detail: 'Codex 已登录' },
    cachedAt: Date.now() - 2 * 60 * 60_000,
  }))

  const web = await createWebServer({ port: 0, store, runner: { async run() { return { ok: true, text: 'ok' } } } })
  t.after(async () => {
    await web.close()
    store.close()
  })

  const stateRes = await (await fetch(web.url + '/api/state')).json() as {
    agentsSummary: { default: { status: string, modelCount: number, stale: boolean } }
  }
  assert.equal(stateRes.agentsSummary.default.status, 'ok')
  assert.equal(stateRes.agentsSummary.default.modelCount, 1)
  assert.equal(stateRes.agentsSummary.default.stale, true)

  // SWR：即使超过 24h TTL，非 force 请求仍 <50ms 秒返旧缓存并标注 stale/refreshing
  const t0 = Date.now()
  const modelsRes = await (await fetch(web.url + '/api/models?engine=default')).json() as {
    models: Array<{ id: string }>, cached: boolean, stale: boolean, refreshing: boolean
  }
  const elapsed = Date.now() - t0
  assert.equal(modelsRes.cached, true)
  assert.equal(modelsRes.stale, true)
  assert.equal(modelsRes.refreshing, true)
  assert.equal(modelsRes.models[0].id, 'gpt-5-codex')
  assert.ok(elapsed < 500, `SWR 秒返耗时过长: ${elapsed}ms`)
})
