import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { AgentTurnRequest } from '../src/codex.ts'
import type { FeishuTransport, Handlers } from '../src/feishu.ts'
import { checkAutoForbidden, classifyFinanceNote, isUrgentIncident } from '../src/knowledge.ts'
import { BossAgentApp } from '../src/main.ts'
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

test('P0-1 财务终态与版本锁：迟到回执不复活已付单、并发补发不双开、旧财务卡无法覆盖终态、409 版本冲突与 >1000 序号递增', async t => {
  const store = new Store(':memory:')
  t.after(() => store.close())

  // 1) 验证 SQLite 默认 busy_timeout 已开启（>0）
  assert.ok(Number(store.db.prepare('PRAGMA busy_timeout').get()?.timeout) >= 1000)

  // 2) 每日 >1000 笔财务单号按整数递增不冲突
  const baseCard = {
    cardId: 'c-999',
    kind: 'decision_choice' as const,
    targetOpenId: 'ou_boss',
    domain: '财务' as const,
    issueType: '资金审批' as const,
    title: 't',
    body: 'b',
    options: ['ok'],
    recommendIndex: 0,
    payload: { title: 't', summary: 's', keyPoints: [] },
    state: 'done' as const,
    hopCount: 0,
  }
  store.createCard(baseCard)
  const first = store.createFinanceApproval({
    ownerOpenId: 'ou_boss', cardId: 'c-999', domain: '财务', scenario: '报销',
    applicantOpenId: 'ou_emp', applicantName: '员工A', amountCny: 100,
    summary: '报销', originalText: '报销100元', evidenceLinks: [], bossDecision: '同意',
  }).approval
  const prefix = first.approvalId.slice(0, -3)
  store.db.prepare('UPDATE finance_approvals SET approval_id=? WHERE approval_id=?').run(prefix + '999', first.approvalId)
  const second = store.createFinanceApproval({
    ownerOpenId: 'ou_boss', cardId: 'c-1000', domain: '财务', scenario: '报销',
    applicantOpenId: 'ou_emp', applicantName: '员工A', amountCny: 200,
    summary: '报销', originalText: '报销200元', evidenceLinks: [], bossDecision: '同意',
  }).approval
  assert.equal(second.approvalId, prefix + '1000')
  const third = store.createFinanceApproval({
    ownerOpenId: 'ou_boss', cardId: 'c-1001', domain: '财务', scenario: '报销',
    applicantOpenId: 'ou_emp', applicantName: '员工A', amountCny: 300,
    summary: '报销', originalText: '报销300元', evidenceLinks: [], bossDecision: '同意',
  }).approval
  assert.equal(third.approvalId, prefix + '1001')

  // 3) 场景 A：发送财务卡延迟返回，期间老板将审批单标为 paid -> 迟到回执绝不能把 paid 复活成 pending_finance
  const sentCards: PendingCard[] = []
  const patchedCards: Array<{ id: string, state: string }> = []
  const sentTexts: Array<{ to: string, text: string }> = []
  let releaseFirstSend!: (id: string) => void
  let sendCount = 0
  const transport: FeishuTransport = {
    async start() {},
    async sendText(to, text) { sentTexts.push({ to, text }); return { status: 'accepted' } },
    async sendCard(_, card) {
      sentCards.push(card)
      sendCount++
      if (sendCount === 1) {
        return new Promise<string>(resolve => { releaseFirstSend = resolve })
      }
      return 'om_' + card.cardId
    },
    async patchCard(id, card) { patchedCards.push({ id, state: card.state }); return { status: 'accepted' } },
  }
  const app = new BossAgentApp(store, { async run() { return { ok: false, text: '' } } }, transport, {
    bossOpenId: 'ou_boss', financeOpenId: 'ou_finance', financeName: '财务小李',
  })

  const delayedDispatch = app.dispatchFinanceApproval(second.approvalId)
  await until(() => sentCards.length === 1)
  const paidRes = await app.setFinanceApprovalStatus(second.approvalId, 'paid', '老板电话确认已打款', 'ou_boss')
  assert.equal(paidRes.ok, true)
  assert.equal(store.getFinanceApprovalById(second.approvalId)!.status, 'paid')

  // 迟到的飞书发送回执返回 -> 审批单必须仍是 paid，且刚送达的外部卡片已被刷新为已完成/已失效不可再点
  releaseFirstSend('om_late_card')
  await delayedDispatch
  assert.equal(store.getFinanceApprovalById(second.approvalId)!.status, 'paid')
  assert.ok(patchedCards.some(p => p.id === 'om_late_card' && (p.state === 'done' || p.state === 'closed')))

  // 终态不可再次修改
  const illegalReopen = await app.setFinanceApprovalStatus(second.approvalId, 'returned', '试图退回已付单', 'ou_boss')
  assert.equal(illegalReopen.ok, false)
  assert.equal(illegalReopen.reason, 'terminal')

  // 4) 场景 B：并发补发同一张审批单 -> 只有最新一张财务卡有效，旧卡被原子关闭且操作被拒
  const [r1, r2] = await Promise.all([
    app.dispatchFinanceApproval(third.approvalId),
    app.dispatchFinanceApproval(third.approvalId),
  ])
  assert.equal(r1.ok, true)
  assert.equal(r2.ok, true)
  const openFinCards = store.db.prepare(
    "SELECT card_id FROM pending_cards WHERE state='open' AND json_extract(payload_json,'$.financeApproval.approvalId')=?",
  ).all(third.approvalId) as Array<{ card_id: string }>
  assert.equal(openFinCards.length, 1, '并发补发后数据库最多只能有 1 张 open 财务卡')

  const activeCardId = store.getFinanceApprovalById(third.approvalId)!.financeCardId!
  const allThirdCards = sentCards.filter(c => c.payload.financeApproval?.approvalId === third.approvalId)
  assert.equal(allThirdCards.length, 2)
  const oldCard = allThirdCards.find(c => c.cardId !== activeCardId)!
  const newCard = allThirdCards.find(c => c.cardId === activeCardId)!

  // 新卡确认已付 -> 成功
  const okPaid = app.handleCardAction({ operatorOpenId: 'ou_finance', cardId: newCard.cardId, choiceIndex: 0 })
  assert.equal(okPaid.toast.type, 'success')
  await app.waitForIdle()
  assert.equal(store.getFinanceApprovalById(third.approvalId)!.status, 'paid')

  // 旧卡尝试退回 -> 被拒绝，绝不把 paid 改回 returned，也不发矛盾通知给员工
  const textsBeforeOld = sentTexts.length
  const staleAct = app.handleCardAction({ operatorOpenId: 'ou_finance', cardId: oldCard.cardId, choiceIndex: 1 })
  assert.equal(staleAct.toast.type, 'warning')
  await app.waitForIdle()
  assert.equal(store.getFinanceApprovalById(third.approvalId)!.status, 'paid')
  assert.equal(sentTexts.length, textsBeforeOld)
})

