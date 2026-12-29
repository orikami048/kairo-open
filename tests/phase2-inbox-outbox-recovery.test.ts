import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createDispatcher } from '../src/feishu.ts'
import type { DeliveryResult, FeishuTransport, Handlers, SendOptions } from '../src/feishu.ts'
import { Inbox } from '../src/inbox.ts'
import { BossAgentApp } from '../src/main.ts'
import { Outbox } from '../src/outbox.ts'
import { Store } from '../src/store.ts'
import type { PendingCard } from '../src/store.ts'
import { createWebServer } from '../src/web.ts'
import { WX_BASE } from '../src/weixin-api.ts'
import type { WxApi, WxMessage } from '../src/weixin-api.ts'

async function until(check: () => unknown) {
  for (let i = 0; i < 150; i++) {
    if (await check()) return
    await delay(20)
  }
  assert.fail('等待超时')
}

test('Inbox 可靠收件：飞书 SDK ACK 返回前已同步落盘，业务中途异常后重放可恢复，完成后重放严格去重', async t => {
  const store = new Store(':memory:')
  t.after(() => store.close())

  const cards: PendingCard[] = []
  let shouldThrow = false
  const transport: FeishuTransport = {
    async start() {},
    async sendText() {
      if (shouldThrow) throw new Error('模拟中途故障')
      return { status: 'accepted' }
    },
    async sendCard(_, card) {
      if (shouldThrow) throw new Error('模拟发卡前故障')
      cards.push(card)
      return 'om_' + card.cardId
    },
    async patchCard() { return { status: 'accepted' } },
  }

  const app = new BossAgentApp(store, {
    async run() {
      return {
        ok: true,
        text: '```staff-decision\n' + JSON.stringify({
          mode: 'ask_boss',
          scenario: '采购审批',
          summary: '申请采购设备',
          options: [{ label: '先核实报价', reply: '请先补充三家比价单。', financeAction: 'none' }],
        }) + '\n```',
      }
    },
  }, transport, { bossOpenId: 'ou_boss' })

  // 1) 真实飞书 EventDispatcher：invoke 返回（即 SDK 发送 ACK）瞬间，raw_events 与 inbox 已同步落盘，绝不等 setImmediate
  const dispatcher = createDispatcher(app)
  await dispatcher.invoke({
    schema: '2.0',
    header: { event_type: 'im.message.receive_v1', event_id: 'evt-1' },
    event: {
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_emp' } },
      message: {
        message_id: 'om_pre_ack_1',
        message_type: 'text',
        chat_type: 'p2p',
        create_time: String(Date.now()),
        content: JSON.stringify({ text: '服务器断线，网络波动异常' }),
      },
    },
  })
  // 在 setImmediate 执行前立刻查库：必须已有 1 条 raw_events + 1 条 inbox
  assert.equal(Number((store.db.prepare('SELECT count(*) c FROM raw_events WHERE event_id=?').get('om_pre_ack_1') as { c: number }).c), 1)
  const persisted = app.inbox.getByExternal('feishu', 'feishu', 'om_pre_ack_1')
  assert.ok(persisted, '飞书返回 ACK 前必须同步落盘 inbox')
  assert.equal(persisted.state, 'received')

  // 等异步处理完成 -> inbox 标记 completed，再重放同一 message_id 严格去重
  await until(() => app.inbox.getByExternal('feishu', 'feishu', 'om_pre_ack_1')?.state === 'completed')
  assert.equal(cards.length, 1)
  await app.handleIncomingMessage({ messageId: 'om_pre_ack_1', openId: 'ou_emp', text: '服务器断线，网络波动异常' })
  assert.equal(cards.length, 1, '已完成的 inbox 事件重放绝不能重复建卡')

  // 2) 业务中途异常（raw_events 已落盘但处理抛错）-> inbox 进入 retry_wait -> 重放可成功恢复，不被 raw_events 永久吞掉
  shouldThrow = true
  await assert.rejects(() => app.handleIncomingMessage({
    messageId: 'om_crash_mid_2', openId: 'ou_emp', text: '客户投诉退款 8000 元，怎么处理？',
  }))
  const failedItem = app.inbox.getByExternal('feishu', 'feishu', 'om_crash_mid_2')!
  assert.equal(failedItem.state, 'retry_wait')
  assert.equal(cards.length, 1)

  // 将 retry_wait 的退避时间推进到期后重放 -> 成功建卡并标记 completed
  shouldThrow = false
  store.db.prepare('UPDATE inbox SET lease_until=? WHERE id=?').run(Date.now() - 1000, failedItem.id)
  await app.handleIncomingMessage({
    messageId: 'om_crash_mid_2', openId: 'ou_emp', text: '客户投诉退款 8000 元，怎么处理？',
  })
  assert.equal(cards.length, 2, '中途异常后的重放必须恢复执行，不能被 raw_events 去重永久跳过')
  assert.equal(app.inbox.getByExternal('feishu', 'feishu', 'om_crash_mid_2')!.state, 'completed')
})

