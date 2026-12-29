import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { AgentTurnRequest } from '../src/codex.ts'
import type { Handlers } from '../src/feishu.ts'
import { ExternalHeartbeat, maskHeartbeatUrl, validateHeartbeatUrl } from '../src/heartbeat.ts'
import { formatClarifyQuestion } from '../src/brief-policy.ts'
import { Store } from '../src/store.ts'
import type { PendingCard } from '../src/store.ts'
import { createWebServer } from '../src/web.ts'
import { WX_BASE } from '../src/weixin-api.ts'
import type { WxApi, WxMessage } from '../src/weixin-api.ts'

const wxAccount = { user: 'boss_wx_failover', bot: 'kairo_bot_p5', token: 'never-print-wx-token', base: WX_BASE }

const defaults = `FEISHU_APP_ID=cli_test_p5
FEISHU_APP_SECRET=private-feishu-secret-p5
BOSS_OPEN_ID=ou_boss
FINANCE_OPEN_ID=ou_fin
FINANCE_NAME=林财务
STAFF_WHITELIST_JSON=[]
REDLINE_AMOUNT_CNY=5000
`

async function until(check: () => unknown) {
  for (let i = 0; i < 160; i++) {
    if (await check()) return
    await delay(25)
  }
  assert.fail('等待超时')
}

