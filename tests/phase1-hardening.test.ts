import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { LarkSdkTransport } from '../src/feishu.ts'
import type { Handlers, UserNameLookupResult } from '../src/feishu.ts'
import type { FeishuApprovalSyncResult } from '../src/feishu-approval.ts'
import { readFeishuApprovalCapability } from '../src/feishu-approval.ts'
import { Inbox } from '../src/inbox.ts'
import { Outbox } from '../src/outbox.ts'
import { runStartupRecovery } from '../src/recovery.ts'
import { Store } from '../src/store.ts'
import type { PendingCard } from '../src/store.ts'
import { createWebServer } from '../src/web.ts'

const envDefaults = `FEISHU_APP_ID=cli_test_phase1
FEISHU_APP_SECRET=secret-phase1
BOSS_OPEN_ID=ou_boss
FINANCE_OPEN_ID=ou_fin
FINANCE_NAME=林财务
STAFF_WHITELIST_JSON=[]
REDLINE_AMOUNT_CNY=5000
`

test('Phase 1: 空正文同源 POST 不再触发 415（restart / permissions / approvals check / refresh-name）', async t => {
  const store = new Store(':memory:')
  writeFileSync(join(store.baseDir, '.env'), envDefaults)
  const web = await createWebServer({
    port: 0,
    store,
    feishuFetch: (async (url: string | URL) => {
      const target = String(url)
      if (target.includes('tenant_access_token')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tok' }), { status: 200 })
      }
      return new Response(JSON.stringify({
        code: 0,
        data: {
          scopes: [
            { scope_name: 'im:message:send_as_bot', grant_status: 1, scope_type: 'tenant' },
            { scope_name: 'im:message.p2p_msg:readonly', grant_status: 1, scope_type: 'tenant' },
            { scope_name: 'contact:user.base:readonly', grant_status: 1, scope_type: 'tenant' },
          ],
        },
      }), { status: 200 })
    }) as typeof fetch,
  })
  t.after(async () => {
    await web.close()
    store.close()
  })

  const headers = { Origin: web.url }
  const restartRes = await fetch(web.url + '/api/system/restart', { method: 'POST', headers })
  assert.equal(restartRes.status, 200, '空正文 POST /api/system/restart 不应返回 415')

  const permsRes = await fetch(web.url + '/api/feishu/permissions', { method: 'POST', headers })
  assert.equal(permsRes.status, 200, '空正文 POST /api/feishu/permissions 不应返回 415')
  const perms = await permsRes.json() as { ok: boolean }
  assert.equal(perms.ok, true)
  // 权限体检发现未开通 approval:approval 后，应自动持久化 permission_missing
  assert.equal(readFeishuApprovalCapability(k => store.getMeta(k), 'cli_test_phase1').state, 'permission_missing')

  const checkRes = await fetch(web.url + '/api/approvals/feishu/check', { method: 'POST', headers })
  assert.equal(checkRes.status, 200)

  const refreshRes = await fetch(web.url + '/api/people/ou_emp1/refresh-name', { method: 'POST', headers })
  assert.equal(refreshRes.status, 200)

  // 未列入白名单的普通写接口空正文仍返回 415
  const configRes = await fetch(web.url + '/api/config', { method: 'POST', headers })
  assert.equal(configRes.status, 415)
})