test('P0-2 确定性资金授权：退费/奖金禁自动、AI 隐藏付款字段被拦截、AI 幻觉金额被纠偏、财务备注永不误标已付且留存审计', async t => {
  // 1) 词表一致性与备注防误判
  assert.equal(checkAutoForbidden('申请退费300元').forbidden, true)
  assert.equal(checkAutoForbidden('申请发放奖金300元').forbidden, true)
  assert.equal(checkAutoForbidden('申请提成结款500元').forbidden, true)
  assert.equal(classifyFinanceNote('还在等银行回单'), 'note')
  assert.equal(classifyFinanceNote('回单还没收到'), 'note')

  const store = new Store(':memory:')
  t.after(() => store.close())
  const seenCards: PendingCard[] = []
  const transport: FeishuTransport = {
    async start() {},
    async sendText() { return { status: 'accepted' } },
    async sendCard(_, card) { seenCards.push(card); return 'om_' + card.cardId },
    async patchCard() { return { status: 'accepted' } },
  }

  let mode: 'down' | 'contradict' | 'hallucinate' = 'down'
  const app = new BossAgentApp(store, {
    async run() {
      if (mode === 'down') return { ok: false, text: '', error: '模型不可用' }
      if (mode === 'contradict') {
        return {
          ok: true,
          text: '```staff-decision\n' + JSON.stringify({
            mode: 'ask_boss',
            scenario: '账户付款',
            summary: '员工申请付款300元',
            options: [{ label: '先排查，不付款', reply: '先排查，不付款', financeAction: 'approve_payment', authorizedAmountCny: 999 }],
          }) + '\n```',
        }
      }
      return {
        ok: true,
        text: '```staff-decision\n' + JSON.stringify({
          mode: 'ask_boss',
          scenario: '账户付款',
          summary: '员工申请付款300元',
          options: [{ label: '同意付款', reply: '同意按申请付款。', financeAction: 'approve_payment', authorizedAmountCny: 999 }],
        }) + '\n```',
      }
    },
  }, transport, { bossOpenId: 'ou_boss', financeOpenId: 'ou_finance', financeName: '财务小李' })

  // 2) AI 断线时员工发「申请退费300元」-> 绝不默认推荐「同意按此处理」
  await app.handleIncomingMessage({ messageId: 'm-down', openId: 'ou_emp', text: '申请退费300元' })
  const downCard = seenCards.at(-1)!
  assert.doesNotMatch(downCard.options[0], /同意按此处理/)
  assert.equal(downCard.payload.staffRequest?.autoForbidden, true)

  // 3) AI 返回与按钮矛盾的 financeAction=approve_payment + 999 -> 被确定性清理，点选后绝不生成财务单
  mode = 'contradict'
  await app.handleIncomingMessage({ messageId: 'm-contra', openId: 'ou_emp', text: '申请付款300元' })
  const contraCard = seenCards.at(-1)!
  assert.doesNotMatch(contraCard.body, /999/)
  app.handleCardAction({ operatorOpenId: 'ou_boss', cardId: contraCard.cardId, choiceIndex: 0 })
  await app.waitForIdle()
  assert.equal(store.listFinanceApprovals('ou_boss').length, 0)

  // 4) AI 幻觉金额 999 vs 员工申请 300 -> 纠偏为 300 并在卡片可见展示；财务填「还在等银行回单」不标已付且多次备注保留审计
  mode = 'hallucinate'
  await app.handleIncomingMessage({ messageId: 'm-hallu', openId: 'ou_emp', text: '申请付款300元' })
  const halluCard = seenCards.at(-1)!
  assert.match(halluCard.body, /同步财务付款 ¥300/)
  assert.doesNotMatch(halluCard.body, /999/)
  app.handleCardAction({ operatorOpenId: 'ou_boss', cardId: halluCard.cardId, choiceIndex: 0 })
  await app.waitForIdle()

  const approvals = store.listFinanceApprovals('ou_boss')
  assert.equal(approvals.length, 1)
  assert.equal(approvals[0].amountCny, 300)

  const finCard = seenCards.at(-1)!
  app.handleCardAction({ operatorOpenId: 'ou_finance', cardId: finCard.cardId, note: '还在等银行回单' })
  await app.waitForIdle()
  assert.equal(store.getFinanceApprovalById(approvals[0].approvalId)!.status, 'pending_finance')

  app.handleCardAction({ operatorOpenId: 'ou_finance', cardId: finCard.cardId, note: '招行回单 889900 已拿到' })
  await app.waitForIdle()
  assert.equal(store.getFinanceApprovalById(approvals[0].approvalId)!.status, 'pending_finance')
  const actionLogs = store.db.prepare("SELECT count(*) c FROM raw_events WHERE event_type='card.action.trigger' AND event_id LIKE ?")
    .get('card:' + finCard.cardId + '%') as { c: number }
  assert.equal(actionLogs.c, 2, '多次财务备注应保留全部审计记录')

  // 点击按钮「已打款 / 已核销」后才标 paid，且保留前面填写的水单备注
  app.handleCardAction({ operatorOpenId: 'ou_finance', cardId: finCard.cardId, choiceIndex: 0 })
  await app.waitForIdle()
  const finalFin = store.getFinanceApprovalById(approvals[0].approvalId)!
  assert.equal(finalFin.status, 'paid')
  assert.match(finalFin.voucherNote, /招行回单 889900/)
})

