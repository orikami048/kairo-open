import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentRunner, AgentTurnRequest } from '../src/codex.ts'
import { createDispatcher } from '../src/feishu.ts'
import type { DeliveryResult, FeishuTransport, Handlers, SendOptions } from '../src/feishu.ts'
import { BossAgentApp } from '../src/main.ts'
import { Store } from '../src/store.ts'
import { createWebServer } from '../src/web.ts'

const at = (time: string, day = 21) => Date.parse(`2026-12-${day}T${time}:00+08:00`)

function createMockTransport() {
  let seq = 0
  const texts: Array<{ id: string, text: string, uuid?: string }> = []
  const bossNotices: Array<{ text: string, uuid?: string }> = []
  const rawCards: Array<{ msgId: string, id: string, card: Record<string, unknown>, uuid?: string, noRetry?: boolean }> = []
  const rawPatches: Array<{ msgId: string, card: Record<string, unknown>, retry?: boolean }> = []
  const choiceCards: Array<{ msgId: string, id: string, title: string }> = []
  let handlers: Handlers | undefined
  let online = true

  const transport: FeishuTransport = {
    async start(h) { handlers = h },
    isConnected() { return online },
    async sendText(id, text, opts?: SendOptions): Promise<DeliveryResult> {
      if (!online) return { status: 'retryable', reason: '离线' }
      const remoteId = 'om_txt_' + ++seq
      texts.push({ id, text, uuid: opts?.uuid })
      return { status: 'accepted', remoteId }
    },
    async sendBossNotice(text, opts?: SendOptions): Promise<DeliveryResult> {
      if (!online) return { status: 'retryable', reason: '离线' }
      const remoteId = 'om_notice_' + ++seq
      bossNotices.push({ text, uuid: opts?.uuid })
      return { status: 'accepted', remoteId }
    },
    async sendCard(id, card) {
      if (!online) return ''
      const msgId = 'om_choice_' + ++seq
      choiceCards.push({ msgId, id, title: card.title })
      return msgId
    },
    async patchCard() { return { status: 'accepted' } },
    async sendRawCard(id, card, opts?: SendOptions) {
      if (!online) return ''
      const msgId = 'om_raw_' + ++seq
      rawCards.push({ msgId, id, card: card as Record<string, unknown>, uuid: opts?.uuid, noRetry: opts?.noRetry })
      return msgId
    },
    async patchRawCard(msgId, card, retry) {
      if (!online) throw new Error('离线')
      rawPatches.push({ msgId, card: card as Record<string, unknown>, retry })
    },
  }

  return {
    transport,
    texts,
    bossNotices,
    rawCards,
    rawPatches,
    choiceCards,
    get handlers() { return handlers },
    setOnline(v: boolean) { online = v },
  }
}