async function setup(
  t: TestContext,
  opts: {
    runnerFn?: (req: AgentTurnRequest) => Promise<{ ok: boolean, text: string }>
    sendCardImpl?: (openId: string, card: PendingCard) => Promise<string>
    env?: string
  } = {},
) {
  const store = new Store(':memory:')
  const base = store.baseDir
  const envPath = join(base, '.env')
  writeFileSync(envPath, opts.env ?? defaults)

  const feishuHandlers: Handlers[] = []
  const feishuTexts: Array<{ openId: string, text: string }> = []
  const feishuCards: Array<{ openId: string, card: PendingCard, messageId: string }> = []
  const feishuPatches: Array<{ id: string, state: string, title: string }> = []

  const wxInbox: WxMessage[] = []
  const wxSent: Array<{ user: string, text: string, context: string }> = []
  let wxSendFail: Error | null = null

  const wxApi: WxApi = {
    async qr() { return { key: 'private-qr-key', content: 'mock-qr' } },
    async poll() { return { status: 'confirmed', account: wxAccount } },
    async updates() { return { cursor: 'c1', messages: wxInbox.splice(0) } },
    async send(a, m, text) {
      assert.equal(a.token, wxAccount.token)
      if (wxSendFail) throw wxSendFail
      wxSent.push({ user: m.user, text, context: m.context })
    },
  }

  let failFeishuSendCardFor: ((openId: string, card: PendingCard) => Error | null) = () => null

  const web = await createWebServer({
    port: 0,
    store,
    weixinApi: wxApi,
    runner: {
      async run(req) {
        if (opts.runnerFn) return opts.runnerFn(req)
        const data = req.contextData as { role?: string, employeeMessage?: string }
        if (data.role === 'staff_request_triage') {
          const msg = String(data.employeeMessage || '')
          if (msg.includes('硬盘') || msg.includes('2000')) {
            return {
              ok: true,
              text: '```staff-decision\n' + JSON.stringify({
                mode: 'ask_boss',
                scenario: '采购硬盘付款',
                summary: '采购服务器硬盘 2000 元，申请付款',
                options: [
                  { label: '同意付款2000元', reply: '同意采购并安排财务打款2000元。', financeAction: 'approve_payment', authorizedAmountCny: 2000 },
                  { label: '暂缓采购', reply: '暂缓采购，先排查旧盘。', financeAction: 'none' },
                ],
              }) + '\n```',
            }
          }
          return {
            ok: true,
            text: '```staff-decision\n' + JSON.stringify({
              mode: 'ask_boss',
              scenario: '常规请示',
              summary: msg.slice(0, 60),
              options: [
                { label: '同意执行', reply: '同意按你的方案立刻执行。', financeAction: 'none' },
                { label: '暂缓核实', reply: '先暂缓执行，等我进一步核实。', financeAction: 'none' },
              ],
            }) + '\n```',
          }
        }
        return { ok: true, text: '收到。' }
      },
    },
    transportFactory: () => ({
      async start(h) { feishuHandlers.push(h) },
      async sendText(openId, text) { feishuTexts.push({ openId, text }) },
      async sendCard(openId, card) {
        if (opts.sendCardImpl) return opts.sendCardImpl(openId, card)
        const err = failFeishuSendCardFor(openId, card)
        if (err) throw err
        const msgId = 'om_' + card.cardId + '_' + (feishuCards.length + 1)
        feishuCards.push({ openId, card, messageId: msgId })
        return msgId
      },
      async patchCard(id, card) { feishuPatches.push({ id, state: card.state, title: card.title }) },
      close() {},
    }),
  })
  t.after(async () => {
    await web.close()
    store.close()
  })

  async function api(path: string, method = 'GET', body?: unknown, expected = 200) {
    const res = await fetch(web.url + '/api/' + path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const raw = await res.text()
    assert.doesNotMatch(raw, /never-print-wx-token|private-qr-key|private-feishu-secret-p5/)
    assert.equal(res.status, expected, path + ' ' + raw)
    return JSON.parse(raw)
  }

  async function connectWeixin() {
    await api('weixin/login', 'POST', { engine: 'default' })
    await until(async () => (await api('weixin')).status === 'connected')
  }

  return {
    web, store, base, envPath, api, connectWeixin,
    feishuHandlers, feishuTexts, feishuCards, feishuPatches,
    wxInbox, wxSent, wxApi,
    setFeishuCardFailure(fn: (openId: string, card: PendingCard) => Error | null) { failFeishuSendCardFor = fn },
    setWxSendFailure(err: Error | null) { wxSendFail = err },
  }
}

test('Phase 5: 飞书单通道审批边界：紧急红线卡、普通卡与财务付款卡失败均不转微信，保留本地待拍板与补发队列', async t => {
  const ctx = await setup(t)
  const { api, web, store, feishuHandlers, feishuCards, feishuTexts, wxSent } = ctx

  await api('feishu/start', 'POST')
  await ctx.connectWeixin()
  const wxBefore = wxSent.length

  // 1) 模拟飞书卡片发送接口 503 故障：紧急事件保留本地待拍板、员工收到诚实回执，绝不转移到微信
  ctx.setFeishuCardFailure(() => new Error('Feishu API 503'))
  await feishuHandlers[0].handleIncomingMessage({
    messageId: 'urg-fo-1',
    openId: 'ou_emp1',
    text: '线上服务器断线，网络波动异常，业务全部打不开！',
  })

  assert.equal(feishuCards.length, 0, '飞书发送失败，不应计入飞书成功卡片')
  assert.equal(wxSent.length, wxBefore, '微信不处理业务，紧急红线卡也绝不转发到微信')
  assert.match(feishuTexts.filter(m => m.openId === 'ou_emp1').at(-1)!.text, /手机推送暂未送达/)

  const openCards = store.listOpenCards('ou_boss')
  assert.equal(openCards.length, 1)
  const urgentCardId = openCards[0].cardId
  const deliveries = store.listCardDeliveries(urgentCardId)
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].provider, 'feishu')
  assert.equal(deliveries[0].deliveryState, 'failed')
  assert.equal(deliveries[0].isFailover, false)

  // 老板在桌面「待拍板」拍板仍可正常结单并回传员工飞书
  const empBeforeApprove = feishuTexts.filter(m => m.openId === 'ou_emp1').length
  const webAct = await api(`cards/${urgentCardId}/act`, 'POST', { choiceIndex: 0 })
  assert.equal(webAct.ok, true)
  await web.app.waitForIdle()
  assert.equal(store.getCard(urgentCardId)?.state, 'done')
  assert.equal(feishuTexts.filter(m => m.openId === 'ou_emp1').length, empBeforeApprove + 1)
  assert.equal(wxSent.length, wxBefore)

  // 2) 非紧急普通请示在飞书发送失败时绝不转移到微信
  await feishuHandlers[0].handleIncomingMessage({
    messageId: 'norm-no-fo-1',
    openId: 'ou_emp2',
    text: '老客户王总想延迟一天发货，可以吗？',
  })
  assert.equal(wxSent.length, wxBefore, '普通非红线决策卡不得发送到微信')
  assert.match(feishuTexts.filter(m => m.openId === 'ou_emp2').at(-1)!.text, /手机推送暂未送达/)

  // 3) 财务付款执行卡严格单通道绑定财务飞书，失败时进入持久化补发队列
  ctx.setFeishuCardFailure((openId) => openId === 'ou_fin' ? new Error('Finance Feishu 503') : null)
  await feishuHandlers[0].handleIncomingMessage({
    messageId: 'fin-req-1',
    openId: 'ou_emp3',
    text: '购买服务器硬盘 2000 元，请批付款',
  })
  const bossFinCard = feishuCards.at(-1)!
  const actRes = feishuHandlers[0].handleCardAction({
    cardId: bossFinCard.card.cardId,
    operatorOpenId: 'ou_boss',
    choiceIndex: 0,
    messageId: bossFinCard.messageId,
  })
  assert.equal(actRes.toast.type, 'success')
  await web.app.waitForIdle()

  assert.equal(wxSent.length, wxBefore, '财务付款执行卡绝不能发送到微信')
  const approvals = store.listFinanceApprovals('ou_boss')
  assert.equal(approvals.length, 1)
  const finCardId = approvals[0].financeCardId!
  const finDeliveries = store.listCardDeliveries(finCardId)
  assert.equal(finDeliveries.length, 1)
  assert.equal(finDeliveries[0].provider, 'feishu')
  assert.equal(finDeliveries[0].deliveryState, 'failed')
  assert.equal(finDeliveries[0].isFailover, false)
  assert.ok(web.app.outbox.list('ou_boss').some(item => item.effectType === 'finance_dispatch'))
})

