import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { AgentTurnRequest, AgentTurnResult } from '../src/codex.ts'
import type { FeishuTransport } from '../src/feishu.ts'
import { BossAgentApp } from '../src/main.ts'
import { classifyRunnerError, RunnerPool } from '../src/runner-pool.ts'
import { Schedules } from '../src/schedules.ts'
import { Store } from '../src/store.ts'
import type { PendingCard } from '../src/store.ts'
import { createWebServer } from '../src/web.ts'

test('紧急零 AI 直通：绕过同员工前序阻塞与挂死模型毫秒建卡，异步补充仅刷新 open 卡不覆盖已拍板卡', async t => {
  const store = new Store(':memory:')
  t.after(() => store.close())

  const sentCards: PendingCard[] = []
  const patched: Array<{ id: string, body: string }> = []
  const slowNormalGate = Promise.withResolvers<AgentTurnResult>()
  let urgentEnrichGate = Promise.withResolvers<AgentTurnResult>()

  const transport: FeishuTransport = {
    async start() {},
    async sendText() { return { status: 'accepted' } },
    async sendCard(_, card) { sentCards.push(card); return 'om_' + card.cardId },
    async patchCard(id, card) { patched.push({ id, body: card.body }); return { status: 'accepted' } },
  }

  const app = new BossAgentApp(store, {
    async run(req: AgentTurnRequest) {
      if (req.priority === 'urgent') return urgentEnrichGate.promise
      return slowNormalGate.promise
    },
  }, transport, { bossOpenId: 'ou_boss' })

  // 1) 同员工先发一条普通请示，其 AI 故意挂住不返回（占住该员工 staffQueues）
  const blockedNormal = app.handleIncomingMessage({
    messageId: 'norm-hang-1', openId: 'ou_emp', text: '老客户想申请95折，能批吗？',
  })
  await delay(20)
  assert.equal(sentCards.length, 0)

  // 2) 同员工紧接着发显式「/紧急 服务器断线，网络波动异常」 -> 绕过 staffQueues 且不等 AI，立刻产出红线紧急卡！
  const t0 = Date.now()
  await app.handleIncomingMessage({
    messageId: 'urg-fast-1', openId: 'ou_emp', text: '/紧急 服务器断线，网络波动异常',
  })
  const elapsed = Date.now() - t0
  assert.ok(elapsed < 1000, `紧急直通不应等待 AI，耗时 ${elapsed}ms`)
  assert.equal(sentCards.length, 1)
  assert.equal(sentCards[0].kind, 'decision_choice')
  assert.equal(sentCards[0].payload.urgent, true)
  assert.equal(sentCards[0].payload.staffRequest?.autoForbidden, true)

  // 3) 异步 AI 补充完成后，若卡片仍为 open 则刷新摘要并 patch 外部卡
  urgentEnrichGate.resolve({
    ok: true,
    text: '```staff-decision\n' + JSON.stringify({
      mode: 'ask_boss',
      scenario: '核心服务器断线',
      summary: 'AI补充分析：疑似机房出口丢包，建议立刻切换备用线路',
      options: [{ label: '立刻切备用线路并拉运维排查', reply: '马上切备用线路，10分钟内同步恢复进展。' }],
    }) + '\n```',
  })
  await app.waitForIdle()
  assert.match(store.getCard(sentCards[0].cardId)!.body, /疑似机房出口丢包/)
  assert.ok(patched.some(p => p.id === 'om_' + sentCards[0].cardId && p.body.includes('疑似机房出口丢包')))

  // 4) 第二条紧急卡：老板在 AI 返回前就已拍板 -> AI 迟到返回绝不能覆盖已拍板卡片
  urgentEnrichGate = Promise.withResolvers<AgentTurnResult>()
  await app.handleIncomingMessage({
    messageId: 'urg-fast-2', openId: 'ou_emp', text: '/urgent 线上生产服务器宕机了',
  })
  const card2 = sentCards.at(-1)!
  app.handleCardAction({ operatorOpenId: 'ou_boss', cardId: card2.cardId, choiceIndex: 0 })
  await delay(20)
  urgentEnrichGate.resolve({
    ok: true,
    text: '```staff-decision\n{"mode":"ask_boss","scenario":"迟到分析","summary":"不应覆盖已拍板","options":[{"label":"迟到项","reply":"迟到"}]}\n```',
  })
  await app.waitForIdle()
  assert.equal(store.getCard(card2.cardId)!.state, 'done')
  assert.doesNotMatch(store.getCard(card2.cardId)!.body, /不应覆盖已拍板/)

  // 释放前面挂住的普通请示避免悬挂 Promise
  slowNormalGate.resolve({ ok: false, text: '', error: 'cancelled' })
  await blockedNormal
})