test('端到端：老板飞书私聊派发 Xu(员工A)+财务 -> 一次点卡绑定别名 -> 双向交互卡片与零模型纯回执', async t => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const now = { value: at('01:30') }
  const mock = createMockTransport()
  const runnerCalls: AgentTurnRequest[] = []

  const runner: AgentRunner = {
    async run(req) {
      runnerCalls.push(req)
      if (req.prompt.includes('boss-dispatch')) {
        return {
          ok: true,
          text: [
            '收到，我马上安排通知。',
            '```boss-dispatch',
            JSON.stringify({
              title: '下午三点开会',
              mode: 'ack',
              targets: ['Xu', '财务'],
              message: '老板通知：今天下午 3 点在会议室开会，请确认收到。',
              notifyPolicy: 'smart',
            }),
            '```',
          ].join('\n'),
        }
      }
      return { ok: true, text: '普通回答' }
    },
  }

  const bossId = 'ou_boss_real'
  const xuId = 'ou_xu_real'
  const finId = 'ou_fin_real'
  store.recordPerson(xuId, { role: 'staff', name: '员工A', whitelisted: false, allowedDomains: [] })
  store.recordPerson(finId, { role: 'staff', name: '财务', whitelisted: false, allowedDomains: [] })

  const app = new BossAgentApp(store, runner, mock.transport, {
    bossOpenId: bossId,
    financeOpenId: finId,
    financeName: '财务',
    appAccountId: 'cli_test_app',
    clock: () => now.value,
  })
  const dispatcher = createDispatcher(app)

  // 1) 老板私聊要求通知 Xu 和财务 -> 因为 Xu 在库里叫「员工A」，弹出一次别名确认卡
  await app.handleIncomingMessage({
    messageId: 'om_boss_1',
    openId: bossId,
    chatType: 'p2p',
    text: '协同工作，通知Xu和财务今天下午3点开会',
    occurredAt: now.value,
  })
  assert.equal(runnerCalls.length, 1)
  assert.match(runnerCalls[0].prompt, /boss-dispatch/)
  const confirmCard = mock.rawCards.find(c => c.id === bossId && JSON.stringify(c.card).includes('alias_confirm'))
  assert.ok(confirmCard, '应向老板发送一次别名确认卡')
  assert.equal(mock.rawCards.filter(c => c.id === xuId || c.id === finId).length, 0, '确认前严禁误发给员工')

  // 从确认卡按钮中提取真实回调参数并经由 createDispatcher 触发点击
  const confirmJson = JSON.stringify(confirmCard.card)
  const draftMatch = confirmJson.match(/"draft_id":"([^"]+)"/)
  assert.ok(draftMatch)
  const confirmRes = await dispatcher.invoke({
    schema: '2.0',
    header: { event_type: 'card.action.trigger', event_id: 'evt_confirm_1' },
    event: {
      operator: { open_id: bossId },
      action: {
        value: {
          dispatch_action: 'alias_confirm',
          draft_id: draftMatch[1],
          alias: 'Xu',
          employee_open_id: xuId,
        },
      },
    },
  }) as { toast: { type: string, content: string } }
  assert.equal(confirmRes.toast.type, 'success')

  // 确认后立即发出：员工 Xu 与财务各收到 1 张交互回执卡，老板收到 1 张进度卡
  const xuCard = mock.rawCards.find(c => c.id === xuId)
  const finCard = mock.rawCards.find(c => c.id === finId)
  const bossProgressCard = mock.rawCards.find(c => c.id === bossId && JSON.stringify(c.card).includes('boss_cancel'))
  assert.ok(xuCard && finCard && bossProgressCard)

  const active = app.dispatch.listActive()
  assert.equal(active.length, 1)
  const snap = active[0]
  assert.equal(snap.dispatch.bossCardMessageId, bossProgressCard.msgId)
  const xuTarget = snap.targets.find(x => x.employeeOpenId === xuId)!
  const finTarget = snap.targets.find(x => x.employeeOpenId === finId)!
  assert.equal(xuTarget.sentMessageId, xuCard.msgId)
  assert.equal(finTarget.sentMessageId, finCard.msgId)

  // 2) Xu 点击员工卡片上的「确认收到」按钮 -> 原地变绿卡 + 0 秒刷老板进度卡，但不弹新消息
  now.value += 10_000
  const empAckRes = await dispatcher.invoke({
    schema: '2.0',
    header: { event_type: 'card.action.trigger', event_id: 'evt_emp_ack_1' },
    event: {
      operator: { open_id: xuId },
      context: { open_message_id: xuCard.msgId },
      action: {
        value: {
          dispatch_action: 'emp_ack',
          dispatch_id: snap.dispatch.id,
          target_id: xuTarget.id,
        },
      },
    },
  }) as { toast: { type: string }, card?: { type: string, data: { header: { template: string } } } }
  assert.equal(empAckRes.toast.type, 'success')
  assert.equal(empAckRes.card?.data.header.template, 'green')
  await new Promise(r => setTimeout(r, 30))
  const progressPatches = () => mock.rawPatches.filter(p => p.msgId === bossProgressCard.msgId)
  assert.equal(progressPatches().length, 1)
  assert.equal(mock.bossNotices.length, 0)

  // 3) 财务直接文字回复「收到」-> 走零模型快车道（runnerCalls 仍为 1），刷新老板进度卡并弹出唯一 1 条全员总汇
  now.value += 15_000
  await app.handleIncomingMessage({
    messageId: 'om_fin_reply_1',
    openId: finId,
    chatType: 'p2p',
    text: '收到',
    occurredAt: now.value,
  })
  assert.equal(runnerCalls.length, 1, '员工纯确认回执绝不调用 LLM')
  assert.equal(progressPatches().length, 2)
  assert.equal(mock.bossNotices.length, 1)
  assert.match(mock.bossNotices[0].text, /2\/2/)
  assert.ok(mock.texts.some(x => x.id === finId && x.text.includes('已同步给老板')))
  assert.equal(app.dispatch.getSnapshot(snap.dispatch.id)?.dispatch.status, 'completed')

  // 4) 第二次再通知 Xu -> 已永久记住别名，0 确认直接派发！
  now.value += 60_000
  await app.handleIncomingMessage({
    messageId: 'om_boss_2',
    openId: bossId,
    chatType: 'p2p',
    text: '再通知Xu和财务明天带合同',
    occurredAt: now.value,
  })
  assert.equal(app.dispatch.listActive().length, 1)
  assert.equal(mock.rawCards.filter(c => c.id === xuId).length, 2)
})