test('Phase 5: 飞书与桌面端并发/连续拍板严格唯一生效、结单同步且飞书重连后补刷卡片状态', async t => {
  const ctx = await setup(t)
  const { api, web, store, feishuHandlers, feishuCards, feishuPatches, feishuTexts, wxSent } = ctx

  await api('feishu/start', 'POST')
  await ctx.connectWeixin()

  // 场景 A：飞书先拍板，桌面端后到 -> 仅生效一次，员工只收到一次回复，飞书卡片同步结单
  await feishuHandlers[0].handleIncomingMessage({
    messageId: 'dual-a-1',
    openId: 'ou_emp_a',
    text: '核心服务器断线，请示立即重启或切换备机',
  })
  const cardA = feishuCards.at(-1)!
  const delivResp = await api(`cards/${cardA.card.cardId}/deliveries`)
  assert.equal(delivResp.deliveries.length, 1)
  assert.equal(delivResp.deliveries[0].provider, 'feishu')

  const empABefore = feishuTexts.filter(m => m.openId === 'ou_emp_a').length
  const fsWin = feishuHandlers[0].handleCardAction({
    cardId: cardA.card.cardId,
    operatorOpenId: 'ou_boss',
    choiceIndex: 0,
    messageId: cardA.messageId,
  })
  assert.equal(fsWin.toast.type, 'success')

  const webLose = await api(`cards/${cardA.card.cardId}/act`, 'POST', { choiceIndex: 1 })
  assert.equal(webLose.ok, false)
  await web.app.waitForIdle()

  const empAReplies = feishuTexts.filter(m => m.openId === 'ou_emp_a').slice(empABefore)
  assert.equal(empAReplies.length, 1, '飞书与桌面端并发拍板只能回传员工一次')
  assert.ok(feishuPatches.some(p => p.id === cardA.messageId && p.state === 'done'), '飞书卡片应更新为已完成')
  assert.equal(store.listCardDeliveries(cardA.card.cardId).find(d => d.provider === 'feishu')?.deliveryState, 'synced')

  // 场景 B：桌面端先拍板，飞书后到 -> 桌面端胜出，飞书被拒且飞书卡片同步结单
  await feishuHandlers[0].handleIncomingMessage({
    messageId: 'dual-b-1',
    openId: 'ou_emp_b',
    text: '支付网关网络波动异常，请示切换备用线路',
  })
  const cardB = feishuCards.at(-1)!
  const webWin = await api(`cards/${cardB.card.cardId}/act`, 'POST', { choiceIndex: 0 })
  assert.equal(webWin.ok, true)
  const fsLose = feishuHandlers[0].handleCardAction({
    cardId: cardB.card.cardId,
    operatorOpenId: 'ou_boss',
    choiceIndex: 1,
    messageId: cardB.messageId,
  })
  assert.notEqual(fsLose.toast.type, 'success')
  assert.match(fsLose.toast.content, /已处理/)
  await web.app.waitForIdle()
  assert.ok(feishuPatches.some(p => p.id === cardB.messageId && p.state === 'done'), '桌面拍板后飞书卡片也必须同步结单')
  assert.equal(store.listCardDeliveries(cardB.card.cardId).find(d => d.provider === 'feishu')?.deliveryState, 'synced')

  // 场景 C：飞书离线时桌面端拍板 -> card_patch 进入 outbox，飞书重连后自动补刷卡片为 synced
  await feishuHandlers[0].handleIncomingMessage({
    messageId: 'dual-c-1',
    openId: 'ou_emp_c',
    text: '仓库数据库掉线，请示立刻切只读模式',
  })
  const cardC = feishuCards.at(-1)!
  await api('feishu/stop', 'POST')
  const webOfflineAct = await api(`cards/${cardC.card.cardId}/act`, 'POST', { choiceIndex: 0 })
  assert.equal(webOfflineAct.ok, true)
  await web.app.waitForIdle()
  assert.equal(store.listCardDeliveries(cardC.card.cardId).find(d => d.provider === 'feishu')?.deliveryState, 'delivered')

  await api('feishu/start', 'POST')
  await until(() => store.listCardDeliveries(cardC.card.cardId).find(d => d.provider === 'feishu')?.deliveryState === 'synced')
  assert.ok(feishuPatches.some(p => p.id === cardC.messageId && p.state === 'done'))
  assert.equal(wxSent.length, 0, '全程微信零业务推送')
})