test('RunnerPool：全局并发上限、同会话/同目录写锁互斥、紧急插队、排队预算超时与按引擎独立熔断恢复', async () => {
  let now = 1_790_000_000_000
  let active = 0
  let maxActive = 0
  let activeSession = 0
  let maxActiveSession = 0
  let activeWrite = 0
  let maxActiveWrite = 0
  const startOrder: string[] = []
  const gates = new Map<string, ReturnType<typeof Promise.withResolvers<AgentTurnResult>>>()

  const pool = new RunnerPool({
    getRunner: () => ({
      async run(req: AgentTurnRequest) {
        const tag = String((req.contextData as { tag?: string })?.tag ?? '')
        startOrder.push(tag)
        active++
        maxActive = Math.max(maxActive, active)
        if (req.resumeSessionId === 'sess-1') {
          activeSession++
          maxActiveSession = Math.max(maxActiveSession, activeSession)
        }
        if (req.access === 'edit') {
          activeWrite++
          maxActiveWrite = Math.max(maxActiveWrite, activeWrite)
        }
        const gate = gates.get(tag)
        try {
          if (gate) return await gate.promise
          return { ok: true, text: 'ok:' + tag }
        } finally {
          active--
          if (req.resumeSessionId === 'sess-1') activeSession--
          if (req.access === 'edit') activeWrite--
        }
      },
    }),
    maxGlobal: 2,
    maxWrite: 1,
    maxSchedule: 1,
    maxUrgent: 1,
    failureThreshold: 3,
    cooldownMs: 60_000,
    now: () => now,
  })

  // 1) 全局并发上限 2 + 优先级插队（urgent > normal > schedule）
  for (const tag of ['n1', 'n2', 's1', 'n3', 'u1']) gates.set(tag, Promise.withResolvers())
  const pN1 = pool.run({ prompt: 'p', contextData: { tag: 'n1' }, cwd: 'C:/a', access: 'read', priority: 'normal' })
  const pN2 = pool.run({ prompt: 'p', contextData: { tag: 'n2' }, cwd: 'C:/a', access: 'read', priority: 'normal' })
  const pS1 = pool.run({ prompt: 'p', contextData: { tag: 's1' }, cwd: 'C:/a', access: 'read', priority: 'schedule' })
  const pN3 = pool.run({ prompt: 'p', contextData: { tag: 'n3' }, cwd: 'C:/a', access: 'read', priority: 'normal' })
  const pU1 = pool.run({ prompt: 'p', contextData: { tag: 'u1' }, cwd: 'C:/a', access: 'read', priority: 'urgent', timeoutMs: 15_000 })

  assert.deepEqual(startOrder, ['n1', 'n2'])
  gates.get('n1')!.resolve({ ok: true, text: '1' })
  await pN1
  assert.equal(startOrder[2], 'u1', '紧急任务必须插队在普通和定时任务之前执行')
  gates.get('n2')!.resolve({ ok: true, text: '2' })
  gates.get('u1')!.resolve({ ok: true, text: 'u' })
  gates.get('n3')!.resolve({ ok: true, text: '3' })
  gates.get('s1')!.resolve({ ok: true, text: 's' })
  await Promise.all([pN2, pU1, pN3, pS1])
  assert.equal(maxActive, 2, '全局并发不得超过上限 2')

  // 2) 同 resumeSessionId 互斥 & 同目录写锁互斥
  for (const tag of ['sr1', 'sr2', 'w1', 'w2']) gates.set(tag, Promise.withResolvers())
  const pSr1 = pool.run({ prompt: 'p', contextData: { tag: 'sr1' }, cwd: 'C:/a', access: 'read', resumeSessionId: 'sess-1' })
  const pSr2 = pool.run({ prompt: 'p', contextData: { tag: 'sr2' }, cwd: 'C:/a', access: 'read', resumeSessionId: 'sess-1' })
  assert.equal(maxActiveSession, 1)
  gates.get('sr1')!.resolve({ ok: true, text: 'sr1' })
  await pSr1
  gates.get('sr2')!.resolve({ ok: true, text: 'sr2' })
  await pSr2
  assert.equal(maxActiveSession, 1, '同一 resumeSessionId 绝不可并发执行')

  const pW1 = pool.run({ prompt: 'p', contextData: { tag: 'w1' }, cwd: 'C:/proj', access: 'edit' })
  const pW2 = pool.run({ prompt: 'p', contextData: { tag: 'w2' }, cwd: 'C:/proj', access: 'edit' })
  assert.equal(maxActiveWrite, 1)
  gates.get('w1')!.resolve({ ok: true, text: 'w1' })
  await pW1
  gates.get('w2')!.resolve({ ok: true, text: 'w2' })
  await pW2
  assert.equal(maxActiveWrite, 1, '同一工作目录写任务绝不可并发执行')

  // 3) 排队等待超时直接淘汰，不启动过期 CLI
  gates.set('hold1', Promise.withResolvers())
  gates.set('hold2', Promise.withResolvers())
  const h1 = pool.run({ prompt: 'p', contextData: { tag: 'hold1' }, cwd: 'C:/a', access: 'read' })
  const h2 = pool.run({ prompt: 'p', contextData: { tag: 'hold2' }, cwd: 'C:/a', access: 'read' })
  const shortQueued = pool.run({ prompt: 'p', contextData: { tag: 'expired_q' }, cwd: 'C:/a', access: 'read', timeoutMs: 5_000 })
  now += 6_000
  gates.get('hold1')!.resolve({ ok: true, text: 'done' })
  gates.get('hold2')!.resolve({ ok: true, text: 'done' })
  const expRes = await shortQueued
  await Promise.all([h1, h2])
  assert.equal(expRes.ok, false)
  assert.match(expRes.error || '', /排队等待超时/)
  assert.equal(startOrder.includes('expired_q'), false)

  // 4) 按引擎独立熔断（绝不跨引擎静默转发）+ 冷却后半开探测恢复 + 鉴权失败单独标注
  assert.equal(classifyRunnerError('执行超时'), 'network')
  assert.equal(classifyRunnerError('WorkBuddy CLI 需要登录'), 'auth')
  let codexCalls = 0
  let codexFail = true
  const breakerPool = new RunnerPool({
    getRunner: () => ({
      async run(req: AgentTurnRequest) {
        if (req.engine === 'agy') return { ok: true, text: 'agy-ok' }
        if (req.engine === 'workbuddy') return { ok: false, text: '', error: 'WorkBuddy CLI 需要登录' }
        codexCalls++
        return codexFail ? { ok: false, text: '', error: '执行超时' } : { ok: true, text: 'codex-recovered' }
      },
    }),
    failureThreshold: 3,
    cooldownMs: 60_000,
    now: () => now,
  })

  for (let i = 0; i < 3; i++) {
    const r = await breakerPool.run({ engine: 'default', prompt: 'p', contextData: {}, cwd: '.', access: 'read' })
    assert.equal(r.ok, false)
  }
  assert.equal(breakerPool.snapshot().engines.default.state, 'open')
  assert.equal(codexCalls, 3)

  // 熔断期间第 4 次请求立刻快失败，不调用底层 CLI；同时 AGY 独立不受影响
  const fastFail = await breakerPool.run({ engine: 'default', prompt: 'p', contextData: {}, cwd: '.', access: 'read' })
  assert.equal(fastFail.ok, false)
  assert.match(fastFail.error || '', /熔断冷却中/)
  assert.equal(codexCalls, 3)
  const agyOk = await breakerPool.run({ engine: 'agy', prompt: 'p', contextData: {}, cwd: '.', access: 'read' })
  assert.equal(agyOk.ok, true)

  // WorkBuddy 鉴权错误单独标注 authFailed，不误触发网络熔断
  await breakerPool.run({ engine: 'workbuddy', prompt: 'p', contextData: {}, cwd: '.', access: 'read' })
  assert.equal(breakerPool.snapshot().engines.workbuddy.authFailed, true)
  assert.equal(breakerPool.snapshot().engines.workbuddy.state, 'closed')

  // 冷却 61 秒后自动进入 half_open 并允许探测恢复
  now += 61_000
  codexFail = false
  const probeRes = await breakerPool.run({ engine: 'default', prompt: 'p', contextData: {}, cwd: '.', access: 'read' })
  assert.equal(probeRes.ok, true)
  assert.equal(probeRes.text, 'codex-recovered')
  assert.equal(breakerPool.snapshot().engines.default.state, 'closed')
})