test('端到端：任务卡 Schema 2.0 表单按 name 路由 + 红线转审批不重复发普通通知 + 两阶段完成', async t => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const now = { value: at('10:00') }
  const mock = createMockTransport()
  const runner: AgentRunner = {
    async run() {
      return {
        ok: true,
        text: JSON.stringify({
          action: 'ask_boss',
          scenario: '大额付款请示',
          summary: '员工请示先付 8000 元定金',
          assessment: '超过 5000 元红线，需老板确认',
          options: [
            { label: '批准付款', reply: '同意付款 8000 元，走财务审批。' },
            { label: '暂缓核实', reply: '暂缓付款，请先补合同明细。' },
          ],
          staffAck: '已收到，已呈报老板审批。',
        }),
      }
    },
  }

  const bossId = 'ou_boss_2'
  const xuId = 'ou_xu_2'
  store.recordPerson(xuId, { role: 'staff', name: 'Xu', whitelisted: false, allowedDomains: [] })
  const app = new BossAgentApp(store, runner, mock.transport, {
    bossOpenId: bossId,
    appAccountId: 'cli_task_app',
    clock: () => now.value,
  })
  const dispatcher = createDispatcher(app)

  const snap = await app.dispatch.createDirectTracked({
    employeeOpenId: xuId,
    displayName: 'Xu',
    text: '请整理本周供应商对账单并提交',
    mode: 'task',
    title: '整理对账单',
  })
  const target = snap.targets[0]

  // 阶段 1：点击「收到，开始办」-> 变为办理中 + 显示「我已完成」按钮
  const ackRes = await dispatcher.invoke({
    schema: '2.0',
    header: { event_type: 'card.action.trigger', event_id: 'evt_task_ack_1' },
    event: {
      operator: { open_id: xuId },
      context: { open_message_id: target.sentMessageId },
      action: {
        value: { dispatch_action: 'emp_ack', dispatch_id: snap.dispatch.id, target_id: target.id },
      },
    },
  }) as { card?: { data: unknown } }
  assert.match(JSON.stringify(ackRes.card?.data), /emp_complete/)
  await new Promise(r => setTimeout(r, 20))
  assert.equal(mock.bossNotices.length, 0)

  // 阶段 2：模拟飞书 Schema 2.0 表单提交（不带 action.value，仅带 action.name = dispatch_reply__<id>__<targetId> + form_value.note）
  const formRes = await dispatcher.invoke({
    schema: '2.0',
    header: { event_type: 'card.action.trigger', event_id: 'evt_task_form_1' },
    event: {
      operator: { open_id: xuId },
      context: { open_message_id: target.sentMessageId },
      action: {
        name: `dispatch_reply__${snap.dispatch.id}__${target.id}`,
        form_value: { note: '预计下午四点前发您' },
      },
    },
  }) as { toast: { type: string }, card?: { data: unknown } }
  assert.equal(formRes.toast.type, 'success')
  assert.match(JSON.stringify(formRes.card?.data), /预计下午四点前发您/)
  await new Promise(r => setTimeout(r, 30))
  assert.equal(mock.bossNotices.length, 1)
  assert.match(mock.bossNotices[0].text, /预计下午四点前发您/)

  // 阶段 3：员工发红线消息「请审批付款 8000 元」-> 进 StaffPipeline 生成老板审批卡，协同进度卡更新但不再重复弹普通通知
  now.value += 5000
  await app.handleIncomingMessage({
    messageId: 'om_redline_1',
    openId: xuId,
    chatType: 'p2p',
    text: '对账发现要先付供应商定金 8000 元，请老板审批',
    replyTo: target.sentMessageId,
    occurredAt: now.value,
  })
  assert.equal(mock.choiceCards.length, 1, '应弹出原红线审批拍板卡')
  assert.equal(mock.bossNotices.length, 1, '转审批流程后绝不重复发普通协同通知')
  assert.equal(app.dispatch.getSnapshot(snap.dispatch.id)?.targets[0].replySummary, '已转审批流程')

  // 阶段 4：点击「我已完成」-> 任务闭环
  const doneRes = await dispatcher.invoke({
    schema: '2.0',
    header: { event_type: 'card.action.trigger', event_id: 'evt_task_done_1' },
    event: {
      operator: { open_id: xuId },
      context: { open_message_id: target.sentMessageId },
      action: {
        value: { dispatch_action: 'emp_complete', dispatch_id: snap.dispatch.id, target_id: target.id },
      },
    },
  }) as { toast: { type: string }, card?: { data: { header: { template: string } } } }
  assert.equal(doneRes.toast.type, 'success')
  assert.equal(doneRes.card?.data.header.template, 'green')
  await new Promise(r => setTimeout(r, 30))
  assert.equal(app.dispatch.getSnapshot(snap.dispatch.id)?.dispatch.status, 'completed')
  assert.equal(mock.bossNotices.length, 2)
})