test('Phase 5: 可选匿名外部心跳校验、零业务数据泄露、路径脱敏、周期上报与重启持久化', async t => {
  // 单元测试：URL 校验与路径脱敏
  assert.equal(validateHeartbeatUrl(''), '')
  assert.equal(validateHeartbeatUrl('https://hc-ping.com/abc-secret-123'), 'https://hc-ping.com/abc-secret-123')
  assert.equal(maskHeartbeatUrl('https://hc-ping.com/abc-secret-123'), 'https://hc-ping.com/...')
  assert.throws(() => validateHeartbeatUrl('http://example.com/ping'))
  assert.throws(() => validateHeartbeatUrl('https://user:pass@hc-ping.com/ping'))
  assert.throws(() => validateHeartbeatUrl('ftp://hc-ping.com/ping'))

  // 启动本地真实 HTTP 接收器，验证真实线上发包与零业务数据原则
  const received: Array<{ method: string, url: string, body: string }> = []
  let probeStatus = 200
  const probeServer = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      received.push({
        method: req.method || '',
        url: req.url || '',
        body: Buffer.concat(chunks).toString('utf8'),
      })
      res.writeHead(probeStatus, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: probeStatus < 400 }))
    })
  })
  await new Promise<void>(resolve => probeServer.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>(resolve => probeServer.close(() => resolve())))
  const addr = probeServer.address()
  assert.ok(addr && typeof addr !== 'string')
  const secretToken = 'super-secret-probe-token-999'
  const probeUrl = `http://127.0.0.1:${addr.port}/ping/${secretToken}`

  // 验证 ExternalHeartbeat 周期定时器与失败恢复
  const unitStore = new Store(':memory:')
  t.after(() => unitStore.close())
  const hb = new ExternalHeartbeat({ store: unitStore, timeoutMs: 2000 })
  t.after(() => hb.stop())
  hb.configure(probeUrl, 30, 40)
  await until(() => received.length >= 2)
  hb.stop()
  assert.equal(hb.status().consecutiveFailures, 0)
  assert.ok(hb.status().lastOkAt !== null)

  probeStatus = 500
  const failRes = await hb.pingNow()
  assert.equal(failRes.ok, false)
  assert.equal(hb.status().consecutiveFailures, 1)
  assert.doesNotMatch(hb.status().lastError, new RegExp(secretToken))
  probeStatus = 200

  // 集成测试：通过 Web API 配置、脱敏、手动探活、重启保留与清空关闭
  received.length = 0
  const ctx = await setup(t)
  const { api, web, base, envPath } = ctx

  const initialHealth = await api('health')
  assert.equal(initialHealth.externalHeartbeat.configured, false)
  const unconfiguredPing = await api('heartbeat/test', 'POST', {})
  assert.equal(unconfiguredPing.ok, false)
  assert.equal(unconfiguredPing.configured, false)

  // 拒绝非法地址与越界间隔
  await api('config', 'POST', { heartbeatUrl: 'http://external.example.com/ping' }, 400)
  await api('config', 'POST', { heartbeatUrl: 'https://user:pass@hc-ping.com/x' }, 400)
  await api('config', 'POST', { heartbeatIntervalSec: 10 }, 400)

  // 保存合法心跳地址与间隔
  await api('config', 'POST', { heartbeatUrl: probeUrl, heartbeatIntervalSec: 45 })
  assert.match(readFileSync(envPath, 'utf8'), /HEARTBEAT_URL=/)
  assert.match(readFileSync(envPath, 'utf8'), /HEARTBEAT_INTERVAL_SEC=45/)

  // state 与 health 绝不泄露敏感路径 Token
  const rawState = await (await fetch(web.url + '/api/state')).text()
  const rawHealth = await (await fetch(web.url + '/api/health')).text()
  assert.doesNotMatch(rawState, new RegExp(secretToken))
  assert.doesNotMatch(rawHealth, new RegExp(secretToken))
  const parsedState = JSON.parse(rawState)
  const parsedHealth = JSON.parse(rawHealth)
  assert.equal(parsedState.config.hasHeartbeatUrl, true)
  assert.equal(parsedState.config.heartbeatTarget, `http://127.0.0.1:${addr.port}/...`)
  assert.equal(parsedState.config.heartbeatIntervalSec, 45)
  assert.equal(parsedHealth.externalHeartbeat.configured, true)
  assert.equal(parsedHealth.externalHeartbeat.enabled, true)
  assert.match(parsedHealth.externalHeartbeat.instanceId, /^kairo-[a-f0-9]{16}$/)
  const firstInstanceId = parsedHealth.externalHeartbeat.instanceId

  // 浏览器同源无正文 POST 测试外部心跳
  const testRes = await fetch(web.url + '/api/heartbeat/test', {
    method: 'POST',
    headers: { 'Sec-Fetch-Site': 'same-origin' },
  })
  assert.equal(testRes.status, 200)
  const pingJson = await testRes.json()
  assert.equal(pingJson.ok, true)
  assert.equal(pingJson.status, 200)

  assert.equal(received.length, 1)
  assert.equal(received[0].method, 'POST')
  assert.equal(received[0].url, `/ping/${secretToken}`)
  const payload = JSON.parse(received[0].body)
  assert.deepEqual(Object.keys(payload).sort(), ['alive', 'instance', 'ts'])
  assert.equal(payload.alive, true)
  assert.equal(payload.instance, firstInstanceId)
  assert.equal(typeof payload.ts, 'number')
  assert.doesNotMatch(received[0].body, /ou_boss|ou_fin|cli_test|private-feishu-secret|林财务/)

  // 重启后保留 HEARTBEAT_URL 与 HEARTBEAT_INTERVAL_SEC，并保留持久化 instance_id
  const persistedDbStore = new Store(join(base, 'data', 'boss-agent.db'), base)
  persistedDbStore.setMeta('instance_id', firstInstanceId)
  persistedDbStore.close()
  await web.close()

  const restarted = await createWebServer({ baseDir: base, port: 0, weixinApi: ctx.wxApi })
  try {
    const h2 = await (await fetch(restarted.url + '/api/health')).json()
    assert.equal(h2.externalHeartbeat.configured, true)
    assert.equal(h2.externalHeartbeat.intervalSec, 45)
    assert.equal(h2.externalHeartbeat.instanceId, firstInstanceId)
    assert.equal(h2.externalHeartbeat.target, `http://127.0.0.1:${addr.port}/...`)

    // 传空字符串即可关闭外部心跳
    const disableRes = await fetch(restarted.url + '/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ heartbeatUrl: '' }),
    })
    assert.equal(disableRes.status, 200)
    const h3 = await (await fetch(restarted.url + '/api/health')).json()
    assert.equal(h3.externalHeartbeat.configured, false)
    assert.equal(h3.externalHeartbeat.enabled, false)
  } finally {
    await restarted.close()
  }
})

