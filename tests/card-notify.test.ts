import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { AgentTurnRequest } from '../src/codex.ts'
import type { Handlers } from '../src/feishu.ts'
import { Store } from '../src/store.ts'
import type { PendingCard } from '../src/store.ts'
import { createWebServer } from '../src/web.ts'
import { WX_BASE } from '../src/weixin-api.ts'
import type { WxApi, WxMessage } from '../src/weixin-api.ts'

const wxAccount = { user: 'boss_wx_1234', bot: 'kairo_bot', token: 'never-print-me', base: WX_BASE }

const defaults = `FEISHU_APP_ID=cli_test
FEISHU_APP_SECRET=private-feishu-secret
BOSS_OPEN_ID=ou_boss
STAFF_WHITELIST_JSON=[]
REDLINE_AMOUNT_CNY=5000
`

async function until(check: () => unknown) {
  for (let i = 0; i < 150; i++) {
    if (await check()) return
    await delay(25)
  }
  assert.fail('等待超时')
}

async function setup(
  t: TestContext,
  runnerFn?: (req: AgentTurnRequest) => Promise<{ ok: boolean, text: string }>,
  env = defaults,
) {
  const store = new Store(':memory:')
  const base = store.baseDir
  const envPath = join(base, '.env')
  writeFileSync(envPath, env)

  const feishuHandlers: Handlers[] = []
  const feishuTexts: Array<{ openId: string, text: string }> = []
  const feishuCards: PendingCard[] = []
  const feishuRawCards: Array<{ kind: 'send' | 'patch', id: string, card: unknown }> = []
  const feishuPatches: Array<{ id: string, state: string }> = []

  const wxInbox: WxMessage[] = []
  const wxSent: Array<{ user: string, text: string, context: string }> = []
  const wxApi: WxApi = {
    async qr() { return { key: 'private-key', content: 'mock-qr' } },
    async poll() { return { status: 'confirmed', account: wxAccount } },
    async updates() { return { cursor: 'c1', messages: wxInbox.splice(0) } },
    async send(a, m, text) {
      assert.equal(a.token, wxAccount.token)
      wxSent.push({ user: m.user, text, context: m.context })
    },
  }

  const web = await createWebServer({
    port: 0,
    store,
    weixinApi: wxApi,
    runner: {
      async run(req) {
        if (runnerFn) return runnerFn(req)
        return {
          ok: true,
          text: '建议先核对订单明细。\n```boss-card\n{"title":"核对订单","summary":"核对客户订单号与收款记录","keyPoints":["留存截图"]}\n```',
        }
      },
    },
    transportFactory: () => ({
      async start(h) { feishuHandlers.push(h) },
      async sendText(openId, text) { feishuTexts.push({ openId, text }) },
      async sendCard(_, card) { feishuCards.push(card); return 'om_' + card.cardId },
      async patchCard(id, card) { feishuPatches.push({ id, state: card.state }) },
      async sendRawCard(_, card) {
        const id = 'raw_' + (feishuRawCards.length + 1)
        feishuRawCards.push({ kind: 'send', id, card })
        return id
      },
      async patchRawCard(id, card) { feishuRawCards.push({ kind: 'patch', id, card }) },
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
    assert.doesNotMatch(raw, /never-print-me|private-key|private-ctx|private-feishu-secret/)
    assert.equal(res.status, expected, path + ' ' + raw)
    return JSON.parse(raw)
  }

  return {
    web, store, base, envPath, api,
    feishuHandlers, feishuTexts, feishuCards, feishuRawCards, feishuPatches,
    wxInbox, wxSent, wxApi,
  }
}

test('审批与决策卡仅支持飞书通知：拒绝切微信、忽略旧 .env 的 CARD_NOTIFY_CHANNEL=weixin 且测试提醒只发飞书', async t => {
  const legacyEnv = defaults + 'CARD_NOTIFY_CHANNEL=weixin\n'
  const ctx = await setup(t, undefined, legacyEnv)
  const { api, feishuTexts, wxSent, web } = ctx
  await api('feishu/start', 'POST')
  await api('weixin/login', 'POST', { engine: 'default' })
  await until(async () => (await api('weixin')).status === 'connected')

  const s = await api('state')
  assert.equal('cardNotifyChannel' in s.config, false, '配置不再暴露微信审批通道切换项')
  assert.equal('notifyReady' in s.weixin, false, '微信状态不再暴露业务通知就绪标记')

  // 拒绝切换到微信或非法通道；旧客户端传入 feishu 可兼容忽略
  await api('config', 'POST', { cardNotifyChannel: 'weixin' }, 400)
  await api('config', 'POST', { cardNotifyChannel: 'both' }, 400)
  await api('config', 'POST', { cardNotifyChannel: 'sms' }, 400)
  await api('config', 'POST', { cardNotifyChannel: 'feishu' }, 200)

  // 测试提醒始终只发飞书，绝不发微信（即使微信已连接且 .env 曾残留 CARD_NOTIFY_CHANNEL=weixin）
  const browserTest = await fetch(web.url + '/api/cards/notify/test', {
    method: 'POST',
    headers: { 'Sec-Fetch-Site': 'same-origin' },
  })
  assert.equal(browserTest.status, 200)
  const fsTest = await browserTest.json()
  assert.equal(fsTest.ok, true)
  assert.equal(fsTest.channel, 'feishu')
  assert.equal(feishuTexts.length, 1)
  assert.match(feishuTexts[0].text, /飞书提醒测试成功/)
  assert.equal(wxSent.length, 0)
})

test('员工请示、红线告警、自动代办升级与通知仅推飞书，微信完全不接收任何业务卡片或通知', async t => {
  const ctx = await setup(t, async req => {
    const data = req.contextData as {
      role?: string
      activeAutoRules?: Array<{ id: string }>
    }
    if (data.role === 'staff_request_triage') {
      if (data.activeAutoRules?.length) {
        return { ok: true, text: '```staff-decision\n{"mode":"auto","autoRuleId":"' + data.activeAutoRules[0].id + '"}\n```' }
      }
      return {
        ok: true,
        text: '```staff-decision\n' + JSON.stringify({
          mode: 'ask_boss',
          scenario: '老客户95折',
          summary: '老客户张三订单3000元申请95折',
          options: [
            { label: '同意95折', reply: '老客户同意按95折成交，请走正常合同。' },
            { label: '拒绝折扣', reply: '本次暂不支持额外折扣，维持原价。' },
          ],
        }) + '\n```',
      }
    }
    return { ok: true, text: '建议先核对订单明细。\n```boss-card\n{"title":"核对订单","summary":"核对客户订单号与收款记录","keyPoints":["留存截图"]}\n```' }
  })
  const { api, web, feishuHandlers, feishuCards, feishuTexts, feishuPatches, wxSent } = ctx

  await api('feishu/start', 'POST')
  await api('weixin/login', 'POST', { engine: 'default' })
  await until(async () => (await api('weixin')).status === 'connected')

  // 3 轮员工请示 -> 决策卡仅推飞书，微信 0 条；老板在飞书点选拍板 -> 回传员工飞书
  for (let round = 1; round <= 3; round++) {
    const beforeCards = feishuCards.length
    const beforeEmp = feishuTexts.filter(m => m.openId === 'ou_emp').length
    await feishuHandlers[0].handleIncomingMessage({
      messageId: 'emp-req-' + round,
      openId: 'ou_emp',
      text: `老客户张三第${round}笔订单3000元想申请95折，能批吗？`,
    })
    assert.equal(feishuCards.length, beforeCards + 1, '员工请示应推送飞书决策卡')
    assert.equal(feishuTexts.filter(m => m.openId === 'ou_emp').length, beforeEmp + 1)
    assert.equal(wxSent.length, 0, '微信绝不能收到员工请示决策卡')

    const latestCard = feishuCards.at(-1)!
    const act = feishuHandlers[0].handleCardAction({
      cardId: latestCard.cardId,
      operatorOpenId: 'ou_boss',
      choiceIndex: 0,
      messageId: 'om_' + latestCard.cardId,
    })
    assert.equal(act.toast.type, 'success')
    await web.app.waitForIdle()

    const empMsgs = feishuTexts.filter(m => m.openId === 'ou_emp')
    assert.match(empMsgs[empMsgs.length - 1].text, /关于【老客户95折】[\s\S]*老客户同意按95折成交，请走正常合同。/)
    assert.ok(feishuPatches.some(p => p.id === 'om_' + latestCard.cardId && p.state === 'done'))
  }

  // 第 3 次一致后弹出的「开启自动处理？」确认卡也仅发飞书，不发微信
  const offerCard = feishuCards.at(-1)!
  assert.match(offerCard.title, /开启自动处理？/)
  assert.equal(wxSent.length, 0)

  const enableAuto = feishuHandlers[0].handleCardAction({
    cardId: offerCard.cardId,
    operatorOpenId: 'ou_boss',
    choiceIndex: 0,
    messageId: 'om_' + offerCard.cardId,
  })
  assert.equal(enableAuto.toast.type, 'success')
  await web.app.waitForIdle()

  // 第 4 次员工请示触发自动代办 -> 自动回复员工飞书 + 主动告知老板飞书（微信 0 条）
  const bossFeishuBefore = feishuTexts.filter(m => m.openId === 'ou_boss').length
  await feishuHandlers[0].handleIncomingMessage({
    messageId: 'emp-req-4',
    openId: 'ou_emp',
    text: '老客户张三第4笔订单3000元想申请95折，能批吗？',
  })
  const bossFeishuAfter = feishuTexts.filter(m => m.openId === 'ou_boss')
  assert.equal(bossFeishuAfter.length, bossFeishuBefore + 1)
  assert.match(bossFeishuAfter.at(-1)!.text, /已自动代办/)
  assert.equal(wxSent.length, 0, '自动代办通知仅发飞书，绝不发微信')

  // Web 参谋台讨论产生 boss-card -> 飞书思考占位卡原地变身交互卡，微信 0 条
  await api('chat', 'POST', { text: '销售报价该怎么定？', domain: '销售' })
  await web.app.waitForIdle()
  assert.equal(wxSent.length, 0, '老板讨论沉淀卡绝不推微信')
})

test('微信仅作纯聊天：发待拍板/开启提醒/数字/#编号/审批通过均走普通聊天，绝不读取或拍板业务卡片', async t => {
  const seenChatReqs: AgentTurnRequest[] = []
  const ctx = await setup(t, async req => {
    seenChatReqs.push(req)
    const data = req.contextData as { question?: string }
    return { ok: true, text: '纯聊天回复：' + (data.question || '') }
  })
  const { api, store, feishuTexts, wxInbox, wxSent } = ctx

  await api('weixin/login', 'POST', { engine: 'default' })
  await until(async () => (await api('weixin')).status === 'connected')

  // 预先存在 2 张待拍板卡（含员工请示红线卡）
  store.createCard({
    cardId: 'open-normal-1',
    kind: 'decision_choice',
    targetOpenId: 'ou_boss',
    domain: '销售',
    issueType: '卡点求助',
    title: '员工请示 · 小王 · 折扣',
    body: '申请95折',
    options: ['同意', '拒绝'],
    recommendIndex: 0,
    payload: {
      title: '折扣',
      summary: '申请95折',
      keyPoints: [],
      staffRequest: {
        employeeOpenId: 'ou_emp',
        employeeName: '小王',
        displayName: '小王',
        originalText: '客户申请95折能批吗',
        scenario: '折扣',
        redline: false,
        options: [
          { label: '同意', reply: '同意95折' },
          { label: '拒绝', reply: '拒绝' },
        ],
      },
    },
    state: 'open',
    hopCount: 0,
  })
  store.createCard({
    cardId: 'open-redline-2',
    kind: 'redline_alert',
    targetOpenId: 'ou_boss',
    domain: '财务',
    issueType: '资金审批',
    title: '红线请示 · 退款 8000 元',
    body: '退款 8000 元',
    options: ['同意退款', '拒绝退款'],
    recommendIndex: 0,
    payload: { title: '退款', summary: '退款 8000 元', keyPoints: [] },
    state: 'open',
    hopCount: 0,
  })

  const probes = ['开启提醒', '待拍板', '1', '#1 1', '审批通过', '#1 详情', '自填 同意按此执行']
  for (let i = 0; i < probes.length; i++) {
    wxInbox.push({ id: 'probe-' + i, user: wxAccount.user, text: probes[i], context: 'private-ctx-boss' })
  }
  await until(() => wxSent.length === probes.length)

  // 全部按纯聊天回复，绝不触发任何卡片读取、拍板或员工回传
  for (let i = 0; i < probes.length; i++) {
    assert.equal(wxSent[i].text, '纯聊天回复：' + probes[i])
    assert.equal(seenChatReqs[i].chatOnly, true)
    assert.equal(seenChatReqs[i].access, 'read')
    assert.match(seenChatReqs[i].prompt, /不处理任何业务审批/)
  }
  assert.equal(store.getCard('open-normal-1')?.state, 'open')
  assert.equal(store.getCard('open-redline-2')?.state, 'open')
  assert.equal(feishuTexts.length, 0)
})