test('Phase 1: 飞书审批留痕 99991672 自动熔断且不阻断财务打款，恢复逻辑隔离可选同步', async t => {
  const store = new Store(':memory:')
  writeFileSync(join(store.baseDir, '.env'), envDefaults)
  const feishuHandlers: Handlers[] = []
  const feishuCards: Array<{ openId: string, card: PendingCard, messageId: string }> = []
  let approvalCalls = 0
  let syncMode: 'no_perm' | 'ok' = 'no_perm'

  const web = await createWebServer({
    port: 0,
    store,
    runner: {
      async run() {
        return {
          ok: true,
          text: '```staff-decision\n' + JSON.stringify({
            mode: 'ask_boss',
            scenario: '采购付款',
            summary: '采购耗材 800 元请付款',
            options: [
              { label: '同意付款800', reply: '同意采购并付款800元。', financeAction: 'approve_payment', authorizedAmountCny: 800 },
              { label: '暂缓', reply: '先暂缓。', financeAction: 'none' },
            ],
          }) + '\n```',
        }
      },
    },
    transportFactory: () => ({
      async start(h) { feishuHandlers.push(h) },
      async sendText() {},
      async sendCard(openId, card) {
        const messageId = 'om_' + card.cardId
        feishuCards.push({ openId, card, messageId })
        return messageId
      },
      async patchCard() {},
      async syncExternalApproval(input): Promise<FeishuApprovalSyncResult> {
        approvalCalls++
        if (syncMode === 'no_perm') {
          return { status: 'rejected', permissionDenied: true, reason: '飞书应用缺少「审批」权限（approval:approval）' }
        }
        return { status: 'accepted', remoteId: input.instanceId, approvalCode: 'CODE_OK', instanceId: input.instanceId }
      },
      close() {},
    }),
  })
  t.after(async () => {
    await web.close()
    store.close()
  })

  await fetch(web.url + '/api/feishu/start', { method: 'POST', headers: { Origin: web.url } })

  // 第 1 笔批准：探测到 99991672 权限缺失，触发熔断；但财务打款卡仍正常发出
  await feishuHandlers[0].handleIncomingMessage({ messageId: 'm-p1', openId: 'ou_e1', text: '采购耗材 800 元请付款' })
  const c1 = feishuCards.findLast(x => x.openId === 'ou_boss')!
  feishuHandlers[0].handleCardAction({ cardId: c1.card.cardId, operatorOpenId: 'ou_boss', choiceIndex: 0, messageId: c1.messageId })
  await web.app.waitForIdle()
  assert.equal(approvalCalls, 1)
  assert.equal(readFeishuApprovalCapability(k => store.getMeta(k), 'cli_test_phase1').state, 'permission_missing')
  assert.equal(feishuCards.filter(x => x.openId === 'ou_fin').length, 1, '财务打款卡必须独立送达')

  // 第 2 笔批准：熔断生效，不再向飞书发注定失败的审批同步请求，财务卡仍正常送达
  await feishuHandlers[0].handleIncomingMessage({ messageId: 'm-p2', openId: 'ou_e2', text: '再采购耗材 800 元请付款' })
  const c2 = feishuCards.findLast(x => x.openId === 'ou_boss')!
  feishuHandlers[0].handleCardAction({ cardId: c2.card.cardId, operatorOpenId: 'ou_boss', choiceIndex: 0, messageId: c2.messageId })
  await web.app.waitForIdle()
  assert.equal(approvalCalls, 1, '熔断后不应重复调用飞书审批接口')
  assert.equal(feishuCards.filter(x => x.openId === 'ou_fin').length, 2, '第 2 笔财务打款卡仍应正常送达')

  const apvResp = await (await fetch(web.url + '/api/approvals/feishu')).json() as {
    capability: { state: string }
    records: Array<{ recordId: string, syncState: string, permissionSkipped: boolean }>
    summary: { permissionSkipped: number, actionableFailed: number }
  }
  assert.equal(apvResp.capability.state, 'permission_missing')
  assert.equal(apvResp.summary.permissionSkipped, 2)
  assert.equal(apvResp.summary.actionableFailed, 0)
  assert.equal(apvResp.records[0].syncState, 'disabled')

  // 开通权限后，手动补发单条可自动恢复能力状态为 available
  syncMode = 'ok'
  const syncRes = await (await fetch(web.url + `/api/approvals/feishu/${apvResp.records[0].recordId}/sync`, {
    method: 'POST',
    headers: { Origin: web.url },
  })).json() as { ok: boolean }
  assert.equal(syncRes.ok, true)
  assert.equal(readFeishuApprovalCapability(k => store.getMeta(k), 'cli_test_phase1').state, 'available')
})