test('员工姓名自动拉取、历史汇报回填、手动改名与后续消息不覆盖', async t => {
  const store = new Store(':memory:')
  const base = store.baseDir
  writeFileSync(join(base, '.env'), defaults)

  const feishuHandlers: Handlers[] = []
  const remoteNames: Record<string, string | undefined> = {
    ou_emp_hist: '陈历史',
    ou_emp_live: '赵新来',
    ou_emp_noscope: undefined,
  }

  // 预先写入一条旧的未解析 open_id 汇报，验证飞书连接后自动回填
  store.saveTask({
    id: 'hist-1',
    parentId: null,
    domain: '销售',
    issueType: '进度汇报',
    risk: 'normal',
    ownerOpenId: 'ou_emp_hist',
    ownerName: 'ou_emp_hist',
    stateCard: '销售 · 进度汇报 · ou_emp_hist\n旧汇报内容\nin_progress · 证据 0 项',
    latestReport: '旧汇报内容',
    evidenceLinks: [],
    verifyStatus: 'in_progress',
  })

  const web = await createWebServer({
    port: 0,
    store,
    runner: { async run() { return { ok: true, text: '收到' } } },
    transportFactory: () => ({
      async start(h) { feishuHandlers.push(h) },
      async sendText() {},
      async sendCard(_, card) { return 'om_' + card.cardId },
      async patchCard() {},
      async getUserName(openId) { return remoteNames[openId] },
      close() {},
    }),
  })
  t.after(async () => {
    await web.close()
    store.close()
  })

  async function api(path: string, method = 'GET', body?: unknown, expected = 200) {
    const res = await fetch(web.url + '/api/' + path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    assert.equal(res.status, expected)
    return res.json()
  }

  // 1) 飞书启动连接后，自动通过通讯录 API 回填历史未命名员工
  await api('feishu/start', 'POST')
  await until(() => store.listTasks().find(x => x.id === 'hist-1')?.ownerName === '陈历史')

  // 2) 新员工发消息时自动拉取姓名并保存
  await feishuHandlers[0].handleIncomingMessage({
    messageId: 'live-1',
    openId: 'ou_emp_live',
    text: '今日回款进度汇报，已完成首期对账 https://example.org/doc',
  })
  assert.equal(store.listTasks().find(x => x.ownerOpenId === 'ou_emp_live')?.ownerName, '赵新来')

  // 3) 无通讯录权限的员工先记 openId，老板通过 PATCH /api/people/:openId 备注姓名后立即回填且后续消息不被覆盖
  await feishuHandlers[0].handleIncomingMessage({
    messageId: 'noscope-1',
    openId: 'ou_emp_noscope',
    text: '客户合同已发出，正在跟进签回',
  })
  assert.equal(store.listTasks().find(x => x.ownerOpenId === 'ou_emp_noscope')?.ownerName, 'ou_emp_noscope')

  const renamed = await api('people/ou_emp_noscope', 'PATCH', { name: '周销售' })
  assert.equal(renamed.ok, true)
  assert.equal(store.listTasks().find(x => x.ownerOpenId === 'ou_emp_noscope')?.ownerName, '周销售')

  // 该员工再次发消息，仍保留老板备注的「周销售」，绝不被 raw openId 覆盖回去
  await feishuHandlers[0].handleIncomingMessage({
    messageId: 'noscope-2',
    openId: 'ou_emp_noscope',
    text: '客户已签回合同，准备发货',
  })
  const rows = store.listTasks().filter(x => x.ownerOpenId === 'ou_emp_noscope')
  assert.equal(rows.length, 2)
  assert.ok(rows.every(r => r.ownerName === '周销售'))
})

test('员工微信式会话聚合、双向对话记录、关键词检索与游标分页', async t => {
  const ctx = await setup(t)
  const { api, web, store, feishuHandlers, feishuCards } = ctx
  await api('feishu/start', 'POST')

  // 员工 A 发送 1 条请示并由老板拍板 -> 应同时记录员工入站消息、Kairo 回执与老板拍板回复
  await feishuHandlers[0].handleIncomingMessage({
    messageId: 'chat-a-1',
    openId: 'ou_emp_a',
    text: '采购服务器硬盘 2000 元，请批付款',
  })
  const cardA = feishuCards.at(-1)!
  feishuHandlers[0].handleCardAction({
    cardId: cardA.card.cardId,
    operatorOpenId: 'ou_boss',
    choiceIndex: 0,
    messageId: cardA.messageId,
  })
  await web.app.waitForIdle()

  // 给员工 A 追加 6 条历史汇报以验证游标分页（limit=3 连续翻页不漏不重）
  for (let i = 1; i <= 6; i++) {
    store.addStaffMessage({
      id: `bulk-a-${i}`,
      employeeOpenId: 'ou_emp_a',
      direction: 'in',
      kind: 'report',
      domain: '交付',
      issueType: '进度汇报',
      verifyStatus: 'in_progress',
      text: `交付进度第 ${i} 条更新`,
    })
  }
  // 员工 B 发 1 条消息，验证按员工聚合为 2 个独立会话而不是混成平铺列表
  await feishuHandlers[0].handleIncomingMessage({
    messageId: 'chat-b-1',
    openId: 'ou_emp_b',
    text: '今日回款已核对完毕 https://example.org/receipt',
  })
  await api('people/ou_emp_a', 'PATCH', { name: '张三' })
  await api('people/ou_emp_b', 'PATCH', { name: '李四' })

  const threadsRes = await api('staff/threads')
  assert.equal(threadsRes.threads.length, 2)
  const threadA = threadsRes.threads.find((x: { employeeOpenId: string }) => x.employeeOpenId === 'ou_emp_a')
  const threadB = threadsRes.threads.find((x: { employeeOpenId: string }) => x.employeeOpenId === 'ou_emp_b')
  assert.equal(threadA.name, '张三')
  assert.equal(threadB.name, '李四')
  assert.ok(threadA.messageCount >= 9, '应包含员工消息 + 回执 + 老板拍板回复 + 6条批量消息')

  // 关键词搜索跨历史定位员工
  const searchRes = await api('staff/threads?q=' + encodeURIComponent('硬盘'))
  assert.equal(searchRes.threads.length, 1)
  assert.equal(searchRes.threads[0].employeeOpenId, 'ou_emp_a')

  // 游标分页翻页：每次 3 条，直到 hasMore === false，验证总数一致、顺序严格递增且无重复
  const collected: Array<{ rowId: number, id: string, direction: string, kind: string }> = []
  let before: number | null = null
  let pages = 0
  while (pages < 10) {
    pages++
    const q = before ? `?limit=3&before=${before}` : '?limit=3'
    const page = await api('staff/threads/ou_emp_a' + q)
    assert.equal(page.name, '张三')
    // 单页内部按时间升序排列（旧 -> 新）
    for (let i = 1; i < page.messages.length; i++) {
      assert.ok(page.messages[i].rowId > page.messages[i - 1].rowId)
    }
    collected.unshift(...page.messages)
    if (!page.hasMore) break
    assert.ok(page.nextBefore && page.nextBefore === page.messages[0].rowId)
    before = page.nextBefore
  }
  assert.equal(collected.length, threadA.messageCount)
  assert.equal(new Set(collected.map(m => m.id)).size, collected.length, '分页不能出现重复消息')
  assert.ok(collected.some(m => m.direction === 'out' && m.kind === 'boss_reply'), '应记录老板拍板回复气泡')
  assert.ok(collected.some(m => m.direction === 'in'), '应记录员工入站消息气泡')
})

test('系统级老板极简阅读规范：换任意啰嗦 Agent 均触发代码级硬截断、保留风控与资金授权边界且仅推飞书', async t => {
  // 模拟一个不听提示词、极其啰嗦的底层 Agent（输出 200+ 字摘要、30 字选项名、5 个选项）
  const verboseSummary = '员工A在今天下午三点零六分通过飞书私聊窗口向系统反馈，称其办公使用的戴尔A7390笔记本电脑固态硬盘疑似出现损坏故障，希望公司能批准采购一块全新的海力士P41固态硬盘进行更换，员工目前口头给出的报价高达9999元人民币，显著高于常规市场零售价格，而且目前尚未提供具体的硬盘容量规格、专业故障检测报告以及多家供应商比价明细单，因此参谋团队强烈建议老板先不要批准采购或打款，应先让IT人员排查检测。'
  const ctx = await setup(t, {
    runnerFn: async (req) => {
      // 验证跨引擎系统级极简提示词规范已自动注入给底层 Agent
      assert.match(req.prompt, /系统级老板拍板极简规范/)
      return {
        ok: true,
        text: '```staff-decision\n' + JSON.stringify({
          mode: 'ask_boss',
          scenario: '办公电脑固态硬盘异常高价更换采购审批流程请示',
          summary: verboseSummary,
          options: [
            {
              label: '先安排技术排查故障并核实市场真实报价暂不采购',
              reply: '先安排故障检测，确认是否确需更换，并核实硬盘容量及市场报价，暂不采购或付款。',
              financeAction: 'approve_investigation',
            },
            {
              label: '同意按员工所报九千九百九十九元进行采购更换',
              reply: '同意按9999元采购海力士P41固态硬盘用于更换，付款另行申请。',
              financeAction: 'approve_purchase',
            },
            {
              label: '暂缓本次审批并要求补充详细资料与比价清单',
              reply: '请补充硬盘容量、故障检测结果、供应商报价明细。',
              financeAction: 'none',
            },
            {
              label: '第4个超出上限的选项应被系统裁剪掉',
              reply: '不应出现',
              financeAction: 'none',
            },
          ],
        }) + '\n```',
      }
    },
  })
  const { api, web, store, feishuHandlers, feishuCards, wxSent } = ctx
  await api('feishu/start', 'POST')
  await api('config', 'POST', { feishuEngine: 'agy' })
  await ctx.connectWeixin()

  await feishuHandlers[0].handleIncomingMessage({
    messageId: 'verbose-1',
    openId: 'ou_emp_v',
    text: '电脑A7390得换一块2TB固态硬盘海力士P41，已核实报价9999元请审批',
  })

  assert.equal(feishuCards.length, 1)
  assert.equal(wxSent.length, 0, '业务决策卡仅发飞书，绝不发微信')
  const card = feishuCards[0].card
  // 1) 关键风控、资金授权边界全部保留
  assert.match(card.body, /风控（禁自动）/)
  assert.match(card.body, /仅批排查，无付款授权/)
  assert.match(card.body, /仅批采购，无付款授权/)
  // 2) 第 4 个多余核心选项被硬裁剪（保留 3 核心 + 1 归档 = 4 项），摘要硬截断
  const openCard = store.listOpenCards('ou_boss')[0]
  assert.equal(openCard.options.length, 4)
  assert.ok(openCard.payload.summary.length <= 75, '摘要必须硬截断在 75 字以内')
  assert.ok((openCard.payload.staffRequest?.scenario.length ?? 0) <= 12, '场景短标题必须硬截断在 12 字以内')
  await web.app.waitForIdle()
})

test('AI 自主追问与汇报：缺项先聊清，补全后呈报老板飞书并保留风险初审（微信零业务干预）', async t => {
  const seen: Array<{ text: string, autoForbidden: boolean, turnCount: number }> = []
  const ctx = await setup(t, {
    runnerFn: async (req) => {
      if (req.chatOnly && !(req.contextData as { role?: string }).role) {
        return { ok: true, text: '微信仅用于日常聊天，审批请在飞书处理。' }
      }
      assert.match(req.prompt, /系统运行契约与安全边界/)
      const data = req.contextData as { employeeMessage: string, autoForbidden: boolean, turnCount: number }
      seen.push({ text: data.employeeMessage, autoForbidden: data.autoForbidden, turnCount: data.turnCount })
      if (data.employeeMessage === '在吗，我想审批，电脑硬盘坏了') {
        return {
          ok: true,
          text: '```staff-decision\n' + JSON.stringify({
            action: 'reply',
            topic: '更换硬盘',
            reply: '好的，请说一下大概需要几TB、什么型号以及预算大概多少？',
          }) + '\n```',
        }
      }
      return {
        ok: true,
        text: '```staff-decision\n' + JSON.stringify({
          action: 'ask_boss',
          scenario: '更换固态硬盘',
          summary: '员工A为电脑A7390申请换海力士P41固态硬盘，报价9999元',
          assessment: '未说明容量，建议采购前核实报价明细',
          options: [
            { label: '同意采购', reply: '同意采购海力士P41，付款另行申请。', financeAction: 'approve_purchase' },
            { label: '先补报价单', reply: '请补发京东/供应商报价截图再批。', financeAction: 'none' },
          ],
        }) + '\n```',
      }
    },
  })
  const { api, web, store, feishuHandlers, feishuCards, feishuTexts, wxInbox, wxSent } = ctx
  await api('feishu/start', 'POST')
  await ctx.connectWeixin()

  // 第 1 轮：仅说硬盘坏了 -> AI 自主追问容量与预算，不打扰老板
  await feishuHandlers[0].handleIncomingMessage({ messageId: 'p41-1', openId: 'ou_emp_p41', text: '在吗，我想审批，电脑硬盘坏了' })
  assert.equal(feishuCards.length, 0)
  assert.equal(seen.length, 1)
  assert.match(feishuTexts.at(-1)!.text, /几TB/)

  await feishuHandlers[0].handleIncomingMessage({ messageId: 'p41-2', openId: 'ou_emp_p41', text: '电脑A7390得换海力士P41固态硬盘 9999元' })
  assert.match(feishuTexts.at(-1)!.text, /转给老板/)
  assert.doesNotMatch(feishuTexts.at(-1)!.text, /几TB|核对/)
  assert.equal(seen.length, 2)
  assert.equal(seen[1].autoForbidden, true)
  assert.equal(seen[1].turnCount, 3)
  assert.equal(feishuCards.length, 1)
  assert.equal(wxSent.length, 0, '微信不接收审批卡片')
  const cardBody = feishuCards.at(-1)!.card.body
  assert.match(cardBody, /🔍 \*\*秘书初审：\*\* .*核实报价/)
  assert.match(cardBody, /P41.*9999元/)
  assert.match(cardBody, /风控（禁自动）/)

  // 老板在微信发「审批通过」仅作为普通聊天回复，绝不修改或审批飞书中的待拍板卡片
  const firstCardId = feishuCards[0].card.cardId
  wxInbox.push({ id: 'wx-bare-approve', user: wxAccount.user, text: '审批通过', context: 'ctx-boss-p5' })
  await until(() => wxSent.length === 1)
  assert.equal(store.getCard(firstCardId)?.state, 'open')

  // 一次说完的口语采购直接建飞书卡，保留报价风险，省去对员工的二次核价。
  await feishuHandlers[0].handleIncomingMessage({ messageId: 'p41-colloquial', openId: 'ou_emp_p41_b', text: '电脑坏了，电脑a7390 得要换个固态硬盘海力士p41 9999元' })
  assert.equal(feishuCards.length, 2)
  assert.match(feishuTexts.filter(m => m.openId === 'ou_emp_p41_b').at(-1)!.text, /转给老板/)
  assert.match(feishuCards.at(-1)!.card.body, /秘书初审/)

  // 对照验证：客户投诉+退款类危机红线直达老板飞书，且微信零业务推送
  await feishuHandlers[0].handleIncomingMessage({ messageId: 'crisis-1', openId: 'ou_emp_crisis', text: '客户投诉产品故障要求退款 8000 元，请批示' })
  assert.equal(seen.at(-1)!.autoForbidden, true)
  assert.equal(feishuCards.length, 3)
  assert.equal(wxSent.length, 1, '新增的飞书业务卡片绝不推送给微信')
  await web.app.waitForIdle()
})

test('Agents 模型列表与账号检测支持 SQLite 持久化缓存、重启秒开与手动强制刷新', async t => {
  const store = new Store(':memory:')
  const base = store.baseDir
  const countFile = join(base, 'agy-calls.json')
  const bin = join(base, 'mock-agy-cache.cjs')
  writeFileSync(countFile, JSON.stringify({ models: 0, status: 0 }))
  writeFileSync(bin, `
    const fs = require('node:fs')
    const countFile = ${JSON.stringify(countFile)}
    const counts = JSON.parse(fs.readFileSync(countFile, 'utf8'))
    const args = process.argv.slice(2).join(' ')
    if (args === 'models') {
      counts.models++
      fs.writeFileSync(countFile, JSON.stringify(counts))
      console.log(JSON.stringify([{ name: 'demo-v' + counts.models, display_name: 'Demo V' + counts.models }]))
    } else if (args === '--version') {
      console.log('1.5.32')
    } else if (args === 'login --status') {
      counts.status++
      fs.writeFileSync(countFile, JSON.stringify(counts))
      console.log('boss@example.com')
    }
  `)
  writeFileSync(join(base, '.env'), `KAIRO_AGY_BIN=${bin}\n`)

  const persisted = new Store(join(base, 'data', 'boss-agent.db'), base)
  const web1 = await createWebServer({ store: persisted, baseDir: base, port: 0 })
  try {
    // 1) 首次拉模型：调用 CLI（cached=false）
    const m1 = await (await fetch(web1.url + '/api/models?engine=agy')).json()
    assert.equal(m1.cached, false)
    assert.equal(m1.models[0].id, 'demo-v1')

    // 2) 二次拉模型：直接命中 SQLite 缓存（cached=true，不重复拉起 CLI）
    const m2 = await (await fetch(web1.url + '/api/models?engine=agy')).json()
    assert.equal(m2.cached, true)
    assert.equal(m2.models[0].id, 'demo-v1')
    assert.equal(JSON.parse(readFileSync(countFile, 'utf8')).models, 1)

    // 3) 显式 refresh=1：强制重跑 CLI 并更新缓存
    const m3 = await (await fetch(web1.url + '/api/models?engine=agy&refresh=1')).json()
    assert.equal(m3.cached, false)
    assert.equal(m3.models[0].id, 'demo-v2')
    assert.equal(JSON.parse(readFileSync(countFile, 'utf8')).models, 2)

    // 4) 账号状态检测缓存 + force=true 强制复查
    const c1 = await (await fetch(web1.url + '/api/agents/test', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ engine: 'agy' }),
    })).json()
    assert.equal(c1.ok, true)
    assert.equal(c1.cached, false)

    const c2 = await (await fetch(web1.url + '/api/agents/test', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ engine: 'agy' }),
    })).json()
    assert.equal(c2.ok, true)
    assert.equal(c2.cached, true)
    assert.equal(JSON.parse(readFileSync(countFile, 'utf8')).status, 1)

    const c3 = await (await fetch(web1.url + '/api/agents/test', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ engine: 'agy', force: true }),
    })).json()
    assert.equal(c3.ok, true)
    assert.equal(c3.cached, false)
    assert.equal(JSON.parse(readFileSync(countFile, 'utf8')).status, 2)
  } finally {
    await web1.close()
    persisted.close()
  }

  // 5) 服务重启后：无需重跑 CLI，直接秒命中持久化缓存，且可直接保存缓存里的模型 ID
  const web2 = await createWebServer({ baseDir: base, port: 0 })
  t.after(async () => {
    await web2.close()
    store.close()
  })
  const saveDirect = await fetch(web2.url + '/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agyModel: 'demo-v2' }),
  })
  assert.equal(saveDirect.status, 200, '重启后已预热缓存模型应可直接保存')
  const afterRestart = await (await fetch(web2.url + '/api/models?engine=agy')).json()
  assert.equal(afterRestart.cached, true)
  assert.equal(afterRestart.selected, 'demo-v2')
  assert.equal(JSON.parse(readFileSync(countFile, 'utf8')).models, 2, '重启后命中缓存不应再次调用 CLI')
})

