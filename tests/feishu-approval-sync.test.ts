import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { buildExternalApprovalDefinition, buildExternalInstancePayload, isFeishuApprovalPermissionError } from '../src/feishu-approval.ts'
import type { FeishuApprovalSyncResult, FeishuExternalApprovalInput } from '../src/feishu-approval.ts'
import type { Handlers } from '../src/feishu.ts'
import { Store } from '../src/store.ts'
import type { PendingCard } from '../src/store.ts'
import { createWebServer } from '../src/web.ts'

const envDefaults = `FEISHU_APP_ID=cli_test_apv
FEISHU_APP_SECRET=private-secret-apv
BOSS_OPEN_ID=ou_boss
FINANCE_OPEN_ID=ou_fin
FINANCE_NAME=林财务
STAFF_WHITELIST_JSON=[]
REDLINE_AMOUNT_CNY=5000
`

test('飞书三方审批定义与实例构造：i18n 完整、实体 ID 严格唯一、权限错误精确识别', () => {
  const def = buildExternalApprovalDefinition('http://127.0.0.1:3188/#decisions')
  const defKeys = new Set(def.i18n_resources[0].texts.map(t => t.key))
  assert.ok(defKeys.has(def.approval_name))
  assert.ok(defKeys.has(def.group_name))
  assert.ok(defKeys.has(def.description))
  assert.ok(defKeys.has(def.external.biz_name))

  const payload = buildExternalInstancePayload('FEISHU_CODE_001', {
    instanceId: 'kairo_APV-20261217-001',
    approvalNo: 'APV-20261217-001',
    title: '员工A · 采购硬盘',
    domain: '综合',
    scenario: '采购硬盘',
    applicantOpenId: 'ou_emp1',
    applicantName: '员工A',
    approverOpenId: 'ou_boss',
    ccOpenIds: ['ou_fin', 'ou_boss', 'ou_emp1', 'ou_fin'],
    amountCny: 2000,
    summary: '申请采购硬盘 2000 元',
    bossDecision: '同意采购并安排打款 2000 元。',
    financeStatusText: '待财务打款',
    status: 'APPROVED',
    startTimeMs: 1700000000000,
    approvedTimeMs: 1700000010000,
    updateTimeMs: 1700000010000,
    linkUrl: 'http://127.0.0.1:3188/#decisions',
  })

  // 验证 instance_id / task_id / cc_id 互不重复（飞书官方硬要求）
  const ids = [payload.instance_id, ...payload.task_list.map(t => t.task_id), ...(payload.cc_list ?? []).map(c => c.cc_id)]
  assert.equal(new Set(ids).size, ids.length)
  assert.equal(payload.cc_list?.length, 1, '抄送人应去重且排除老板和申请人本人')
  assert.equal(payload.cc_list?.[0].open_id, 'ou_fin')
  assert.equal(payload.status, 'APPROVED')
  assert.equal(payload.update_mode, 'UPDATE')

  // 验证所有 @i18n@ 键都在 i18n_resources 中定义
  const i18nKeys = new Set(payload.i18n_resources[0].texts.map(t => t.key))
  assert.ok(i18nKeys.has(payload.title))
  assert.ok(i18nKeys.has(payload.user_name))
  for (const f of payload.form) {
    assert.ok(i18nKeys.has(f.name))
    assert.ok(i18nKeys.has(f.value))
  }

  assert.equal(isFeishuApprovalPermissionError(99991672), true)
  assert.equal(isFeishuApprovalPermissionError(0, 'network timeout'), false)
})