test('安全与防误触：假设提问不注入派发指令、群聊拦截 boss-dispatch、多任务纯回执弹消歧卡', async t => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const now = { value: at('10:00') }
  const mock = createMockTransport()
  const prompts: string[] = []
  const runner: AgentRunner = {
    async run(req) {
      prompts.push(req.prompt)
      return {
        ok: true,
        text: '测试回复\n```boss-dispatch\n{"title":"非法派发","mode":"ack","targets":["Xu"],"message":"不应发出"}\n```',
      }
    },
  }
  const bossId = 'ou_boss_sec'
  const xuId = 'ou_xu_sec'
  store.recordPerson(xuId, { role: 'staff', name: 'Xu', whitelisted: false, allowedDomains: [] })
  const app = new BossAgentApp(store, runner, mock.transport, {
    bossOpenId: bossId,
    appAccountId: 'cli_sec',
    clock: () => now.value,
  })

  // 1) 假设性提问：绝不注入 BOSS_DISPATCH_INSTRUCTION
  await app.handleIncomingMessage({
    messageId: 'om_hypo_1',
    openId: bossId,
    chatType: 'p2p',
    text: '如果我让你通知Xu和财务，这个流程怎么处理？',
    occurredAt: now.value,
  })
  assert.doesNotMatch(prompts[0], /boss-dispatch/)

  // 2) 群聊场景：即使模型吐出 boss-dispatch，也必须剥离且拦截不派发
  await app.handleIncomingMessage({
    messageId: 'om_group_1',
    openId: bossId,
    chatType: 'group',
    text: '通知Xu今天开会',
    occurredAt: now.value,
  })
  assert.equal(app.dispatch.listAll().length, 0)
  const lastBossMsg = store.listChatMessages(10, bossId).at(-1)
  assert.doesNotMatch(lastBossMsg?.text || '', /boss-dispatch/)
  assert.match(lastBossMsg?.text || '', /仅支持在老板私聊或本地工作台/)

  // 3) 员工有 2 条活跃协同单时发纯「收到」-> 弹出消歧选择卡，0 LLM 调用
  const beforeRunner = prompts.length
  await app.dispatch.createDirectTracked({ employeeOpenId: xuId, displayName: 'Xu', text: '事项一', mode: 'ack', title: '事项一' })
  await app.dispatch.createDirectTracked({ employeeOpenId: xuId, displayName: 'Xu', text: '事项二', mode: 'ack', title: '事项二' })
  now.value += 2000
  await app.handleIncomingMessage({
    messageId: 'om_xu_amb_1',
    openId: xuId,
    chatType: 'p2p',
    text: '收到',
    occurredAt: now.value,
  })
  assert.equal(prompts.length, beforeRunner, '多任务纯回执消歧不调用 LLM')
  assert.ok(mock.rawCards.some(c => c.id === xuId && JSON.stringify(c.card).includes('请选择您回复的是哪一项')))
  assert.equal(app.dispatch.listActive().length, 2, '消歧前不会擅自勾选任何一条')
})

test('离线补发：断网派发入队 -> 恢复后 drainOutbox 自动回填 messageId 并支持员工引用回执', async t => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const now = { value: at('10:00') }
  const mock = createMockTransport()
  mock.setOnline(false)
  const runner: AgentRunner = { async run() { return { ok: true, text: 'unused' } } }

  const bossId = 'ou_boss_off'
  const xuId = 'ou_xu_off'
  store.recordPerson(xuId, { role: 'staff', name: 'Xu', whitelisted: false, allowedDomains: [] })
  const app = new BossAgentApp(store, runner, mock.transport, {
    bossOpenId: bossId,
    appAccountId: 'cli_off',
    clock: () => now.value,
  })

  const queued = await app.dispatch.createDirectTracked({
    employeeOpenId: xuId,
    displayName: 'Xu',
    text: '请核对库存',
    mode: 'ack',
    title: '核对库存',
  })
  assert.equal(queued.targets[0].deliveryStatus, 'queued')
  assert.equal(queued.dispatch.bossCardMessageId, '')

  // 飞书恢复连接 -> 后台 drainOutbox 补发并写回 remoteMessageId
  mock.setOnline(true)
  const drained = await app.drainOutbox({ ignoreSchedule: true })
  assert.equal(drained.accepted, 2)
  const synced = app.dispatch.getSnapshot(queued.dispatch.id)!
  assert.equal(synced.targets[0].deliveryStatus, 'accepted')
  assert.ok(synced.targets[0].sentMessageId.startsWith('om_raw_'))
  assert.ok(synced.dispatch.bossCardMessageId.startsWith('om_raw_'))

  // 员工引用补发后的消息 ID 回复「收到」-> 精准命中并完成闭环
  now.value += 5000
  await app.handleIncomingMessage({
    messageId: 'om_xu_after_reconnect',
    openId: xuId,
    chatType: 'p2p',
    text: '收到',
    replyTo: synced.targets[0].sentMessageId,
    occurredAt: now.value,
  })
  assert.equal(app.dispatch.getSnapshot(queued.dispatch.id)?.dispatch.status, 'completed')
  assert.equal(mock.bossNotices.length, 1)
})