test('Outbox 分段独立投递、稳定 UUID 复用、unknown 不盲目重发、sending 崩溃转 unknown、断线重连自动补发与终态取消旧派发', async t => {
  const store = new Store(':memory:')
  t.after(() => store.close())

  let now = 1_790_000_000_000
  const clock = () => now
  const sendCalls: Array<{ to: string, text: string, uuid?: string }> = []
  let failPart2Once = true
  let nextResult: DeliveryResult | null = null

  const transport: FeishuTransport = {
    async start() {},
    async sendText(to, text, opts?: SendOptions) {
      sendCalls.push({ to, text, uuid: opts?.uuid })
      if (nextResult) {
        const r = nextResult
        nextResult = null
        return r
      }
      if (failPart2Once && text.startsWith('B')) {
        failPart2Once = false
        return { status: 'retryable', reason: '临时抖动' }
      }
      return { status: 'accepted', remoteId: 'om_' + sendCalls.length }
    },
    async sendCard(_, card) { return 'om_' + card.cardId },
    async patchCard() { return { status: 'accepted' } },
  }

  const app = new BossAgentApp(store, { async run() { return { ok: true, text: 'ok' } } }, transport, {
    bossOpenId: 'ou_boss', clock,
  })

  // 1) 超长文本拆为 2 段：第 1 段成功，第 2 段首试失败 -> 补发时只发第 2 段且复用同一 request_uuid，第 1 段绝不重发
  const longText = 'A'.repeat(3500) + 'B'.repeat(200)
  const segs = app.outbox.enqueueTextSegments({
    baseEffectKey: 'decision:c-seg:v1:employee-reply',
    ownerId: 'ou_boss',
    aggregateId: 'c-seg',
    effectType: 'employee_reply',
    provider: 'feishu',
    accountId: 'feishu',
    recipientId: 'ou_emp',
    text: longText,
  })
  assert.equal(segs.length, 2)
  assert.notEqual(segs[0].requestUuid, segs[1].requestUuid)

  await app.deliverOutboxItem(segs[0], true)
  await app.deliverOutboxItem(segs[1], true)
  assert.equal(app.outbox.getById(segs[0].id)!.state, 'accepted')
  assert.equal(app.outbox.getById(segs[1].id)!.state, 'retry_wait')
  assert.equal(sendCalls.length, 2)

  // 推进时间超过 5s 退避 -> drainOutbox 只补发第 2 段，且 UUID 完全一致
  now += 10_000
  const drained = await app.drainOutbox()
  assert.equal(drained.accepted, 1)
  assert.equal(sendCalls.length, 3)
  assert.equal(sendCalls[2].text, 'B'.repeat(200))
  assert.equal(sendCalls[2].uuid, segs[1].requestUuid, '1 小时幂等窗口内重试必须复用原 request_uuid')

  // 2) 请求返回 unknown（回执丢失）-> 状态落为 unknown，drainOutbox 绝不盲目重发
  const unkItem = app.outbox.enqueue({
    effectKey: 'decision:c-unk:v1:employee-reply:part1',
    ownerId: 'ou_boss',
    aggregateId: 'c-unk',
    effectType: 'employee_reply',
    provider: 'feishu',
    accountId: 'feishu',
    recipientId: 'ou_emp',
    payload: { text: '重要回复' },
  }).item
  nextResult = { status: 'unknown', reason: '请求已发出但等待回执超时' }
  await app.deliverOutboxItem(unkItem, true)
  assert.equal(app.outbox.getById(unkItem.id)!.state, 'unknown')
  const countAfterUnknown = sendCalls.length
  now += 60_000
  await app.drainOutbox({ ignoreSchedule: true })
  assert.equal(sendCalls.length, countAfterUnknown, 'unknown 状态外发严禁自动盲目重发')

  // 3) 模拟进程在 sending 状态崩溃：employee_reply 必须转 unknown，幂等 card_patch 可安全回退 pending
  const sendingEmp = app.outbox.enqueue({
    effectKey: 'decision:c-send:v1:employee-reply:part1',
    ownerId: 'ou_boss', aggregateId: 'c-send', effectType: 'employee_reply',
    provider: 'feishu', accountId: 'feishu', recipientId: 'ou_emp', payload: { text: '在途回复' },
  }).item
  const sendingPatch = app.outbox.enqueue({
    effectKey: 'decision:c-send:v1:card-patch',
    ownerId: 'ou_boss', aggregateId: 'c-send', effectType: 'card_patch',
    provider: 'feishu', accountId: 'feishu', recipientId: 'ou_boss', payload: { cardId: 'c-send', messageId: 'om_1' },
  }).item
  app.outbox.beginSend(sendingEmp.id, 30_000, true)
  app.outbox.beginSend(sendingPatch.id, 30_000, true)

  const recovered = app.outbox.recoverCrashedSending('ou_boss')
  assert.equal(recovered.markedUnknown.length, 1)
  assert.equal(app.outbox.getById(sendingEmp.id)!.state, 'unknown')
  assert.equal(recovered.requeuedSafe.length, 1)
  assert.equal(app.outbox.getById(sendingPatch.id)!.state, 'pending')

  // 4) 断线重连自动补发 + 审批单已付时自动取消待补发财务卡（通过完整 Web 服务验证）
  const webStore = new Store(':memory:')
  writeFileSync(join(webStore.baseDir, '.env'),
    'FEISHU_APP_ID=cli_test\nFEISHU_APP_SECRET=sec\nBOSS_OPEN_ID=ou_boss\nFINANCE_OPEN_ID=ou_fin\nFINANCE_NAME=财务小李\nSTAFF_WHITELIST_JSON=[]\nREDLINE_AMOUNT_CNY=5000\n')
  const webSentTexts: Array<{ to: string, text: string }> = []
  const webSentCards: Array<{ to: string, card: PendingCard }> = []
  const webHandlers: Handlers[] = []
  const web = await createWebServer({
    port: 0,
    store: webStore,
    runner: {
      async run() {
        return {
          ok: true,
          text: '```staff-decision\n' + JSON.stringify({
            mode: 'ask_boss', scenario: '差旅报销', summary: '报销 800 元',
            options: [{ label: '同意报销 800 元', reply: '同意报销 800 元。', financeAction: 'approve_payment', authorizedAmountCny: 800 }],
          }) + '\n```',
        }
      },
    },
    transportFactory: () => ({
      async start(h) { webHandlers.push(h) },
      async sendText(to, text) { webSentTexts.push({ to, text }); return { status: 'accepted' } },
      async sendCard(to, card) { webSentCards.push({ to, card }); return 'om_' + card.cardId },
      async patchCard() { return { status: 'accepted' } },
      close() {},
    }),
  })
  t.after(async () => { await web.close(); webStore.close() })

  const api = async (path: string, method = 'GET', body?: unknown) => {
    const r = await fetch(web.url + '/api/' + path, {
      method, headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return r.json()
  }

  await api('feishu/start', 'POST')
  await webHandlers[0].handleIncomingMessage({ messageId: 'm-off-1', openId: 'ou_emp', text: '差旅报销 800 元，请审批' })
  const bossCard = webStore.listOpenCards('ou_boss')[0]

  // 飞书断开时拍板批准 -> 员工回复与财务派发都进入 retry_wait，实际外发 0 次
  await api('feishu/stop', 'POST')
  const textsBefore = webSentTexts.length
  const cardsBefore = webSentCards.length
  await api(`cards/${bossCard.cardId}/act`, 'POST', { choiceIndex: 0 })
  await web.app.waitForIdle()
  assert.equal(webSentTexts.length, textsBefore)
  assert.equal(webSentCards.length, cardsBefore)
  const outboxBefore = await api('outbox')
  assert.equal(outboxBefore.summary.retryWait, 2)

  // 在重连前，老板已线下通知财务付款并把审批单标为 paid -> 原待补发 finance_dispatch 被自动取消，同时新增 paid 通知入队
  const apv = webStore.listFinanceApprovals('ou_boss')[0]
  await api(`finance/approvals/${apv.approvalId}/status`, 'POST', { status: 'paid', voucherNote: '线下已打款', expectedVersion: apv.version })

  // 重连飞书 -> 自动 drainOutbox：绝不补发已取消的财务卡，自动补发员工回复和打款通知，且卡片更新为已补发！
  await api('feishu/start', 'POST')
  assert.equal(webSentCards.filter(c => c.to === 'ou_fin').length, 0, '已付款审批单重连后绝不可补发旧财务卡')
  assert.ok(webSentTexts.some(m => m.to === 'ou_emp' && m.text.includes('同意报销 800 元')), '重连后员工回复应自动补发')
  assert.ok(webSentTexts.some(m => m.to === 'ou_emp' && m.text.includes('财务已打款')), '重连后打款通知应自动补发')
  assert.match(webStore.getCard(bossCard.cardId)!.body, /已补发回复/)
})

test('悬挂 decided 卡片崩溃恢复：claimCard 后立刻崩溃可完整恢复，sending 中断转人工核对绝不重发', async t => {
  const store = new Store(':memory:')
  t.after(() => store.close())

  // 1) 崩溃点 A：claimCard 提交后进程立即死亡，finish() 从未运行
  store.createCard({
    cardId: 'card-stuck-a',
    kind: 'decision_choice',
    targetOpenId: 'ou_boss',
    domain: '财务',
    issueType: '资金审批',
    title: '员工请示 · 差旅报销',
    body: '报销 1200 元',
    options: ['同意报销 1200 元（推荐）', '暂不回复，仅归档'],
    recommendIndex: 0,
    payload: {
      title: '差旅报销',
      summary: '员工报销 1200 元',
      keyPoints: [],
      staffRequest: {
        employeeOpenId: 'ou_emp', employeeName: '小王', displayName: '小王',
        originalText: '差旅报销 1200 元，请审批', scenario: '差旅报销', redline: true,
        options: [
          { label: '同意报销 1200 元', reply: '同意报销 1200 元。', financeAction: 'approve_payment', authorizedAmountCny: 1200 },
          { label: '暂不回复，仅归档', reply: '', noReply: true },
        ],
      },
    },
    state: 'open',
    hopCount: 0,
  })
  assert.equal(store.claimCard('card-stuck-a', 'ou_boss', 0), true)
  assert.equal(store.getCard('card-stuck-a')!.state, 'decided')

  // 2) 崩溃点 B：card-stuck-b 在 sending 员工回复途中崩溃 -> 恢复时必须转人工核对，0 盲目重发
  store.createCard({
    cardId: 'card-stuck-b',
    kind: 'decision_choice',
    targetOpenId: 'ou_boss',
    domain: '销售',
    issueType: '卡点求助',
    title: '员工请示 · 95折',
    body: '老客户95折',
    options: ['同意95折（推荐）'],
    recommendIndex: 0,
    payload: {
      title: '95折',
      summary: '老客户95折',
      keyPoints: [],
      staffRequest: {
        employeeOpenId: 'ou_emp2', employeeName: '小张', displayName: '小张',
        originalText: '老客户95折能批吗？', scenario: '95折', redline: false,
        options: [{ label: '同意95折', reply: '同意95折。' }],
      },
    },
    state: 'open',
    hopCount: 0,
  })
  assert.equal(store.claimCard('card-stuck-b', 'ou_boss', 0), true)
  const preOutbox = new Outbox(store.db)
  const stuckSend = preOutbox.enqueue({
    effectKey: 'decision:card-stuck-b:v1:employee-reply:part1',
    ownerId: 'ou_boss', aggregateId: 'card-stuck-b', effectType: 'employee_reply',
    provider: 'feishu', accountId: 'feishu', recipientId: 'ou_emp2', payload: { text: '同意95折。' },
  }).item
  preOutbox.beginSend(stuckSend.id, 30_000, true)

  // 模拟进程重启，创建新 BossAgentApp 执行 recoverOnStartup()
  const sentTexts: Array<{ to: string, text: string }> = []
  const sentCards: Array<{ to: string, card: PendingCard }> = []
  const recoveredApp = new BossAgentApp(store, { async run() { return { ok: true, text: 'ok' } } }, {
    async start() {},
    async sendText(to, text) { sentTexts.push({ to, text }); return { status: 'accepted' } },
    async sendCard(to, card) { sentCards.push({ to, card }); return 'om_' + card.cardId },
    async patchCard() { return { status: 'accepted' } },
  }, { bossOpenId: 'ou_boss', financeOpenId: 'ou_fin', financeName: '财务小李' })

  const report = await recoveredApp.recoverOnStartup()
  assert.equal(report.recoveredCards, 1, 'card-stuck-a 应自动恢复结算')
  assert.equal(report.manualReviewCards, 1, 'card-stuck-b 因发送中途中断应转人工核对')
  assert.equal(store.getCard('card-stuck-a')!.state, 'done')
  assert.equal(store.listFinanceApprovals('ou_boss').length, 1)
  assert.equal(sentCards.filter(c => c.to === 'ou_fin').length, 1)
  assert.equal(sentTexts.filter(m => m.to === 'ou_emp').length, 1)
  assert.equal(sentTexts.filter(m => m.to === 'ou_emp2').length, 0, 'card-stuck-b 绝不可在发送状态未知时重复回复员工')
  assert.equal(store.getCard('card-stuck-b')!.state, 'closed')
  assert.match(store.getCard('card-stuck-b')!.body, /发送结果未知/)
})

test('微信批次收件与 cursor 原子提交 + 断网 4 小时离线恢复报告与陈旧过期策略', async t => {
  const store = new Store(':memory:')
  t.after(() => store.close())

  // 1) 微信 inbox + cursor 原子事务验证
  const inbox = new Inbox(store.db)
  store.db.exec('CREATE TABLE IF NOT EXISTS wx_links(owner TEXT PRIMARY KEY, secret TEXT, cursor TEXT)')
  store.db.prepare('INSERT INTO wx_links VALUES (?,?,?)').run('ou_boss', 'cipher', 'cursor_0')
  const batchRes = inbox.acceptWeixinBatch('ou_boss', 'kairo_bot', [
    { externalId: 'wx-ext-1', actorId: 'boss_wx', occurredAt: 1_790_000_000_000, payload: { id: 'm1', user: 'boss_wx', text: '#1 1', context: 'c' } },
  ], 'cursor_1')
  assert.equal(batchRes.length, 1)
  assert.equal((store.db.prepare('SELECT cursor FROM wx_links WHERE owner=?').get('ou_boss') as { cursor: string }).cursor, 'cursor_1')
  assert.equal(inbox.getByExternal('weixin', 'kairo_bot', 'wx-ext-1')!.state, 'received')

  // 2) 断网 4 小时恢复：构造 4 小时前 last_alive_at、30 分钟前紧急事件、3 小时前普通消息、15 分钟前自动回复、45 分钟前追问草稿
  const now = 1_790_020_000_000
  const fourHoursAgo = now - 4 * 60 * 60_000
  store.setMeta('last_alive_at', String(fourHoursAgo), fourHoursAgo)

  // 30 分钟前未处理的紧急断线事件
  const urgentInbox = new Inbox(store.db, () => now - 30 * 60_000)
  urgentInbox.accept({
    ownerId: 'ou_boss', provider: 'feishu', accountId: 'feishu', externalId: 'old-urg-1', actorId: 'ou_emp',
    occurredAt: now - 30 * 60_000,
    payload: { messageId: 'old-urg-1', openId: 'ou_emp', text: '服务器断线，网络波动异常' },
  })
  // 3 小时前未处理的普通请示
  const normalInbox = new Inbox(store.db, () => now - 3 * 60 * 60_000)
  normalInbox.accept({
    ownerId: 'ou_boss', provider: 'feishu', accountId: 'feishu', externalId: 'old-norm-1', actorId: 'ou_emp',
    occurredAt: now - 3 * 60 * 60_000,
    payload: { messageId: 'old-norm-1', openId: 'ou_emp', text: '老客户申请95折，能批吗？' },
  })
  // 15 分钟前的待发自动回复（超过 10 分钟 TTL 必须取消）
  const oldOutbox = new Outbox(store.db, () => now - 15 * 60_000)
  const autoItem = oldOutbox.enqueue({
    effectKey: 'auto:stale-1:reply:part1',
    ownerId: 'ou_boss', aggregateId: 'stale-1', effectType: 'auto_reply',
    provider: 'feishu', accountId: 'feishu', recipientId: 'ou_emp',
    payload: { text: '自动回复旧话术' },
  }).item
  // 45 分钟前的员工追问草稿（超过 30 分钟应过期清理）
  store.db.prepare('INSERT INTO staff_intakes VALUES (?,?,?,?,?,?,?)')
    .run('ou_boss', 'ou_emp', '销售', '卡点求助', JSON.stringify(['想打折']), 1, new Date(now - 45 * 60_000).toISOString())

  const sentCards: PendingCard[] = []
  const app = new BossAgentApp(store, { async run() { return { ok: false, text: '' } } }, {
    async start() {},
    async sendText() { return { status: 'accepted' } },
    async sendCard(_, card) { sentCards.push(card); return 'om_' + card.cardId },
    async patchCard() { return { status: 'accepted' } },
  }, { bossOpenId: 'ou_boss', clock: () => now })

  const report = await app.recoverOnStartup({ now: () => now })
  assert.equal(report.hasFindings, true)
  assert.ok(report.offlineMs >= 4 * 60 * 60_000)
  assert.equal(report.staleUrgentCount, 1, '30 分钟前紧急事件仍须高优建卡并标明历史事件')
  assert.equal(report.staleNormalCount, 2, '3 小时前普通飞书与超期微信消息应标 needs_review 而非盲目自动回复')
  assert.equal(report.expiredAutoReplies, 1, '15 分钟前自动回复必须取消')
  assert.equal(report.expiredIntakes, 1, '45 分钟前追问草稿应过期清理')
  assert.equal(app.outbox.getById(autoItem.id)!.state, 'expired')
  assert.equal(app.inbox.getByExternal('feishu', 'feishu', 'old-norm-1')!.state, 'needs_review')
  assert.equal(sentCards.length, 1)
  assert.match(sentCards[0].body, /历史紧急事件/)
  assert.match(report.summaryText, /离线恢复报告/)
  assert.match(report.summaryText, /4 小时/)
})

test('Web Outbox 与恢复接口：GET /api/outbox、手动 retry/resolve 与 POST /api/recovery/run', async t => {
  const store = new Store(':memory:')
  writeFileSync(join(store.baseDir, '.env'),
    'FEISHU_APP_ID=cli_test\nFEISHU_APP_SECRET=sec\nBOSS_OPEN_ID=ou_boss\nSTAFF_WHITELIST_JSON=[]\nREDLINE_AMOUNT_CNY=5000\n')
  const sent: Array<{ to: string, text: string }> = []
  const web = await createWebServer({
    port: 0,
    store,
    runner: { async run() { return { ok: true, text: 'ok' } } },
    transportFactory: () => ({
      async start() {},
      async sendText(to, text) { sent.push({ to, text }); return { status: 'accepted' } },
      async sendCard(_, card) { return 'om_' + card.cardId },
      async patchCard() { return { status: 'accepted' } },
      close() {},
    }),
  })
  t.after(async () => { await web.close(); store.close() })

  const api = async (path: string, method = 'GET', body?: unknown, expected = 200) => {
    const r = await fetch(web.url + '/api/' + path, {
      method, headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    assert.equal(r.status, expected)
    return r.json()
  }

  // 注入 2 条处于 unknown 的外发记录（1 条手动重发、1 条人工标为已确认）
  const itemA = web.app.outbox.enqueue({
    effectKey: 'manual:test:a', ownerId: 'ou_boss', aggregateId: 'agg-a', effectType: 'employee_reply',
    provider: 'feishu', accountId: 'cli_test', recipientId: 'ou_emp', payload: { text: '手动重发测试' },
  }).item
  const claimA = web.app.outbox.beginSend(itemA.id, 30_000, true)!
  web.app.outbox.markUnknown(itemA.id, claimA.leaseToken, '响应丢失')

  const itemB = web.app.outbox.enqueue({
    effectKey: 'manual:test:b', ownerId: 'ou_boss', aggregateId: 'agg-b', effectType: 'employee_reply',
    provider: 'feishu', accountId: 'cli_test', recipientId: 'ou_emp', payload: { text: '人工已核对' },
  }).item
  const claimB = web.app.outbox.beginSend(itemB.id, 30_000, true)!
  web.app.outbox.markUnknown(itemB.id, claimB.leaseToken, '响应丢失')

  const stateBefore = await api('state')
  assert.equal(stateBefore.outboxSummary.unknown, 2)

  // 连上飞书后对 itemA 点手动重试 -> 成功送达；对 itemB 点人工确认 -> 标为 accepted 且不重发
  await api('feishu/start', 'POST')
  const retried = await api(`outbox/${itemA.id}/retry`, 'POST', {})
  assert.equal(retried.ok, true)
  assert.equal(retried.item.state, 'accepted')
  assert.equal(sent.filter(s => s.text === '手动重发测试').length, 1)

  const resolved = await api(`outbox/${itemB.id}/resolve`, 'POST', { note: '已电话确认员工收到' })
  assert.equal(resolved.ok, true)
  assert.equal(resolved.item.state, 'accepted')
  assert.equal(sent.filter(s => s.text === '人工已核对').length, 0)

  const rec = await api('recovery/run', 'POST', {})
  assert.equal(rec.ok, true)
  assert.equal((await api('outbox')).summary.unknown, 0)
})