test('全量审批通过自动同步飞书三方审批留痕：非资金/资金/财务打款更新、拒绝不同步、断网补发与无权限重试', async t => {
  const store = new Store(':memory:')
  writeFileSync(join(store.baseDir, '.env'), envDefaults)

  const feishuHandlers: Handlers[] = []
  const feishuCards: Array<{ openId: string, card: PendingCard, messageId: string }> = []
  const syncedCalls: Array<{ input: FeishuExternalApprovalInput, cachedCode?: string }> = []
  let syncMode: 'ok' | 'retryable' | 'no_perm' = 'ok'

  const web = await createWebServer({
    port: 0,
    store,
    runner: {
      async run(req) {
        const msg = String((req.contextData as { employeeMessage?: string }).employeeMessage || '')
        if (msg.includes('硬盘')) {
          return {
            ok: true,
            text: '```staff-decision\n' + JSON.stringify({
              mode: 'ask_boss',
              scenario: '采购硬盘付款',
              summary: '采购硬盘 2000 元请付款',
              options: [
                { label: '同意付款2000', reply: '同意采购并安排打款2000元。', financeAction: 'approve_payment', authorizedAmountCny: 2000 },
                { label: '暂缓采购', reply: '暂缓采购，先核实。', financeAction: 'none' },
              ],
            }) + '\n```',
          }
        }
        return {
          ok: true,
          text: '```staff-decision\n' + JSON.stringify({
            mode: 'ask_boss',
            scenario: '延期发货请示',
            summary: '老客户申请延迟一天发货',
            options: [
              { label: '同意延期发货', reply: '同意延迟一天发货，请同步客户。', financeAction: 'none' },
              { label: '拒绝延期', reply: '不同意延期，按原计划发出。', financeAction: 'none' },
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
      async syncExternalApproval(input, cachedApprovalCode): Promise<FeishuApprovalSyncResult> {
        syncedCalls.push({ input, cachedCode: cachedApprovalCode })
        if (syncMode === 'retryable') return { status: 'retryable', reason: '网络超时' }
        if (syncMode === 'no_perm') return { status: 'rejected', reason: '飞书应用缺少「审批」权限（approval:approval）' }
        return {
          status: 'accepted',
          remoteId: input.instanceId,
          approvalCode: cachedApprovalCode || 'FEISHU_EXT_CODE_999',
          instanceId: input.instanceId,
        }
      },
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

  await api('feishu/start', 'POST')

  // 1) 普通非资金请示：老板拍板同意 -> 自动同步为飞书已通过留痕并抄送财务
  await feishuHandlers[0].handleIncomingMessage({ messageId: 'm-1', openId: 'ou_emp1', text: '老客户申请延迟一天发货，能批吗？' })
  const c1 = feishuCards.at(-1)!
  feishuHandlers[0].handleCardAction({ cardId: c1.card.cardId, operatorOpenId: 'ou_boss', choiceIndex: 0, messageId: c1.messageId })
  await web.app.waitForIdle()

  assert.equal(syncedCalls.length, 1)
  assert.equal(syncedCalls[0].input.status, 'APPROVED')
  assert.equal(syncedCalls[0].input.applicantOpenId, 'ou_emp1')
  assert.equal(syncedCalls[0].input.approverOpenId, 'ou_boss')
  assert.deepEqual(syncedCalls[0].input.ccOpenIds, ['ou_fin'])
  assert.equal(store.getMeta('feishu_ext_approval_code:cli_test_apv'), 'FEISHU_EXT_CODE_999')

  // 2) 老板拒绝请示 -> 绝不伪造「已通过」留痕
  await feishuHandlers[0].handleIncomingMessage({ messageId: 'm-2', openId: 'ou_emp2', text: '客户又想延迟两天发货，行不行？' })
  const c2 = feishuCards.at(-1)!
  feishuHandlers[0].handleCardAction({ cardId: c2.card.cardId, operatorOpenId: 'ou_boss', choiceIndex: 1, messageId: c2.messageId })
  await web.app.waitForIdle()
  assert.equal(syncedCalls.length, 1, '拒绝的请示不应创建已通过的飞书审批留痕')

  // 3) 资金付款请示：拍板通过后同步留痕并回写财务台账 + CSV；财务打款后同实例自动增量更新
  await feishuHandlers[0].handleIncomingMessage({ messageId: 'm-3', openId: 'ou_emp3', text: '采购服务器硬盘 2000 元，请批付款' })
  const c3 = feishuCards.at(-1)!
  feishuHandlers[0].handleCardAction({ cardId: c3.card.cardId, operatorOpenId: 'ou_boss', choiceIndex: 0, messageId: c3.messageId })
  await web.app.waitForIdle()

  assert.equal(syncedCalls.length, 2)
  assert.equal(syncedCalls[1].cachedCode, 'FEISHU_EXT_CODE_999', '后续调用应复用已缓存的飞书审批定义 Code')
  assert.equal(syncedCalls[1].input.amountCny, 2000)
  assert.equal(syncedCalls[1].input.financeStatusText, '待财务打款')

  const finList = store.listFinanceApprovals('ou_boss')
  assert.equal(finList.length, 1)
  assert.equal(finList[0].feishuInstanceId, syncedCalls[1].input.instanceId)
  const csv = await (await fetch(web.url + '/api/finance/approvals.csv')).text()
  assert.match(csv, new RegExp(finList[0].feishuInstanceId!))

  // 财务标记已打款 -> 同一 instanceId 自动更新财务状态
  await api(`finance/approvals/${finList[0].approvalId}/status`, 'POST', { status: 'paid', voucherNote: '招行回单 888' })
  assert.equal(syncedCalls.length, 3)
  assert.equal(syncedCalls[2].input.instanceId, syncedCalls[1].input.instanceId)
  assert.match(syncedCalls[2].input.financeStatusText || '', /已打款.*招行回单 888/)

  // 4) 网络抖动失败 -> 持久化 Outbox 排队，恢复后自动补发成功
  syncMode = 'retryable'
  await feishuHandlers[0].handleIncomingMessage({ messageId: 'm-4', openId: 'ou_emp4', text: '客户申请延后一天发样品，可以吗？' })
  const c4 = feishuCards.at(-1)!
  feishuHandlers[0].handleCardAction({ cardId: c4.card.cardId, operatorOpenId: 'ou_boss', choiceIndex: 0, messageId: c4.messageId })
  await web.app.waitForIdle()

  let auditList = await api('approvals/feishu')
  const rec4 = auditList.records.find((r: { applicantOpenId: string }) => r.applicantOpenId === 'ou_emp4')
  assert.equal(rec4.syncState, 'pending')

  syncMode = 'ok'
  await web.app.drainOutbox({ ignoreSchedule: true })
  auditList = await api('approvals/feishu')
  assert.equal(auditList.records.find((r: { recordId: string }) => r.recordId === rec4.recordId).syncState, 'synced')

  // 5) 未开通 approval:approval 权限 -> 标记 failed 不死循环，开通后一键 /api/approvals/feishu/:id/sync 补发成功
  syncMode = 'no_perm'
  await feishuHandlers[0].handleIncomingMessage({ messageId: 'm-5', openId: 'ou_emp5', text: '客户申请延迟半天发货，行不行？' })
  const c5 = feishuCards.at(-1)!
  feishuHandlers[0].handleCardAction({ cardId: c5.card.cardId, operatorOpenId: 'ou_boss', choiceIndex: 0, messageId: c5.messageId })
  await web.app.waitForIdle()

  auditList = await api('approvals/feishu')
  const rec5 = auditList.records.find((r: { applicantOpenId: string }) => r.applicantOpenId === 'ou_emp5')
  assert.equal(rec5.syncState, 'failed')
  assert.match(rec5.syncError, /approval:approval/)

  syncMode = 'ok'
  const retried = await api(`approvals/feishu/${rec5.recordId}/sync`, 'POST', {})
  assert.equal(retried.ok, true)
  assert.equal(retried.record.syncState, 'synced')
})