test('schedule_runs 独立执行台账、迟到过期跳过策略与 Web /api/schedules/runs + aiPool 快照', async t => {
  const store = new Store(':memory:')
  t.after(() => store.close())

  // 1) 单次任务迟到 45 分钟（超过 onceMaxLateMs=30m）标记 missed 不执行；周期任务迟到 4 小时（超过 recurringMaxLateMs=2h）跳过进入下周期
  let now = Date.parse('2099-12-20T00:00:00Z') // UTC+8 08:00
  const s = new Schedules(store.db, () => now, {
    onceMaxLateMs: 30 * 60_000,
    recurringMaxLateMs: 2 * 60 * 60_000,
  })
  const onceJob = s.create('ou_boss', { kind: 'once', date: '2099-12-20', time: '09:00', title: '单次提醒', prompt: '开会' })
  const dailyJob = s.create('ou_boss', { kind: 'daily', time: '09:00', title: '每日简报', prompt: '整理汇报' })
  const onTimeJob = s.create('ou_boss', { kind: 'once', date: '2099-12-20', time: '13:00', title: '准点提醒', prompt: '发邮件' })

  // 模拟电脑离线 4 小时，在 13:05 恢复
  now = Date.parse('2099-12-20T05:05:00Z') // UTC+8 13:05
  const executed: string[] = []
  await s.tick('ou_boss', async job => {
    executed.push(job.title)
    return '已完成:' + job.title
  })

  assert.deepEqual(executed, ['准点提醒'], '超期 4 小时的旧单次与旧日报应跳过，仅准点任务执行')
  const runs = s.listRuns('ou_boss')
  assert.equal(runs.find(r => r.scheduleId === onceJob.id)!.state, 'missed')
  assert.equal(runs.find(r => r.scheduleId === dailyJob.id)!.state, 'missed')
  assert.equal(runs.find(r => r.scheduleId === onTimeJob.id)!.state, 'succeeded')
  assert.equal(s.list('ou_boss').find(j => j.id === onceJob.id)!.enabled, false)
  assert.equal(s.list('ou_boss').find(j => j.id === dailyJob.id)!.nextRunAt, '2099-12-21T01:00:00.000Z')

  // 2) Web 接口暴露 /api/schedules/runs 与 /api/health/ready 里的 aiPool
  writeFileSync(join(store.baseDir, '.env'), 'FEISHU_APP_ID=cli_test\nFEISHU_APP_SECRET=sec\nBOSS_OPEN_ID=ou_boss\n')
  const web = await createWebServer({ port: 0, store })
  t.after(() => web.close())

  const runsRes = await (await fetch(web.url + '/api/schedules/runs')).json()
  assert.equal(runsRes.runs.length, 3)
  const readyRes = await (await fetch(web.url + '/api/health/ready')).json()
  assert.equal(readyRes.aiPool.maxGlobal, 2)
  assert.equal(readyRes.aiPool.engines.default.state, 'closed')
})
