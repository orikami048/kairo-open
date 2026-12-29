import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { AgentTurnRequest } from '../src/codex.ts'
import type { Handlers } from '../src/feishu.ts'
import { checkAutoForbidden, classifyFinanceNote, extractAmountCny, extractAuthorizedAmountCny, isBossApprovalDecision, needsStaffDecision } from '../src/knowledge.ts'
import { Store } from '../src/store.ts'
import type { PendingCard } from '../src/store.ts'
import { createWebServer } from '../src/web.ts'
import { WX_BASE } from '../src/weixin-api.ts'
import type { WxApi, WxMessage } from '../src/weixin-api.ts'

const wxAccount = { user: 'boss_wx_fin', bot: 'kairo_bot', token: 'never-print-me', base: WX_BASE }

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
  runnerFn: (req: AgentTurnRequest) => Promise<{ ok: boolean, text: string }>,
  env = defaults,
) {
  const store = new Store(':memory:')
  const base = store.baseDir
  const envPath = join(base, '.env')
  writeFileSync(envPath, env)

  const feishuHandlers: Handlers[] = []
  const feishuTexts: Array<{ openId: string, text: string }> = []
  const feishuCards: Array<{ openId: string, card: PendingCard }> = []
  const feishuPatches: Array<{ id: string, state: string, body: string }> = []

  const wxInbox: WxMessage[] = []
  const wxSent: Array<{ user: string, text: string }> = []
  const wxApi: WxApi = {
    async qr() { return { key: 'private-key', content: 'mock-qr' } },
    async poll() { return { status: 'confirmed', account: wxAccount } },
    async updates() { return { cursor: 'c1', messages: wxInbox.splice(0) } },
    async send(_, m, text) { wxSent.push({ user: m.user, text }) },
  }

  let failCardPush = false

  const web = await createWebServer({
    port: 0,
    store,
    weixinApi: wxApi,
    runner: { run: runnerFn },
    transportFactory: () => ({
      async start(h) { feishuHandlers.push(h) },
      async sendText(openId, text) { feishuTexts.push({ openId, text }) },
      async sendCard(openId, card) {
        if (failCardPush) return ''
        feishuCards.push({ openId, card })
        return 'om_' + card.cardId
      },
      async patchCard(id, card) { feishuPatches.push({ id, state: card.state, body: card.body }) },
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
    assert.equal(res.status, expected, path + ' ' + raw)
    return JSON.parse(raw)
  }

  return {
    web, store, base, envPath, api,
    feishuHandlers, feishuTexts, feishuCards, feishuPatches,
    wxInbox, wxSent,
    setFailCardPush(v: boolean) { failCardPush = v },
  }
}

test('飞书拍板批准 8000 元退款 -> 自动签发防伪单号并推送财务飞书执行卡 -> 财务回传水单闭环与 CSV 导出（微信零打扰）', async t => {
  const ctx = await setup(t, async () => ({
    ok: true,
    text: '```staff-decision\n' + JSON.stringify({
      mode: 'ask_boss',
      scenario: '客户退款',
      summary: '客户A因商品破损申请退款8000元，已附凭证链接',
      options: [
        { label: '同意退款 8000 元', reply: '同意退款 8000 元，请核对订单原路退回。' },
        { label: '拒绝退款，引导换货', reply: '拒绝直接退款，请礼貌引导客户走换货流程。' },
      ],
    }) + '\n```',
  }))
  const { api, web, feishuHandlers, feishuTexts, feishuCards, feishuPatches, wxSent } = ctx

  await api('feishu/start', 'POST')
  await api('config', 'POST', {
    financeOpenId: 'ou_finance',
    financeName: '财务小李',
  })
  assert.match(readFileSync(ctx.envPath, 'utf8'), /FINANCE_OPEN_ID=ou_finance/)
  assert.match(readFileSync(ctx.envPath, 'utf8'), /FINANCE_NAME=财务小李/)

  // 即使微信已连接，业务审批与资金单也绝不发给微信
  await api('weixin/login', 'POST', { engine: 'default' })
  await until(async () => (await api('weixin')).status === 'connected')

  // 员工飞书请示 8000 元退款（带凭证链接）
  await feishuHandlers[0].handleIncomingMessage({
    messageId: 'emp-refund-1',
    openId: 'ou_emp',
    text: '客户A投诉商品破损要求退款 8000 元，订单凭证 https://example.com/order/8000 请老板审批',
  })

  // 老板在飞书收到红线决策卡，财务此时尚未收到，微信零推送
  assert.equal(feishuCards.length, 1)
  assert.equal(feishuCards[0].openId, 'ou_boss')
  assert.match(feishuCards[0].card.title, /高敏请示/)
  assert.equal(wxSent.length, 0, '微信不接收任何业务审批或红线卡片')

  // 老板在飞书卡片点击同意退款 8000 元
  const bossAct = feishuHandlers[0].handleCardAction({
    cardId: feishuCards[0].card.cardId,
    operatorOpenId: 'ou_boss',
    choiceIndex: 0,
    messageId: 'om_' + feishuCards[0].card.cardId,
  })
  assert.equal(bossAct.toast.type, 'success')
  await until(() => feishuCards.length === 2)
  await web.app.waitForIdle()
  assert.equal(wxSent.length, 0)

  // 1) 员工飞书收到批准回复 + 防伪审批单号
  const empReplies = feishuTexts.filter(m => m.openId === 'ou_emp')
  const approveReply = empReplies[empReplies.length - 1].text
  assert.match(approveReply, /同意退款 8000 元/)
  assert.match(approveReply, /审批单号：APV-\d{8}-001/)
  assert.match(approveReply, /财务小李/)

  // 2) 财务飞书收到橙色待执行防伪卡片（绝不发给老板微信，也不混入老板待拍板列表）
  const finDispatched = feishuCards[1]
  assert.equal(finDispatched.openId, 'ou_finance')
  assert.match(finDispatched.card.title, /APV-\d{8}-001/)
  assert.match(finDispatched.card.body, /8,000/)
  assert.match(finDispatched.card.body, /https:\/\/example\.com\/order\/8000/)
  assert.equal(ctx.store.listOpenCards('ou_boss').length, 0, '财务执行卡不应混入老板待拍板')

  const stateBefore = await api('state')
  assert.equal(stateBefore.counts.choices, 0)
  assert.equal(stateBefore.counts.alerts, 0)
  assert.equal(stateBefore.financeApprovals.length, 1)
  assert.equal(stateBefore.financeApprovals[0].status, 'pending_finance')
  assert.equal(stateBefore.financeApprovals[0].amountCny, 8000)
  assert.equal(stateBefore.financeSummary.pendingCount, 1)
  assert.equal(stateBefore.financeSummary.pendingAmount, 8000)

  // 3) 权限硬锁：申请人或无关员工伪造点击财务卡片，直接拒绝
  const forged = feishuHandlers[0].handleCardAction({
    cardId: finDispatched.card.cardId,
    operatorOpenId: 'ou_emp',
    choiceIndex: 0,
  })
  assert.equal(forged.toast.type, 'warning')
  assert.match(forged.toast.content, /仅指定的财务执行人/)

  // 4) 财务小李先填水单备注（仅记录备注、不自动改终态）-> 再点「已打款 / 已核销」按钮 -> 保留原水单号并标为已打款 + 自动通知员工 + 不打扰老板
  const wxCountBeforeFinance = wxSent.length
  const bossFeishuBefore = feishuTexts.filter(m => m.openId === 'ou_boss').length
  const finNoteAct = feishuHandlers[0].handleCardAction({
    cardId: finDispatched.card.cardId,
    operatorOpenId: 'ou_finance',
    note: '招行对公已原路退回，回单号 202612168899',
  })
  assert.equal(finNoteAct.toast.type, 'success')
  await web.app.waitForIdle()
  assert.equal((await api('state')).financeApprovals[0].status, 'pending_finance', '自由文本备注绝不自动标为已打款')
  assert.equal((await api('state')).financeApprovals[0].voucherNote, '招行对公已原路退回，回单号 202612168899')

  const finAct = feishuHandlers[0].handleCardAction({
    cardId: finDispatched.card.cardId,
    operatorOpenId: 'ou_finance',
    choiceIndex: 0,
  })
  assert.equal(finAct.toast.type, 'success')
  await web.app.waitForIdle()

  assert.equal(wxSent.length, wxCountBeforeFinance, '财务打款后不重复打扰老板微信')
  assert.equal(feishuTexts.filter(m => m.openId === 'ou_boss').length, bossFeishuBefore, '财务打款后不打扰老板飞书')
  const empPaidNotice = feishuTexts.filter(m => m.openId === 'ou_emp').at(-1)!.text
  assert.match(empPaidNotice, /财务已打款\/核销/)
  assert.match(empPaidNotice, /202612168899/)
  assert.ok(feishuPatches.some(p => p.id === 'om_' + finDispatched.card.cardId && p.state === 'done'))

  const stateAfter = await api('state')
  assert.equal(stateAfter.financeApprovals[0].status, 'paid')
  assert.equal(stateAfter.financeApprovals[0].voucherNote, '招行对公已原路退回，回单号 202612168899')
  assert.equal(stateAfter.financeSummary.pendingCount, 0)
  assert.equal(stateAfter.financeSummary.paidCount, 1)
  assert.equal(stateAfter.financeSummary.paidAmount, 8000)

  // 5) 简报自动汇总财务台账 + CSV 导出带 UTF-8 BOM
  const brief = ctx.store.briefing('ou_boss')
  assert.match(brief, /财务台账：待打款 0 笔（¥0）· 已打款 1 笔/)

  const csvRes = await fetch(web.url + '/api/finance/approvals.csv')
  assert.equal(csvRes.status, 200)
  assert.match(csvRes.headers.get('content-type') || '', /text\/csv/)
  const csvBuf = Buffer.from(await csvRes.arrayBuffer())
  assert.deepEqual([...csvBuf.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'CSV 必须包含 UTF-8 BOM 方便 Excel 直接打开中文')
  const csv = csvBuf.subarray(3).toString('utf8')
  assert.match(csv, /APV-\d{8}-001,已打款,8000/)
  assert.match(csv, /202612168899/)
})

test('拒绝退款与非资金折扣绝不误推财务；老板自填改金额以老板批准金额为准', async t => {
  const ctx = await setup(t, async req => {
    const msg = (req.contextData as { employeeMessage?: string }).employeeMessage || ''
    if (msg.includes('95折')) {
      return {
        ok: true,
        text: '```staff-decision\n' + JSON.stringify({
          mode: 'ask_boss',
          scenario: '老客户95折',
          summary: '老客户申请95折',
          options: [{ label: '同意95折', reply: '同意按95折成交。' }],
        }) + '\n```',
      }
    }
    return {
      ok: true,
      text: '```staff-decision\n' + JSON.stringify({
        mode: 'ask_boss',
        scenario: '资金请示',
        summary: msg.slice(0, 60),
        options: [
          { label: '同意按此办理', reply: '同意按此办理。' },
          { label: '拒绝申请', reply: '不同意打款，先暂缓处理。' },
        ],
      }) + '\n```',
    }
  })
  const { api, web, feishuHandlers, feishuCards } = ctx
  await api('feishu/start', 'POST')
  await api('config', 'POST', { financeOpenId: 'ou_finance', financeName: '财务小李' })

  // 1) 员工请示 8000 元退款 -> 老板点「拒绝申请」 -> 绝不生成财务单
  await feishuHandlers[0].handleIncomingMessage({ messageId: 'm-rej', openId: 'ou_emp', text: '客户要求退款 8000 元，请批示' })
  const rejCard = feishuCards[0].card
  await api(`cards/${rejCard.cardId}/act`, 'POST', { choiceIndex: 1 })
  await web.app.waitForIdle()
  assert.equal(feishuCards.filter(c => c.openId === 'ou_finance').length, 0)
  assert.equal((await api('finance/approvals')).approvals.length, 0)

  // 2) 员工请示老客户 95 折（非付款/退款）-> 老板同意 -> 绝不误生成财务单
  await feishuHandlers[0].handleIncomingMessage({ messageId: 'm-disc', openId: 'ou_emp', text: '老客户订单3000元想申请95折，能批吗？' })
  const discCard = feishuCards[1].card
  await api(`cards/${discCard.cardId}/act`, 'POST', { choiceIndex: 0 })
  await web.app.waitForIdle()
  assert.equal(feishuCards.filter(c => c.openId === 'ou_finance').length, 0)
  assert.equal((await api('finance/approvals')).approvals.length, 0)

  // 3) 员工请示 8000 元供应商货款 -> 老板自填「同意，先批 5000 元」 -> 财务单金额按老板批准的 5000 元记录
  await feishuHandlers[0].handleIncomingMessage({ messageId: 'm-pay', openId: 'ou_emp', text: '供应商大货尾款 8000 元申请打款，请审批' })
  const payCard = feishuCards[2].card
  await api(`cards/${payCard.cardId}/act`, 'POST', { note: '同意，先批 5000 元，余款验货后再付' })
  await web.app.waitForIdle()

  const finCards = feishuCards.filter(c => c.openId === 'ou_finance')
  assert.equal(finCards.length, 1)
  const { approvals } = await api('finance/approvals')
  assert.equal(approvals.length, 1)
  assert.equal(approvals[0].amountCny, 5000)
})

test('未配财务先留本地台账，配置后可补发；财务退回、重发关旧卡防双付、已打款禁重发与 CSV 防注入', async t => {
  const ctx = await setup(t, async () => ({
    ok: true,
    text: '```staff-decision\n' + JSON.stringify({
      mode: 'ask_boss',
      scenario: '差旅报销',
      summary: '出差报销 3200 元',
      options: [{ label: '同意报销', reply: '同意报销 3200 元。' }],
    }) + '\n```',
  }))
  const { api, web, feishuHandlers, feishuCards, feishuTexts, feishuPatches } = ctx
  await api('feishu/start', 'POST')

  // 校验非法财务 Open ID 被拒绝
  await api('config', 'POST', { financeOpenId: 'bad_id' }, 400)

  // 未配置财务执行人时，老板批准 3200 元报销 -> 仍生成本地财务台账
  await feishuHandlers[0].handleIncomingMessage({ messageId: 'm-exp', openId: 'ou_emp', text: '差旅报销 3200 元，请审批' })
  const bossCard = feishuCards[0].card
  await api(`cards/${bossCard.cardId}/act`, 'POST', { choiceIndex: 0 })
  await web.app.waitForIdle()

  const { approvals: firstList } = await api('finance/approvals')
  assert.equal(firstList.length, 1)
  const approvalId = firstList[0].approvalId
  assert.equal(firstList[0].financeOpenId, '')
  assert.equal(feishuCards.filter(c => c.openId === 'ou_finance').length, 0)

  // 配置财务后一键补发
  await api('config', 'POST', { financeOpenId: 'ou_finance', financeName: '出纳小张' })
  const d1 = await api(`finance/approvals/${approvalId}/dispatch`, 'POST')
  assert.equal(d1.ok, true)
  const finCard1 = feishuCards.filter(c => c.openId === 'ou_finance')[0].card

  // 财务点「凭证不全，退回补材料」-> 通知员工补材料
  const retRes = feishuHandlers[0].handleCardAction({
    cardId: finCard1.cardId,
    operatorOpenId: 'ou_finance',
    choiceIndex: 1,
  })
  assert.equal(retRes.toast.type, 'success')
  await web.app.waitForIdle()
  assert.equal((await api('finance/approvals')).approvals[0].status, 'returned')
  assert.match(feishuTexts.filter(m => m.openId === 'ou_emp').at(-1)!.text, /财务退回补材料/)

  // 员工补完材料后，老板一键重发给财务 -> 生成新执行卡 #2
  const d2 = await api(`finance/approvals/${approvalId}/dispatch`, 'POST')
  assert.equal(d2.ok, true)
  const finCard2 = feishuCards.filter(c => c.openId === 'ou_finance')[1].card

  // 老板在桌面端手动标记已打款（附带类似公式注入的备注测试转义）-> 自动关闭并刷新财务卡 #2，财务不可重复操作
  await api(`finance/approvals/${approvalId}/status`, 'POST', {
    status: 'paid',
    voucherNote: '=SUM(1,2) 招行已付',
  })
  assert.ok(feishuPatches.some(p => p.id === 'om_' + finCard2.cardId && p.state === 'done'))

  // 财务再点已关闭的卡片 #2 -> 被拒绝
  const doubleAct = feishuHandlers[0].handleCardAction({
    cardId: finCard2.cardId,
    operatorOpenId: 'ou_finance',
    choiceIndex: 0,
  })
  assert.equal(doubleAct.toast.type, 'warning')

  // 已打款单据永久禁止补发，防重复打款
  const d3 = await api(`finance/approvals/${approvalId}/dispatch`, 'POST')
  assert.equal(d3.ok, false)
  assert.match(d3.detail, /不可重复推送/)

  // 验证 CSV 防公式注入（= 开头被单引号前缀转义）
  const csv = await (await fetch(web.url + '/api/finance/approvals.csv')).text()
  assert.match(csv, /'=SUM\(1,2\) 招行已付/)
})

test('获取财务 ID 一键绑定：生成一次性口令、不断开飞书、错码不误绑、正码广播 SSE 并单次失效', async t => {
  const ctx = await setup(t, async () => ({ ok: true, text: '正常对话' }))
  const { api, web, feishuHandlers, feishuTexts, store } = ctx

  // 开启监听 SSE 流
  const sseAbort = new AbortController()
  const sseRes = await fetch(web.url + '/api/stream', { signal: sseAbort.signal })
  const reader = sseRes.body!.getReader()
  const decoder = new TextDecoder()
  let sseText = ''
  const pump = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        sseText += decoder.decode(value, { stream: true })
      }
    } catch {}
  })()
  t.after(() => { sseAbort.abort(); return pump })

  // 点击「获取财务 ID」自动连接飞书并返回 4 位一次性口令
  const bind = await api('feishu/bind-finance', 'POST')
  assert.equal(bind.ok, true)
  assert.match(bind.code, /^\d{4}$/)
  assert.equal(bind.phrase, '绑定财务 ' + bind.code)
  assert.equal((await api('state')).feishu.status, 'connected')
  assert.equal((await api('state')).financeBind.code, bind.code)

  // 1) 其他员工发错口令或普通打招呼不会被误绑为财务
  const wrongCode = bind.code === '0000' ? '9999' : '0000'
  await feishuHandlers[0].handleIncomingMessage({ messageId: 'w-1', openId: 'ou_other', text: '绑定财务 ' + wrongCode })
  assert.equal((await api('state')).financeBind.code, bind.code, '错口令不能消耗绑定状态')
  assert.doesNotMatch(sseText, /finance-bound/)

  // 2) 财务私聊机器人发送准确口令 -> 广播 SSE finance-bound、回复财务确认、清除一次性口令，且不生成任务或卡片
  const tasksBefore = store.listTasks().length
  await feishuHandlers[0].handleIncomingMessage({ messageId: 'fin-bind-1', openId: 'ou_fin_new', text: bind.phrase })
  await until(() => sseText.includes('event: finance-bound'))
  assert.match(sseText, /"openId":"ou_fin_new"/)
  assert.equal((await api('state')).financeBind, null, '口令单次使用后立即清除')
  assert.equal(store.listTasks().length, tasksBefore, '绑定口令不应污染员工汇报任务')
  assert.match(feishuTexts.filter(m => m.openId === 'ou_fin_new').at(-1)!.text, /已识别财务飞书 ID（ou_fin_new）/)

  // 3) 支持再次开启并取消绑定
  const bind2 = await api('feishu/bind-finance', 'POST')
  assert.equal((await api('state')).financeBind.code, bind2.code)
  await api('feishu/bind-finance/cancel', 'POST')
  assert.equal((await api('state')).financeBind, null)
})

test('P0 修复回归：量词块不误判元、单价乘数量、定金优先、排查不误出付款单、财务备注不误标已付、采购禁自动与隐含采购识别', async t => {
  // 1) 确定性判定函数全面回归
  assert.equal(needsStaffDecision('公司服务器坏了，需要采购硬盘'), true)
  assert.equal(needsStaffDecision('买2块硬盘，每块3200元'), true)
  assert.equal(needsStaffDecision('客户投诉并要求退款 8000 元，已完成 https://example.org'), false)
  assert.equal(extractAmountCny('申请买2块硬盘'), null)
  assert.equal(extractAmountCny('买2块硬盘，每块3200元'), 6400)
  assert.equal(extractAmountCny('两块硬盘各3200元'), 6400)
  assert.equal(extractAmountCny('报销300块钱'), 300)
  assert.equal(checkAutoForbidden('申请采购硬盘，报价3800元').forbidden, true)
  assert.equal(extractAuthorizedAmountCny('总价8000元，同意先付定金2000元'), 2000)
  assert.equal(isBossApprovalDecision('', '同意先排查，修好后再付款'), false)
  assert.equal(isBossApprovalDecision('', '同意采购，暂不付款'), false)
  assert.equal(isBossApprovalDecision('', '总价8000元，同意先付定金2000元'), true)
  assert.equal(classifyFinanceNote('还没付，等老板确认'), 'note')
  assert.equal(classifyFinanceNote('招行对公已原路退回，回单号 202612168899'), 'paid')
  assert.equal(classifyFinanceNote('退回：缺专票'), 'returned')

  // 2) 全链路验证：服务器坏了需采购硬盘 -> 老板选「仅排查」绝不生成付款单 -> 老板批定金2000元只签2000 -> 财务填「还没付」不标已付且卡片可再次点击已打款
  const ctx = await setup(t, async () => ({
    ok: true,
    text: '```staff-decision\n' + JSON.stringify({
      mode: 'ask_boss',
      scenario: '服务器维修采购',
      summary: '服务器故障需更换硬盘，供应商报总价8000元',
      options: [
        { label: '先排查，修好后再付款', reply: '同意先排查，修好后再付款。', financeAction: 'approve_investigation', authorizedAmountCny: null },
        { label: '先付定金2000元', reply: '总价8000元，同意先付定金2000元。', financeAction: 'approve_deposit', authorizedAmountCny: 2000 },
      ],
    }) + '\n```',
  }))
  const { api, web, feishuHandlers, feishuCards, feishuTexts } = ctx
  await api('feishu/start', 'POST')
  await api('config', 'POST', { financeOpenId: 'ou_finance', financeName: '财务小李' })

  // 员工原句（无问号、无“请示/申请”）也能触发决策卡，且卡片正文展示实际发给员工的话术预览
  await feishuHandlers[0].handleIncomingMessage({ messageId: 'srv-1', openId: 'ou_emp', text: '公司服务器坏了，需要采购硬盘' })
  assert.equal(feishuCards.length, 1)
  assert.match(feishuCards[0].card.body, /将回复员工：「同意先排查，修好后再付款。」/)
  assert.match(feishuCards[0].card.body, /仅批排查，无付款授权/)

  // 老板点选项 0（仅排查） -> 不生成财务付款单
  await api(`cards/${feishuCards[0].card.cardId}/act`, 'POST', { choiceIndex: 0 })
  await web.app.waitForIdle()
  assert.equal((await api('finance/approvals')).approvals.length, 0)
  assert.equal(feishuCards.filter(c => c.openId === 'ou_finance').length, 0)

  // 再次提交报价 8000 元，老板点选项 1（先付定金 2000 元） -> 财务单金额精确为 2000 元
  await feishuHandlers[0].handleIncomingMessage({ messageId: 'srv-2', openId: 'ou_emp', text: '供应商报总价8000元，请批示先付定金2000元' })
  const card2 = feishuCards.filter(c => c.openId === 'ou_boss').at(-1)!.card
  await api(`cards/${card2.cardId}/act`, 'POST', { choiceIndex: 1 })
  await web.app.waitForIdle()
  const approvals = (await api('finance/approvals')).approvals
  assert.equal(approvals.length, 1)
  assert.equal(approvals[0].amountCny, 2000)

  const finCard = feishuCards.filter(c => c.openId === 'ou_finance').at(-1)!.card
  assert.equal(finCard.recommendIndex, -1, '财务卡片不默认推荐已打款')

  // 财务在卡片填「还没付，等老板确认」 -> 状态仍为 pending_finance，绝不误标 paid，且卡片重新打开可继续点击已打款
  const empCountBeforeNote = feishuTexts.filter(m => m.openId === 'ou_emp').length
  const noteAct = feishuHandlers[0].handleCardAction({
    cardId: finCard.cardId,
    operatorOpenId: 'ou_finance',
    note: '还没付，等老板确认',
  })
  assert.equal(noteAct.toast.type, 'success')
  await web.app.waitForIdle()

  const afterNote = (await api('finance/approvals')).approvals[0]
  assert.equal(afterNote.status, 'pending_finance')
  assert.match(afterNote.voucherNote, /还没付，等老板确认/)
  assert.equal(feishuTexts.filter(m => m.openId === 'ou_emp').length, empCountBeforeNote, '普通备注不能误通知员工已打款')

  // 财务随后正式点击「已打款 / 已核销」 -> 成功结单并通知员工
  const paidAct = feishuHandlers[0].handleCardAction({
    cardId: finCard.cardId,
    operatorOpenId: 'ou_finance',
    choiceIndex: 0,
  })
  assert.equal(paidAct.toast.type, 'success')
  await web.app.waitForIdle()
  assert.equal((await api('finance/approvals')).approvals[0].status, 'paid')
  assert.match(feishuTexts.filter(m => m.openId === 'ou_emp').at(-1)!.text, /财务已打款\/核销/)
})

test('多轮上下文、员工直达逃生口、报价单附件诚实标注、显式紧急快车道与投递失败诚实回执', async t => {
  const seenContexts: Array<{ ctx: Record<string, unknown>, timeoutMs?: number }> = []
  let clarifyOnce = true
  const ctx = await setup(t, async req => {
    const data = req.contextData as Record<string, unknown>
    seenContexts.push({ ctx: data, timeoutMs: req.timeoutMs })
    if (clarifyOnce && !data.explicitBossRequest) {
      clarifyOnce = false
      return { ok: true, text: '```staff-decision\n{"action":"reply","topic":"老客户折扣","reply":"方便补一下客户名和金额吗？不清楚可以直接回复转老板。"}\n```' }
    }
    return {
      ok: true,
      text: '```staff-decision\n' + JSON.stringify({
        action: 'ask_boss',
        scenario: '综合请示',
        summary: String(data.employeeMessage || '').slice(0, 60),
        options: [{ label: '已知悉并处理', reply: '收到，马上跟进。', financeAction: 'none' }],
      }) + '\n```',
    }
  })
  const { api, feishuHandlers, feishuCards, feishuTexts } = ctx
  await api('feishu/start', 'POST')

  // 1) 多轮补齐与员工直达逃生口：第 1 轮 AI 自主追问不打扰老板，第 2 轮回复「不清楚，直接转老板」标明 explicitBossRequest 并呈报老板
  await feishuHandlers[0].handleIncomingMessage({ messageId: 'esc-1', openId: 'ou_emp2', text: '有个客户想改价，行不行？' })
  assert.equal(feishuCards.length, 0)
  await feishuHandlers[0].handleIncomingMessage({ messageId: 'esc-2', openId: 'ou_emp2', text: '不清楚，直接转老板' })
  assert.equal(feishuCards.length, 1)
  assert.equal(seenContexts.at(-1)!.ctx.explicitBossRequest, true)

  // 2) 报价单图片附件诚实标注：传 hasBinaryAttachments 且卡片提示未解析图内表格
  await feishuHandlers[0].handleIncomingMessage({
    messageId: 'att-1', openId: 'ou_emp3',
    text: '采购显示器报价 1800 元，请审批',
    attachments: ['image_key:img_quote_001'],
  })
  assert.equal(seenContexts.at(-1)!.ctx.hasBinaryAttachments, true)
  assert.match(feishuCards.at(-1)!.card.body, /已附图片\/文件附件（1 份）.*暂未自动解析图内表格/)

  // 3) 显式紧急快车道：即使触发普通限流（10分钟5次），/紧急 指令依然放行并立刻发红线紧急卡
  for (let i = 1; i <= 5; i++) {
    await feishuHandlers[0].handleIncomingMessage({ messageId: 'rl-' + i, openId: 'ou_emp4', text: `请示常规事 ${i} 可以吗？` })
  }
  const cardsBeforeRateBlock = feishuCards.length
  await feishuHandlers[0].handleIncomingMessage({ messageId: 'rl-6', openId: 'ou_emp4', text: '请示常规事 6 可以吗？' })
  assert.equal(feishuCards.length, cardsBeforeRateBlock, '普通请示第 6 次应被限流拦截')
  await feishuHandlers[0].handleIncomingMessage({ messageId: 'urg-1', openId: 'ou_emp4', text: '/紧急 线上生产服务器宕机了，业务打不开，需要立刻恢复' })
  assert.equal(feishuCards.length, cardsBeforeRateBlock + 1, '显式紧急指令必须绕过普通限流直达老板')
  assert.equal(feishuCards.at(-1)!.card.kind, 'decision_choice')
  assert.equal(feishuCards.at(-1)!.card.payload.urgent, true)

  // 4) 手机通知投递失败时（飞书推卡未返回消息 ID），如实回复员工未送达手机，绝不谎报
  clarifyOnce = false
  ctx.setFailCardPush(true)
  await feishuHandlers[0].handleIncomingMessage({ messageId: 'fail-1', openId: 'ou_emp5', text: '客户想申请优惠，能批吗？' })
  const honestReply = feishuTexts.filter(m => m.openId === 'ou_emp5').at(-1)!.text
  assert.match(honestReply, /手机推送暂未送达/)
})