test('Phase 1: runStartupRecovery 隔离可选 feishu_approval_sync unknown，保留真实财务 unknown 保护', async t => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const inbox = new Inbox(store.db)
  const outbox = new Outbox(store.db)

  const card1: PendingCard = {
    cardId: 'card_p1_1',
    kind: 'decision_choice', targetOpenId: 'ou_boss', domain: '综合', issueType: '业务讨论',
    title: '普通拍板', body: '内容', options: ['同意'], recommendIndex: 0,
    payload: { title: '普通拍板', summary: '内容', keyPoints: [] },
    state: 'open', hopCount: 0,
  }
  store.createCard(card1)
  store.claimCard(card1.cardId, 'ou_boss', 0)
  const { record } = store.createApprovalAuditRecord({
    ownerOpenId: 'ou_boss', cardId: card1.cardId, domain: '综合', scenario: '延期',
    applicantOpenId: 'ou_emp', applicantName: '小王', amountCny: null, summary: '延期', bossDecision: '同意',
  })
  const { item: apvOut } = outbox.enqueue({
    effectKey: 'apv-unk-1', ownerId: 'ou_boss', aggregateId: record.recordId, aggregateVersion: 1,
    effectType: 'feishu_approval_sync', provider: 'feishu', accountId: 'cli_1', recipientId: 'ou_emp', payload: {},
  })
  const claim1 = outbox.beginSend(apvOut.id, 1000, true)!
  outbox.markUnknown(apvOut.id, claim1.leaseToken, '同步中断')

  const card2: PendingCard = {
    cardId: 'card_p1_2',
    kind: 'decision_choice', targetOpenId: 'ou_boss', domain: '财务', issueType: '资金审批',
    title: '财务拍板', body: '付款', options: ['同意'], recommendIndex: 0,
    payload: { title: '财务拍板', summary: '付款', keyPoints: [] },
    state: 'open', hopCount: 0,
  }
  store.createCard(card2)
  store.claimCard(card2.cardId, 'ou_boss', 0)
  const { approval } = store.createFinanceApproval({
    ownerOpenId: 'ou_boss', cardId: card2.cardId, domain: '财务', scenario: '打款',
    applicantOpenId: 'ou_emp', applicantName: '小王', amountCny: 900, summary: '打款',
    originalText: '请打款', evidenceLinks: [], bossDecision: '同意', financeOpenId: 'ou_fin', financeName: '财务',
  })
  const { item: finOut } = outbox.enqueue({
    effectKey: 'fin-unk-1', ownerId: 'ou_boss', aggregateId: approval.approvalId, aggregateVersion: 1,
    effectType: 'finance_dispatch', provider: 'feishu', accountId: 'cli_1', recipientId: 'ou_fin', payload: {},
  })
  const claim2 = outbox.beginSend(finOut.id, 1000, true)!
  outbox.markUnknown(finOut.id, claim2.leaseToken, '打款卡中断')

  const summary = outbox.summary('ou_boss')
  assert.equal(summary.unknown, 2)
  assert.equal(summary.needsReview, 1, 'needsReview 应排除可选 feishu_approval_sync')

  const resumed: string[] = []
  const report = await runStartupRecovery({
    ownerId: 'ou_boss', financeOpenId: 'ou_fin', store, inbox, outbox,
    async resumeDecidedCard(card) { resumed.push(card.cardId) },
    async replayFeishuInbox() {},
  })
  assert.deepEqual(resumed, [card1.cardId], '仅可选审批同步 unknown 时，应正常恢复拍板卡')
  assert.equal(report.manualReviewCards, 1, '真实财务卡 unknown 仍应转人工核对')
  assert.equal(store.getCard(card2.cardId)!.state, 'closed')
})