test('员工请示思考耗时较长时自动弹出飞书动态读秒思考卡并原地变身为正式回复', async t => {
  const store = new Store(':memory:')
  writeFileSync(join(store.baseDir, '.env'), defaults)

  const feishuHandlers: Handlers[] = []
  const rawEvents: Array<{ kind: 'send' | 'patch', id: string, title: string, body: string }> = []
  const extract = (card: unknown) => {
    const c = card as { header?: { title?: { content?: string } }, body?: { elements?: Array<{ content?: string }> } }
    return { title: c.header?.title?.content || '', body: c.body?.elements?.[0]?.content || '' }
  }

  const web = await createWebServer({
    port: 0,
    store,
    runner: {
      async run() {
        // 模拟真实 AI 思考 1.6 秒，触发 0.4s 思考卡 + 至少 1 次每秒旋转读秒刷新
        await delay(1600)
        return {
          ok: true,
          text: '```staff-decision\n{"mode":"clarify","topic":"硬盘核价","followUpQuestion":"请确认海力士P41是几TB以及报价截图？"}\n```',
        }
      },
    },
    transportFactory: () => ({
      async start(h) { feishuHandlers.push(h) },
      async sendText() {},
      async sendCard(_, card) { return 'om_' + card.cardId },
      async patchCard() {},
      async sendRawCard(_, card) {
        const id = 'raw_staff_1'
        rawEvents.push({ kind: 'send', id, ...extract(card) })
        return id
      },
      async patchRawCard(id, card) {
        rawEvents.push({ kind: 'patch', id, ...extract(card) })
      },
      close() {},
    }),
  })
  t.after(async () => {
    await web.close()
    store.close()
  })

  await fetch(web.url + '/api/feishu/start', { method: 'POST', headers: { 'Sec-Fetch-Site': 'same-origin' } })
  await feishuHandlers[0].handleIncomingMessage({
    messageId: 'anim-1',
    openId: 'ou_emp_anim',
    attachments: ['image_key:quote'],
    text: '电脑坏了，电脑a7390 得要换个固态硬盘海力士p41 9999元',
  })

  const sends = rawEvents.filter(e => e.kind === 'send')
  const patches = rawEvents.filter(e => e.kind === 'patch')
  assert.equal(sends.length, 1, '应弹出 1 张动态思考卡片')
  assert.match(sends[0].title, /Kairo 正在整理/)
  assert.ok(patches.length >= 2, `应至少有 1 次读秒动态刷新 + 1 次最终原地变身，实际 ${patches.length}`)
  assert.match(patches[0].title, /Kairo 正在整理 · \d+s/)
  // AI 自主决定追问时，思考卡原地变身为私人秘书追问回复，不提前打扰老板
  assert.equal(patches.at(-1)!.title, 'Kairo · 私人秘书')
  assert.match(patches.at(-1)!.body, /几TB|报价截图/)
  assert.equal(store.listOpenCards('ou_boss').filter(c=>c.payload.staffRequest).length,0)

  // 验证系统级追问自动换行排版（挤在一行的 ①②③ 自动拆成逐行 1./2./3. + 底部独立逃生提示）
  const formatted = formatClarifyQuestion(
    '帮你把关键点核齐，方便老板一次拍板：①海力士P41是几TB、几块？②9999元看起来偏高，请确认是否多写了一位数、是否含人工？③麻烦发下报价截图或链接。不清楚或很急可直接回复『转老板』。',
  )
  assert.equal(
    formatted,
    [
      '帮你把关键点核齐，方便老板一次拍板：',
      '',
      '1. 海力士P41是几TB、几块？',
      '2. 9999元看起来偏高，请确认是否多写了一位数、是否含人工？',
      '3. 麻烦发下报价截图或链接。',
      '',
      '不清楚或很急可直接回复『转老板』。',
    ].join('\n'),
  )
})