test('P0-5 & P0-7 & P1-8：断网拍板不假成功不污染学习、done 不被 patchCard 抛错改写、紧急断线直通、红线豁免限流、自动规则二次核对', async t => {
  const store = new Store(':memory:')
  const envPath = join(store.baseDir, '.env')
  writeFileSync(envPath, 'FEISHU_APP_ID=cli_test\nFEISHU_APP_SECRET=sec\nBOSS_OPEN_ID=ou_boss\nSTAFF_WHITELIST_JSON=[]\nREDLINE_AMOUNT_CNY=5000\n')

  const handlers: Handlers[] = []
  let feishuSendCount = 0
  let failPatch = false
  let pauseRuleDuringAi: (() => void) | undefined

  const web = await createWebServer({
    port: 0,
    store,
    runner: {
      async run(req: AgentTurnRequest) {
        if (pauseRuleDuringAi) {
          const fn = pauseRuleDuringAi
          pauseRuleDuringAi = undefined
          fn()
          const rules = (req.contextData as { activeAutoRules?: Array<{ id: string }> }).activeAutoRules ?? []
          if (rules.length) {
            return { ok: true, text: '```staff-decision\n' + JSON.stringify({ mode: 'auto', autoRuleId: rules[0].id }) + '\n```' }
          }
        }
        const msg = String((req.contextData as { employeeMessage?: string }).employeeMessage || '')
        if (msg.includes('服务器断线')) {
          return {
            ok: true,
            text: '```staff-decision\n' + JSON.stringify({
              action: 'urgent',
              scenario: '服务器断线告警',
              summary: '员工报告服务器断线、网络波动异常',
              assessment: '生产可用性风险，建议立即排查',
              options: [{ label: '立刻排查', reply: '立刻拉运维排查并每10分钟同步进展。' }],
            }) + '\n```',
          }
        }
        return {
          ok: true,
          text: '```staff-decision\n' + JSON.stringify({
            mode: 'ask_boss',
            scenario: '常规折扣',
            summary: '客户申请95折',
            options: [{ label: '同意95折', reply: '同意按95折成交。' }],
          }) + '\n```',
        }
      },
    },
    transportFactory: () => ({
      async start(h) { handlers.push(h) },
      async sendText() { feishuSendCount++; return { status: 'accepted' } },
      async sendCard(_, card) { return 'om_' + card.cardId },
      async patchCard() {
        if (failPatch) throw new Error('patch failed')
        return { status: 'accepted' }
      },
      close() {},
    }),
  })
  t.after(async () => { await web.close(); store.close() })

  async function api(path: string, method = 'GET', body?: unknown, expected = 200) {
    const res = await fetch(web.url + '/api/' + path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    assert.equal(res.status, expected)
    return res.json()
  }

  await api('feishu/start', 'POST')

  // 1) 员工发「服务器断线，网络波动异常」（无问号无请示词）-> 必须命中紧急直通，生成 redline_alert，且禁偏好学习
  assert.equal(isUrgentIncident('服务器断线，网络波动异常'), true)
  await handlers[0].handleIncomingMessage({ messageId: 'u-net-1', openId: 'ou_emp', text: '服务器断线，网络波动异常' })
  const urgentCard = store.listCards(50, 'ou_boss').find(c => c.title.includes('紧急请示'))!
  assert.ok(urgentCard, '「服务器断线，网络波动异常」必须生成紧急请示卡而非静默归档')
  assert.equal(urgentCard.kind, 'decision_choice')
  assert.equal(urgentCard.payload.urgent, true)
  assert.equal(urgentCard.payload.staffRequest?.autoForbidden, true)

  // 拍板紧急卡 -> 绝不记录到 staff_preferences，且 patchCard 抛错也不能把 done 改写成 closed
  failPatch = true
  await api(`cards/${urgentCard.cardId}/act`, 'POST', { choiceIndex: 0 })
  await web.app.waitForIdle()
  failPatch = false
  assert.equal(store.getCard(urgentCard.cardId)!.state, 'done', 'patchCard 失败不能把已提交的 done 改写为 closed')
  assert.equal(store.listStaffPreferences('ou_boss').length, 0, '紧急事件绝不进入自动偏好学习')

  // 2) 飞书断开后老板在 Web 拍板普通员工请示 -> 真实投递 0 次，卡片如实提示未送达，且不计入自动学习
  await handlers[0].handleIncomingMessage({ messageId: 'm-disc-1', openId: 'ou_emp', text: '老客户申请95折，能批吗？' })
  const discCard = store.listOpenCards('ou_boss')[0]
  assert.ok(discCard)
  await api('feishu/stop', 'POST')
  const sendsBeforeOfflineAct = feishuSendCount
  await api(`cards/${discCard.cardId}/act`, 'POST', { choiceIndex: 0 })
  await web.app.waitForIdle()
  assert.equal(feishuSendCount, sendsBeforeOfflineAct, '飞书断开时实际发送次数应为 0')
  const finishedDisc = store.getCard(discCard.cardId)!
  assert.match(finishedDisc.body, /未能送达|未计入自动学习/)
  assert.equal(store.listStaffPreferences('ou_boss').length, 0, '未送达的回复绝不能计入自动偏好学习')

  // 3) 恢复飞书后：员工连发 5 次普通请示触发限流，第 6 次发真紧急停服事故 -> 必须豁免限流建紧急卡
  await api('feishu/start', 'POST')
  const activeHandler = handlers.at(-1)!
  for (let i = 1; i <= 5; i++) {
    await activeHandler.handleIncomingMessage({ messageId: 'rl-n-' + i, openId: 'ou_rl_emp', text: `普通问题 ${i} 行不行？` })
  }
  const openBeforeRed = store.listOpenCards('ou_boss').length
  await activeHandler.handleIncomingMessage({ messageId: 'rl-red-6', openId: 'ou_rl_emp', text: '生产服务器突然停服崩溃，客户全部掉线！' })
  assert.equal(store.listOpenCards('ou_boss').length, openBeforeRed + 1, '真紧急事件必须豁免普通限流')

  // 4) 自动规则在 AI 运行期间被老板暂停 -> 返回 mode=auto 时二次核对拦截，绝不自动回复员工，改为发决策卡
  const { pref } = store.recordStaffChoice('ou_boss', '销售', '常规折扣', '同意95折', '同意按95折成交。', '样本')
  store.setStaffPreferenceStatus('ou_boss', pref.id, 'auto')
  const sendsBeforePausedRule = feishuSendCount
  const openBeforePausedRule = store.listOpenCards('ou_boss').length
  pauseRuleDuringAi = () => { store.setStaffPreferenceStatus('ou_boss', pref.id, 'paused') }
  await activeHandler.handleIncomingMessage({ messageId: 'auto-race-1', openId: 'ou_emp2', text: '老客户申请95折，能批吗？' })
  assert.equal(store.listOpenCards('ou_boss').length, openBeforePausedRule + 1, '规则已被暂停时应回退发决策卡而非自动发送')
  assert.equal(store.getStaffPreference('ou_boss', pref.id)!.autoCount, 0)
  // 员工仅收到“已收到，已转老板确认”的常规回执，绝不会收到自动批准原话
  assert.equal(feishuSendCount, sendsBeforePausedRule + 1)

  // 5) Web API 财务状态更新 409 版本冲突保护
  const apv = store.createFinanceApproval({
    ownerOpenId: 'ou_boss', cardId: 'fin-ver-card', domain: '财务', scenario: '报销',
    applicantOpenId: 'ou_emp', applicantName: '员工A', amountCny: 500,
    summary: '差旅', originalText: '差旅500', evidenceLinks: [], bossDecision: '同意',
  }).approval
  await api(`finance/approvals/${apv.approvalId}/status`, 'POST', { status: 'paid', expectedVersion: 999 }, 409)
  const okVer = await api(`finance/approvals/${apv.approvalId}/status`, 'POST', { status: 'paid', expectedVersion: apv.version }, 200)
  assert.equal(okVer.ok, true)
  assert.equal(okVer.approval.status, 'paid')
  await api(`finance/approvals/${apv.approvalId}/status`, 'POST', { status: 'returned', expectedVersion: okVer.approval.version }, 409)
})

test('P0-6 & P0-8 微信仅聊天绝不误批卡片 + 切换老板身份防跨账号错发', async (t: TestContext) => {
  const store = new Store(':memory:')
  const envPath = join(store.baseDir, '.env')
  writeFileSync(envPath, 'FEISHU_APP_ID=cli_test\nFEISHU_APP_SECRET=sec\nBOSS_OPEN_ID=ou_boss_a\nSTAFF_WHITELIST_JSON=[]\nREDLINE_AMOUNT_CNY=5000\nCARD_NOTIFY_CHANNEL=weixin\n')

  const wxAccount = { user: 'boss_wx_a', bot: 'kairo_bot', token: 'tok', base: WX_BASE }
  const wxInbox: WxMessage[] = []
  const wxSent: Array<{ user: string, text: string }> = []
  const wxApi: WxApi = {
    async qr() { return { key: 'k', content: 'qr' } },
    async poll() { return { status: 'confirmed', account: wxAccount } },
    async updates() { return { cursor: 'c1', messages: wxInbox.splice(0) } },
    async send(_, m, text) { wxSent.push({ user: m.user, text }) },
  }
  const feishuSentCards: Array<{ openId: string, cardId: string }> = []

  const web = await createWebServer({
    port: 0,
    store,
    weixinApi: wxApi,
    runner: { async run() { return { ok: true, text: '纯聊天回复' } } },
    transportFactory: () => ({
      async start() {},
      async sendText() { return { status: 'accepted' } },
      async sendCard(openId, card) { feishuSentCards.push({ openId, cardId: card.cardId }); return 'om_' + card.cardId },
      async patchCard() { return { status: 'accepted' } },
      close() {},
    }),
  })
  t.after(async () => { await web.close(); store.close() })

  async function api(path: string, method = 'GET', body?: unknown) {
    const res = await fetch(web.url + '/api/' + path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return res.json()
  }

  await api('weixin/login', 'POST', { engine: 'default' })
  await until(async () => (await api('weixin')).status === 'connected')

  // 创建普通低风险卡 A（含历史遗留 wx: messageId 兼容测试）
  store.createCard({
    cardId: 'card-a',
    messageId: 'wx:card-a',
    kind: 'decision_choice',
    targetOpenId: 'ou_boss_a',
    domain: '销售',
    issueType: '卡点求助',
    title: '普通折扣卡 A',
    body: '卡 A',
    options: ['同意', '拒绝'],
    recommendIndex: 0,
    payload: { title: 'A', summary: 'A', keyPoints: [] },
    state: 'open',
    hopCount: 0,
  })

  // 老板在微信发送「1」「#1 1」「审批通过」均作为普通聊天回复，绝不拍板或修改任何业务卡片
  wxInbox.push(
    { id: 'wx-chat-1', user: wxAccount.user, text: '1', context: 'ctx-a' },
    { id: 'wx-chat-2', user: wxAccount.user, text: '#1 1', context: 'ctx-a' },
    { id: 'wx-chat-3', user: wxAccount.user, text: '审批通过', context: 'ctx-a' },
  )
  await until(() => wxSent.length === 3)
  assert.equal(store.getCard('card-a')!.state, 'open', '微信纯聊天通道绝不能触发业务卡片拍板')

  // 历史遗留 wx: 卡片仍可在桌面端正常拍板结单，且不会回推微信
  const webAct = await api('cards/card-a/act', 'POST', { choiceIndex: 0 })
  assert.equal(webAct.ok, true)
  await web.app.waitForIdle()
  assert.equal(store.getCard('card-a')!.state, 'done')
  assert.equal(wxSent.length, 3, '结单历史遗留 wx: 卡片不应再推送微信')

  // P0-8：切换老板身份到 ou_boss_b 后，列表与在途任务严格隔离，不看到 ou_boss_a 的卡片
  store.createCard({
    cardId: 'card-b',
    kind: 'decision_choice',
    targetOpenId: 'ou_boss_a',
    domain: '销售',
    issueType: '卡点求助',
    title: '普通折扣卡 B',
    body: '卡 B',
    options: ['同意', '拒绝'],
    recommendIndex: 0,
    payload: { title: 'B', summary: 'B', keyPoints: [] },
    state: 'open',
    hopCount: 0,
  })
  const oldApp = web.app
  await api('config', 'POST', { bossOpenId: 'ou_boss_b' })
  await api('feishu/start', 'POST')
  const stateB = await api('state')
  assert.equal(stateB.cards.some((c: PendingCard) => c.cardId === 'card-b'), false, '切换老板后列表不应暴露旧老板卡片')
  // 旧 app 实例若仍尝试触发通知，应被 owner 校验拦截，既不发新老板飞书也不发微信
  const feishuBeforeCrossOwner = feishuSentCards.length
  const wxBeforeCrossOwner = wxSent.length
  await oldApp.handleIncomingMessage({ messageId: 'stale-emp', openId: 'ou_emp', text: '服务器断线，网络波动异常' })
  assert.equal(feishuSentCards.length, feishuBeforeCrossOwner, '旧老板闭包绝不能向新老板飞书发送卡片')
  assert.equal(wxSent.length, wxBeforeCrossOwner, '旧老板闭包绝不能向微信发送任何业务通知')
})