test('Phase 1: 员工姓名结构化诊断、来源优先级（手动备注永不被覆盖）与占位名自动升级回填', async t => {
  // 1) LarkSdkTransport.lookupUserName 精确分类 99991672 / 41050 / transient
  const transport = new LarkSdkTransport('cli_test_diag', 'sec_diag')
  let nextErr: unknown
  ;(transport as unknown as { client: unknown }).client = {
    contact: {
      v3: {
        user: {
          async get() { throw nextErr },
        },
      },
    },
  }
  nextErr = { response: { data: { code: 99991672, msg: 'no permission contact:user.base:readonly' } } }
  const r1 = await transport.lookupUserName('ou_diag_1', true)
  assert.equal(r1.status, 'no_scope')
  assert.equal(r1.code, 99991672)

  nextErr = { response: { data: { code: 41050, msg: 'no user authority' } } }
  const r2 = await transport.lookupUserName('ou_diag_2', true)
  assert.equal(r2.status, 'out_of_contact_range')
  assert.match(r2.reason || '', /通讯录权限范围/)

  nextErr = new Error('ETIMEDOUT')
  const r3 = await transport.lookupUserName('ou_diag_3', true)
  assert.equal(r3.status, 'transient')
  assert.equal(r3.retryable, true)

  // 2) 来源优先级：manual > feishu_contact > alias > placeholder，且占位名「员工A」支持自动回填升级
  const store = new Store(':memory:')
  writeFileSync(join(store.baseDir, '.env'), envDefaults)
  store.recordPerson('ou_emp_a', { role: 'staff', name: '员工A', whitelisted: false, allowedDomains: [] })
  assert.ok(store.listUnresolvedStaffIds().includes('ou_emp_a'), '占位名「员工A」应纳入未解析回填队列')

  // 别名可升级占位名
  assert.equal(store.setPersonName('ou_emp_a', 'Xu', 'alias'), true)
  assert.equal(store.getPersonName('ou_emp_a'), 'Xu')

  // 通讯录真名可升级别名
  assert.equal(store.setPersonName('ou_emp_a', '徐明', 'feishu_contact'), true)
  assert.equal(store.getPersonName('ou_emp_a'), '徐明')

  // 老板手动备注最高优先级，且后续通讯录/白名单/recordPerson 都不得覆盖
  assert.equal(store.setPersonName('ou_emp_a', '大徐', 'manual'), true)
  assert.equal(store.setPersonName('ou_emp_a', '徐明', 'feishu_contact'), false)
  assert.equal(store.setPersonName('ou_emp_a', 'Xu', 'alias'), false)
  store.recordPerson('ou_emp_a', { role: 'staff', name: '白名单旧名', whitelisted: true, allowedDomains: ['销售'] })
  assert.equal(store.getPersonName('ou_emp_a'), '大徐')

  // 3) Web 端 refresh-name 端点返回精准诊断并在通讯录范围放开后自动更新
  let lookupResult: UserNameLookupResult = {
    status: 'out_of_contact_range',
    code: 41050,
    reason: '该员工不在应用的「通讯录权限范围」内',
    retryable: false,
  }
  const web = await createWebServer({
    port: 0,
    store,
    transportFactory: () => ({
      async start() {},
      async sendText() {},
      async sendCard() { return 'om_1' },
      async patchCard() {},
      async lookupUserName() { return lookupResult },
      close() {},
    }),
  })
  t.after(async () => {
    await web.close()
    store.close()
  })

  await fetch(web.url + '/api/feishu/start', { method: 'POST', headers: { Origin: web.url } })
  store.recordPerson('ou_emp_b', { role: 'staff', name: '员工B', whitelisted: false, allowedDomains: [] })

  const failDiag = await (await fetch(web.url + '/api/people/ou_emp_b/refresh-name', {
    method: 'POST',
    headers: { Origin: web.url },
  })).json() as { ok: boolean, status: string, reason: string }
  assert.equal(failDiag.ok, false)
  assert.equal(failDiag.status, 'out_of_contact_range')
  assert.equal(store.getPersonProfile('ou_emp_b')?.nameLookupStatus, 'out_of_contact_range')

  lookupResult = { name: '林小美', status: 'ok', retryable: false }
  const okDiag = await (await fetch(web.url + '/api/people/ou_emp_b/refresh-name', {
    method: 'POST',
    headers: { Origin: web.url },
  })).json() as { ok: boolean, name: string }
  assert.equal(okDiag.ok, true)
  assert.equal(okDiag.name, '林小美')
  assert.equal(store.getPersonName('ou_emp_b'), '林小美')

  // 4) P1-06 + P2-10 回归：改名绝不误替换历史任务正文中的普通业务词；历史来源不明的非占位备注不被通讯录静默覆盖
  store.db.prepare(`INSERT INTO people_permissions(open_id, name, role, allowed_domains_json, updated_at, name_source)
    VALUES ('ou_legacy_fin', '财务', 'staff', '[]', datetime('now'), '')`).run()
  store.saveTask({
    id: 'task_fin_prose',
    parentId: null,
    domain: '财务',
    issueType: '进度汇报',
    risk: 'normal',
    ownerOpenId: 'ou_legacy_fin',
    ownerName: '财务',
    stateCard: '财务 · 进度汇报 · ou_legacy_fin\n核对财务报表，等待财务审批。',
    latestReport: '核对财务报表，等待财务审批。',
    evidenceLinks: [],
    verifyStatus: 'in_progress',
  })
  // 历史非占位名（name_source=''）不得被通讯录同步静默覆盖
  assert.equal(store.setPersonName('ou_legacy_fin', '李明', 'feishu_contact'), false)
  assert.equal(store.getPersonName('ou_legacy_fin'), '财务')
  // 老板手动改名为「王小明」后，owner_name 更新但正文「核对财务报表，等待财务审批。」必须完好无损
  assert.equal(store.setPersonName('ou_legacy_fin', '王小明', 'manual'), true)
  const taskAfter = store.listTasks(50).find(x => x.id === 'task_fin_prose')!
  assert.equal(taskAfter.ownerName, '王小明')
  assert.match(taskAfter.stateCard, /核对财务报表，等待财务审批/)
  assert.doesNotMatch(taskAfter.stateCard, /王小明报表/)
})