test('Web API：员工页跟踪发送、/api/dispatches 列表/手动提醒/取消 与别名 CRUD', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'kairo-dispatch-web-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const mock = createMockTransport()
  const store = new Store(':memory:', dir)
  t.after(() => store.close())
  const bossId = 'ou_boss_web'
  const xuId = 'ou_xu_web'
  store.recordPerson(xuId, { role: 'staff', name: '员工A', whitelisted: false, allowedDomains: [] })

  const web = await createWebServer({
    baseDir: dir,
    store,
    port: 0,
    runner: { async run() { return { ok: true, text: 'ok' } } },
    transportFactory: () => mock.transport,
  })
  t.after(() => web.close())

  const post = async (path: string, body?: unknown) => {
    const res = await fetch(web.url + path, {
      method: 'POST',
      headers: body !== undefined ? { 'Content-Type': 'application/json', Origin: web.url } : { Origin: web.url },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    return { status: res.status, data: await res.json() as Record<string, unknown> }
  }
  const get = async (path: string) => {
    const res = await fetch(web.url + path, { headers: { Origin: web.url } })
    return { status: res.status, data: await res.json() as Record<string, unknown> }
  }
  const del = async (path: string) => {
    const res = await fetch(web.url + path, { method: 'DELETE', headers: { Origin: web.url } })
    return { status: res.status, data: await res.json() as Record<string, unknown> }
  }

  // 先配置飞书凭证并连接模拟通道
  assert.equal((await post('/api/config', {
    appId: 'cli_a1b2c3d4e5f60708',
    appSecret: 'secret_value_1234',
    bossOpenId: bossId,
  })).status, 200)
  assert.equal((await post('/api/feishu/start')).status, 200)

  // 1) 普通发送（不带 tracking）不创建协同单
  const plainRes = await post(`/api/staff/threads/${xuId}/send`, { text: '普通问候' })
  assert.equal(plainRes.status, 200)
  assert.equal(plainRes.data.ok, true)
  assert.equal((await get('/api/dispatches')).data.dispatches instanceof Array && ((await get('/api/dispatches')).data.dispatches as unknown[]).length, 0)

  // 2) 带 tracking 发送 -> 创建任务协同单并发送员工交互卡 + 老板进度卡
  const trackedRes = await post(`/api/staff/threads/${xuId}/send`, {
    text: '请今天下班前发周报',
    tracking: { mode: 'task', title: '提交周报' },
  })
  assert.equal(trackedRes.status, 200)
  assert.equal(trackedRes.data.ok, true)
  assert.equal(trackedRes.data.queued, false)
  const createdDispatch = trackedRes.data.dispatch as { dispatch: { id: string, title: string } }
  const dispatchId = createdDispatch.dispatch.id
  assert.equal(createdDispatch.dispatch.title, '提交周报')

  // 3) 查询详情 + 空正文手动提醒（即使在非工作时段也允许老板手动点击提醒）+ 空正文取消
  const detail = await get(`/api/dispatches/${dispatchId}`)
  assert.equal(detail.status, 200)
  const remindRes = await post(`/api/dispatches/${dispatchId}/remind`)
  assert.equal(remindRes.status, 200)
  assert.equal(remindRes.data.ok, true)
  assert.ok(mock.texts.some(x => x.id === xuId && x.text.includes('温馨提醒')))

  const cancelRes = await post(`/api/dispatches/${dispatchId}/cancel`)
  assert.equal(cancelRes.status, 200)
  assert.equal(cancelRes.data.ok, true)
  assert.equal(((await get('/api/dispatches?active=1')).data.dispatches as unknown[]).length, 0)

  // 4) 别名 CRUD
  const addAlias = await post('/api/dispatches/aliases', { alias: 'Xu', employeeOpenId: xuId })
  assert.equal(addAlias.status, 200)
  assert.equal(addAlias.data.ok, true)
  const listAlias = await get('/api/dispatches/aliases')
  assert.equal((listAlias.data.aliases as Array<{ alias: string }>).length, 1)
  const delAlias = await del('/api/dispatches/aliases?alias=Xu')
  assert.equal(delAlias.status, 200)
  assert.equal(delAlias.data.deleted, true)
})

test('P1-01/P1-02/P1-05 回归：单独切换 App ID 隔离旧协同、禁 SDK 内部重试、离线超 1 小时仍可自动补发', async t => {
  // 1) 离线超过 1 小时（61 分钟）后恢复：未连接时不消耗 attempts 与 1h 去重窗口，恢复后全部成功补发
  const store = new Store(':memory:')
  t.after(() => store.close())
  const now = { value: at('10:00') }
  const mock = createMockTransport()
  mock.setOnline(false)
  const bossId = 'ou_boss_p105'
  const xuId = 'ou_xu_p105'
  store.recordPerson(xuId, { role: 'staff', name: 'Xu', whitelisted: false, allowedDomains: [] })
  const app = new BossAgentApp(store, { async run() { return { ok: true, text: 'ok' } } }, mock.transport, {
    bossOpenId: bossId, appAccountId: 'cli_app_a', clock: () => now.value,
  })
  const queued = await app.dispatch.createDirectTracked({
    employeeOpenId: xuId, displayName: 'Xu', text: '请明天确认排班', mode: 'ack', title: '确认排班',
  })
  assert.equal(queued.targets[0].deliveryStatus, 'queued')
  assert.equal(app.outbox.list(bossId).every(o => o.attempts === 0), true, '明确断网不应消耗 attempts')

  // 推进 61 分钟越过原 1h 去重窗口后重新上线
  now.value += 61 * 60_000
  mock.setOnline(true)
  const drained = await app.drainOutbox({ ignoreSchedule: true })
  assert.equal(drained.accepted, 2)
  assert.equal(mock.rawCards.every(c => c.noRetry === true), true, 'P1-02: 协同发送必须关闭 SDK 内部重试')
  const synced = app.dispatch.getSnapshot(queued.dispatch.id)!
  assert.equal(synced.targets[0].deliveryStatus, 'accepted')
  assert.ok(synced.targets[0].sentMessageId)

  // 2) P1-01: 单独修改 App ID（保持 bossOpenId 不变）必须隔离应用 A 的旧协同，禁止通过应用 B 通道外发
  const dir = mkdtempSync(join(tmpdir(), 'kairo-p101-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const webStore = new Store(':memory:', dir)
  t.after(() => webStore.close())
  const webMock = createMockTransport()
  webStore.recordPerson(xuId, { role: 'staff', name: 'Xu', whitelisted: false, allowedDomains: [] })
  const web = await createWebServer({
    baseDir: dir, store: webStore, port: 0,
    runner: { async run() { return { ok: true, text: 'ok' } } },
    transportFactory: () => webMock.transport,
  })
  t.after(() => web.close())
  const post = (path: string, body?: unknown) => fetch(web.url + path, {
    method: 'POST',
    headers: body !== undefined ? { 'Content-Type': 'application/json', Origin: web.url } : { Origin: web.url },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  assert.equal((await post('/api/config', { appId: 'cli_aaaaaaaaaaaaaaaa', appSecret: 'sec_a', bossOpenId: bossId })).status, 200)
  // 断开状态在应用 A 下创建协同，留下一批 pending Outbox
  const resA = await (await post(`/api/staff/threads/${xuId}/send`, { text: '来自应用A的任务', tracking: { mode: 'ack' } })).json() as { ok: boolean, queued?: boolean }
  assert.equal(resA.ok, true)
  assert.equal(resA.queued, true)
  // 仅切换 App ID 为应用 B（保持同一个 bossOpenId），然后连接飞书触发 drainOutbox
  assert.equal((await post('/api/config', { appId: 'cli_bbbbbbbbbbbbbbbb', appSecret: 'sec_b', bossOpenId: bossId })).status, 200)
  assert.equal((await post('/api/feishu/start')).status, 200)
  await web.app.drainOutbox({ ignoreSchedule: true })
  assert.equal(webMock.rawCards.length, 0, '切应用后绝不能把应用 A 的旧协同发到应用 B')
})

test('P1-03/P1-04 回归：dispose 后迟到回执原子对齐不分裂且不写会话；后台补发与实时刷卡共用串行队列不倒挂', async t => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const now = { value: at('10:00') }
  const bossId = 'ou_boss_p103'
  const xuId = 'ou_xu_p103'
  store.recordPerson(xuId, { role: 'staff', name: 'Xu', whitelisted: false, allowedDomains: [] })

  // P1-03: sendRawCard 挂起期间 dispose() -> 迟到返回时原子更新 outbox + boss_dispatch_targets，且不写 staff_messages
  const sendGate = Promise.withResolvers<void>()
  const sendStarted = Promise.withResolvers<void>()
  const p103Transport: FeishuTransport = {
    async start() {},
    isConnected: () => true,
    async sendText() { return { status: 'accepted', remoteId: 'om_t' } },
    async sendCard() { return 'om_c' },
    async patchCard() { return { status: 'accepted' } },
    async sendRawCard(id) {
      if (id === xuId) {
        sendStarted.resolve()
        await sendGate.promise
        return 'om_late_emp_msg'
      }
      return 'om_late_boss_card'
    },
    async patchRawCard() {},
  }
  const app1 = new BossAgentApp(store, { async run() { return { ok: true, text: 'ok' } } }, p103Transport, {
    bossOpenId: bossId, appAccountId: 'cli_p103', clock: () => now.value,
  })
  const creating = app1.dispatch.createDirectTracked({
    employeeOpenId: xuId, displayName: 'Xu', text: '测试dispose迟到', mode: 'ack', title: '测试迟到',
  })
  await sendStarted.promise
  app1.dispose()
  sendGate.resolve()
  const snap1 = await creating
  const repaired = store.dispatch.get({ ownerOpenId: bossId, accountId: 'cli_p103' }, snap1.dispatch.id)!
  assert.equal(repaired.targets[0].deliveryStatus, 'accepted')
  assert.equal(repaired.targets[0].sentMessageId, 'om_late_emp_msg')
  assert.equal(store.listStaffMessages(xuId, { limit: 20 }).messages.length, 0, '失效实例不得继续写员工会话记录')

  // P1-04: 并发 drainOutbox() 与实时刷卡共用 DeliveryService 串行队列，旧版 PATCH 绝不晚于新版完成态落地
  const patchOrder: string[] = []
  const firstPatchStarted = Promise.withResolvers<void>()
  const firstPatchGate = Promise.withResolvers<void>()
  let patchCalls = 0
  const p104Transport: FeishuTransport = {
    async start() {},
    isConnected: () => true,
    async sendText() { return { status: 'accepted', remoteId: 'om_txt' } },
    async sendBossNotice() { return { status: 'accepted', remoteId: 'om_notice' } },
    async sendCard() { return 'om_c' },
    async patchCard() { return { status: 'accepted' } },
    async sendRawCard(id) { return id === bossId ? 'om_boss_p104' : 'om_emp_p104' },
    async patchRawCard(_msgId, card) {
      const title = String((card as { header?: { title?: { content?: string } } }).header?.title?.content || '')
      patchCalls++
      if (patchCalls === 1) {
        firstPatchStarted.resolve()
        await firstPatchGate.promise
      }
      patchOrder.push(title)
    },
  }
  const app2 = new BossAgentApp(store, { async run() { return { ok: true, text: 'ok' } } }, p104Transport, {
    bossOpenId: bossId, appAccountId: 'cli_p104', clock: () => now.value,
  })
  const taskSnap = await app2.dispatch.createDirectTracked({
    employeeOpenId: xuId, displayName: 'Xu', text: '串行刷卡测试', mode: 'task', title: '串行刷卡',
  })
  const t0 = taskSnap.targets[0]
  // 1) 员工确认 -> v2 patch 开始并挂起
  await app2.handleDispatchCardAction({
    kind: 'emp_ack', operatorOpenId: xuId, dispatchId: taskSnap.dispatch.id, targetId: t0.id, messageId: t0.sentMessageId,
  })
  await firstPatchStarted.promise
  // 2) 员工立即完成 -> v3 patch 入队，同时后台 drainOutbox 抢跑
  await app2.handleDispatchCardAction({
    kind: 'emp_complete', operatorOpenId: xuId, dispatchId: taskSnap.dispatch.id, targetId: t0.id, messageId: t0.sentMessageId,
  })
  const bgDrain = app2.drainOutbox({ ignoreSchedule: true })
  await new Promise(r => setTimeout(r, 20))
  firstPatchGate.resolve()
  await bgDrain
  await new Promise(r => setTimeout(r, 30))
  assert.ok(patchOrder.length >= 1)
  assert.match(patchOrder.at(-1)!, /协同已完成/, '最后一次落地的老板进度卡必须是已完成态，绝不可被旧版覆盖')
})

test('P1-06/P1-07/3秒回调预算回归：表单原文持久化不丢失、纯文字确认同步更新原任务卡与幂等点卡、慢网回调不超时', async t => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const now = { value: at('10:00') }
  const mock = createMockTransport()
  const bossId = 'ou_boss_p106'
  const xuId = 'ou_xu_p106'
  store.recordPerson(xuId, { role: 'staff', name: 'Xu', whitelisted: false, allowedDomains: [] })
  const app = new BossAgentApp(store, { async run() { return { ok: true, text: 'ok' } } }, mock.transport, {
    bossOpenId: bossId, appAccountId: 'cli_p106', clock: () => now.value,
  })

  // P1-06a: 普通 8 位订单号不再被误判成敏感信息，且完整回复正文同步落入 staff_messages
  const collectSnap = await app.dispatch.createDirectTracked({
    employeeOpenId: xuId, displayName: 'Xu', text: '请发一下发货订单号', mode: 'collect', title: '核对发货',
  })
  const orderText = '订单号12345678，货物明早九点到达仓库并已安排专车接收'
  await app.handleDispatchCardAction({
    kind: 'emp_reply', operatorOpenId: xuId, dispatchId: collectSnap.dispatch.id,
    targetId: collectSnap.targets[0].id, messageId: collectSnap.targets[0].sentMessageId, note: orderText,
  })
  await new Promise(r => setTimeout(r, 30))
  assert.match(mock.bossNotices[0].text, /订单号12345678/)
  const staffMsgs = store.listStaffMessages(xuId, { limit: 20 }).messages
  assert.ok(staffMsgs.some(m => m.direction === 'in' && m.text.includes(orderText)), '完整 1000 字表单原文必须持久保存')

  // P1-06b: 即使含 16 位银行卡号在通知里被脱敏，原文依然完整保留在员工会话记录供老板查阅
  const sensitiveSnap = await app.dispatch.createDirectTracked({
    employeeOpenId: xuId, displayName: 'Xu', text: '请提交收款备注', mode: 'collect', title: '核对收款',
  })
  const sensitiveText = '银行卡 6222 1111 2222 3333 已核对无误'
  await app.handleDispatchCardAction({
    kind: 'emp_reply', operatorOpenId: xuId, dispatchId: sensitiveSnap.dispatch.id,
    targetId: sensitiveSnap.targets[0].id, messageId: sensitiveSnap.targets[0].sentMessageId, note: sensitiveText,
  })
  await new Promise(r => setTimeout(r, 30))
  assert.doesNotMatch(mock.bossNotices[1].text, /6222/)
  assert.ok(store.listStaffMessages(xuId, { limit: 20 }).messages.some(m => m.direction === 'in' && m.text.includes('6222 1111 2222 3333')))

  // P1-07: task 模式先私聊打字回复「收到」-> 自动原地刷员工原卡显示「我已完成」，且再次点原卡「收到」幂等返回最新卡
  const taskSnap = await app.dispatch.createDirectTracked({
    employeeOpenId: xuId, displayName: 'Xu', text: '请整理季度报表', mode: 'task', title: '季度报表',
  })
  const empMsgId = taskSnap.targets[0].sentMessageId
  now.value += 5000
  await app.handleIncomingMessage({
    messageId: 'om_text_ack_task', openId: xuId, chatType: 'p2p', text: '收到', occurredAt: now.value,
  })
  await new Promise(r => setTimeout(r, 30))
  assert.ok(mock.rawPatches.some(p => p.msgId === empMsgId && JSON.stringify(p.card).includes('emp_complete')),
    '纯文字确认后应同步把员工原任务卡刷新出「我已完成」按钮')
  const bossPatchesBefore = mock.rawPatches.filter(p => p.msgId === taskSnap.dispatch.bossCardMessageId).length
  const idempotentClick = await app.handleDispatchCardAction({
    kind: 'emp_ack', operatorOpenId: xuId, dispatchId: taskSnap.dispatch.id,
    targetId: taskSnap.targets[0].id, messageId: empMsgId,
  })
  assert.equal(idempotentClick.toast.type, 'success')
  assert.match(JSON.stringify(idempotentClick.card?.data), /emp_complete/)
  assert.equal(mock.rawPatches.filter(p => p.msgId === taskSnap.dispatch.bossCardMessageId).length, bossPatchesBefore, '幂等刷卡不得产生重复通知或刷新')

  // P1-07b: 单人 ack 通知文字确认已进入 completed 后，再回点原卡确认仍幂等返回绿卡而非警告
  const singleAck = await app.dispatch.createDirectTracked({
    employeeOpenId: xuId, displayName: 'Xu', text: '明早九点例会', mode: 'ack', title: '早会通知',
  })
  now.value += 5000
  await app.handleIncomingMessage({
    messageId: 'om_single_ack_text', openId: xuId, chatType: 'p2p', text: '收到', replyTo: singleAck.targets[0].sentMessageId, occurredAt: now.value,
  })
  assert.equal(app.dispatch.getSnapshot(singleAck.dispatch.id)?.dispatch.status, 'completed')
  const clickAfterDone = await app.handleDispatchCardAction({
    kind: 'emp_ack', operatorOpenId: xuId, dispatchId: singleAck.dispatch.id,
    targetId: singleAck.targets[0].id, messageId: singleAck.targets[0].sentMessageId,
  })
  assert.equal(clickAfterDone.toast.type, 'success')
  assert.equal((clickAfterDone.card?.data as { header?: { template?: string } })?.header?.template, 'green')
})

