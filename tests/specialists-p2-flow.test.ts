import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import type { AgentTurnRequest, AgentTurnResult } from '../src/codex.ts'
import {
  desensitizeProfileForLearning,
  enforceRedlineByteCap,
  sanitizeTextForExternalLearning,
} from '../src/specialists/onboarding.ts'
import { OFFICE_MCP_PLUGIN_ID } from '../src/specialists/office-bridge.ts'
import { Store } from '../src/store.ts'
import { createWebServer } from '../src/web.ts'
import type { WebOptions } from '../src/web.ts'

const DEFAULT_ENV = `FEISHU_APP_ID=cli_p2_test
FEISHU_APP_SECRET=secret_p2_test
BOSS_OPEN_ID=ou_boss_p2
STAFF_WHITELIST_JSON=[]
CODEX_MODEL=test-model
`

async function waitUntil(fn: () => Promise<boolean>, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await fn()) return
    await new Promise(r => setTimeout(r, 25))
  }
  throw new Error('等待 P2 异步任务完成超时')
}

async function createP2Fixture(
  t: TestContext,
  onRun: (req: AgentTurnRequest) => Promise<AgentTurnResult> | AgentTurnResult,
  options: WebOptions = {},
) {
  const store = new Store(':memory:')
  writeFileSync(join(store.baseDir, '.env'), DEFAULT_ENV, 'utf8')
  const web = await createWebServer({
    port: 0,
    store,
    runner: { async run(req) { return await onRun(req) } },
    transportFactory: () => ({
      async start() {},
      async sendText() {},
      async sendCard(_, card) { return 'om_' + card.cardId },
      async patchCard() {},
      close() {},
    }),
    ...options,
  })
  t.after(async () => {
    await web.close()
    store.close()
  })
  async function api(path: string, method = 'GET', body?: unknown, expected = 200) {
    const res = await fetch(`${web.url}/api/${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const json = await res.json()
    assert.equal(res.status, expected, `${method} /api/${path} -> ${res.status}: ${JSON.stringify(json)}`)
    return json
  }
  return { web, store, api }
}

test('脱敏器彻底剥离公司全称、信用代码、手机、邮箱、银行卡，且红线文档严控 4KB 上限', () => {
  const raw = '星辰智造科技有限公司，税号 91440300MA5ABCDE12，法人手机 13812345678，邮箱 boss@xingchen.cn，对公账户 6222021234567890123'
  const cleaned = sanitizeTextForExternalLearning(raw)
  assert.equal(cleaned.text.includes('星辰智造'), false)
  assert.equal(cleaned.text.includes('91440300MA5ABCDE12'), false)
  assert.equal(cleaned.text.includes('13812345678'), false)
  assert.equal(cleaned.text.includes('boss@xingchen.cn'), false)
  assert.equal(cleaned.text.includes('6222021234567890123'), false)
  assert.equal(cleaned.count >= 5, true)

  // 纯主体类型描述不被误伤
  const pureEntity = sanitizeTextForExternalLearning('一人有限责任公司，一般纳税人')
  assert.equal(pureEntity.text.includes('一人有限责任公司'), true)

  const profile = desensitizeProfileForLearning('cn-finance', {
    industry: '软件研发',
    region: '浙江杭州滨江区',
    taxpayer: '一般纳税人（6%服务）高新技术企业',
    focus: '无票支出与星辰智造科技有限公司分红',
  })
  assert.equal(profile.keywords.includes('增值税'), true)
  assert.equal(profile.keywords.includes('研发费用加计扣除'), true)
  assert.equal(JSON.stringify(profile).includes('星辰智造'), false)

  // 红线文档超 4KB 自动裁切并二次脱敏
  const oversized = '# 红线\n联系人 13987654321\n' + '- 红线条款测试内容用于验证自动截断边界。\n'.repeat(160)
  const capped = enforceRedlineByteCap(oversized)
  assert.equal(Buffer.byteLength(capped, 'utf8') <= 4096, true)
  assert.equal(capped.includes('13987654321'), false)
})

test('5 轮交互式 Grill 建档、脱敏自动学习（含官方法源与指纹刷新）与离线兜底', async t => {
  const captured: AgentTurnRequest[] = []
  const verifiedCalls: Array<{ specialistId: string, keywords: readonly string[] }> = []

  const { api } = await createP2Fixture(
    t,
    req => {
      captured.push(req)
      const ctx = req.contextData as { desensitizedProfile?: unknown, question?: string }
      if (ctx.desensitizedProfile) {
        return {
          ok: true,
          text: JSON.stringify({
            policyDoc: '# 深圳软件法务法规政策\n\n| 法规 | 文号 | 效力 | 来源 | 核验日期 |\n| :--- | :--- | :--- | :--- | :--- |\n| 中华人民共和国公司法 | 主席令第十五号 | 现行有效 | [全国人大网](https://flk.npc.gov.cn/detail2.html?Id=mock) | 2026-12-23 |\n\n## 待人工复核项\n- 深圳南山区当年社平工资基数待复核。',
            redlineDoc: '# 中国法务红线\n- 赔偿上限不得超合同额\n- 拒绝背靠背付款\n' + '- 补充红线条目测试\n'.repeat(220),
          }),
        }
      }
      return { ok: true, text: `法务答复: ${ctx.question}`, sessionId: `sess_p2_${captured.length}` }
    },
    {
      verifyOfficialSources: async input => {
        verifiedCalls.push(input)
        return {
          ok: true,
          verifiedAt: '2026-12-23',
          degraded: false,
          warnings: [],
          records: [{
            source: 'npc',
            sourceName: '全国人大网',
            title: '中华人民共和国公司法',
            docNumber: '主席令第十五号',
            issuer: '全国人民代表大会常务委员会',
            status: '现行有效',
            publishDate: '2023-12-29',
            effectiveDate: '2024-07-01',
            url: 'https://flk.npc.gov.cn/detail2.html?Id=mock',
            verifiedAt: '2026-12-23',
          }],
        }
      },
    },
  )

  // 1) 启用 cn-legal 并发起一轮对话建立 CLI 会话
  await api('specialists/cn-legal/config', 'PATCH', { enabled: true })
  const conv = await api('specialists/cn-legal/conversations', 'POST', { text: '初始法务咨询' })
  await waitUntil(async () => (await api(`specialists/cn-legal/conversations/${conv.id}`)).messages.length === 2)

  // 2) 启动 5 轮 Grill 建档并在第 1 轮塞入敏感隐私信息测试脱敏
  const g1 = await api('specialists/cn-legal/grill/start', 'POST', {})
  assert.equal(g1.grill.round, 1)
  assert.equal(g1.grill.totalRounds, 5)
  assert.equal(g1.grill.currentQuestion.chips.length > 0, true)

  const g2 = await api('specialists/cn-legal/grill/answer', 'POST', {
    answer: '星辰智造科技有限公司 B2B 软件 SaaS，老板手机 13812345678',
  })
  assert.equal(g2.completed, false)
  assert.equal(g2.grill.round, 2)

  const g3 = await api('specialists/cn-legal/grill/answer', 'POST', { answer: '广东深圳南山区' })
  assert.equal(g3.grill.round, 3)

  // 第 3 轮支持提前完成建档
  const gDone = await api('specialists/cn-legal/grill/answer', 'POST', {
    answer: '有限责任公司，认缴待实缴',
    finishEarly: true,
  })
  assert.equal(gDone.completed, true)
  assert.equal(gDone.grill, null)
  assert.equal(gDone.specialist.knowledge[0].content.includes('广东深圳南山区'), true)

  // 3) 触发脱敏自动学习：验证不泄漏隐私、调用官方法源、落盘 02/03 且 03 <= 4KB
  await api('specialists/cn-legal/learn', 'POST', {})
  await waitUntil(async () => {
    const d = await api('specialists/cn-legal')
    return !d.learning && d.specialist.profile.learnedAt > 0
  })

  assert.equal(verifiedCalls.length, 1)
  assert.equal(verifiedCalls[0].specialistId, 'cn-legal')
  assert.equal(verifiedCalls[0].keywords.includes('公司法'), true)

  const learnReq = captured.find(r => (r.contextData as { desensitizedProfile?: unknown })?.desensitizedProfile)
  assert.ok(learnReq)
  const learnPayload = JSON.stringify(learnReq)
  assert.equal(learnPayload.includes('星辰智造'), false)
  assert.equal(learnPayload.includes('13812345678'), false)
  assert.equal(learnPayload.includes('广东深圳南山区'), true)
  assert.equal(learnPayload.includes('主席令第十五号'), true)

  const detail = await api('specialists/cn-legal')
  assert.equal(detail.specialist.knowledgeFilled, 3)
  assert.equal(detail.specialist.profile.sourceMode, 'hybrid')
  assert.equal(detail.specialist.profile.verifiedSourcesCount, 1)
  assert.equal(detail.specialist.profile.redactedCount >= 2, true)
  const redlineDoc = detail.specialist.knowledge.find((k: { name: string }) => k.name === '03-红线审查清单.md')
  assert.equal(redlineDoc.bytes <= 4096, true)

  // 4) 学习完成后，原有会话指纹已失效，下一轮对话必须丢弃旧 resumeSessionId
  await api(`specialists/cn-legal/conversations/${conv.id}/chat`, 'POST', { text: '按新知识包复查合同' })
  await waitUntil(async () => (await api(`specialists/cn-legal/conversations/${conv.id}`)).messages.length === 4)
  const lastChatReq = captured[captured.length - 1]
  assert.equal(lastChatReq.resumeSessionId, undefined)
})

test('OfficeCLI 内置插件按需隔离绑定：默认关闭，仅勾选的专业助手可见，不污染通用扩展列表', async t => {
  const captured: AgentTurnRequest[] = []
  const { api } = await createP2Fixture(t, req => {
    captured.push(req)
    return { ok: true, text: '已核对 Office 工具' }
  })

  // 1) 通用扩展列表不含 plugin:office-cli，专业助手可选 MCP 列表包含且默认未勾选
  const globalExt = await api('extensions')
  assert.equal(globalExt.entries.some((e: { id: string }) => e.id === OFFICE_MCP_PLUGIN_ID), false)

  const legalBefore = await api('specialists/cn-legal')
  assert.equal(legalBefore.availableMcps.some((m: { id: string }) => m.id === OFFICE_MCP_PLUGIN_ID), true)
  assert.deepEqual(legalBefore.specialist.optionalMcpIds, [])
  assert.equal(typeof legalBefore.officeStatus?.available, 'boolean')

  // 2) 仅给法务勾选 plugin:office-cli，财务保持空绑定
  await api('specialists/cn-legal/config', 'PATCH', {
    enabled: true,
    optionalMcpIds: [OFFICE_MCP_PLUGIN_ID],
  })
  await api('specialists/cn-finance/config', 'PATCH', {
    enabled: true,
    optionalMcpIds: [],
  })

  const c1 = await api('specialists/cn-legal/conversations', 'POST', { text: '检查 Office 工具状态' })
  await waitUntil(async () => (await api(`specialists/cn-legal/conversations/${c1.id}`)).messages.length === 2)

  const c2 = await api('specialists/cn-finance/conversations', 'POST', { text: '财务只算毛利' })
  await waitUntil(async () => (await api(`specialists/cn-finance/conversations/${c2.id}`)).messages.length === 2)

  const legalCtx = captured[0].contextData as { kairoTools?: Array<{ name: string }> }
  const finCtx = captured[1].contextData as { kairoTools?: Array<{ name: string }> }
  assert.equal(Array.isArray(legalCtx.kairoTools), true)
  assert.equal(legalCtx.kairoTools!.some(tool => tool.name === 'office_edit_copy'), true)
  assert.equal(legalCtx.kairoTools!.some(tool => tool.name === 'office_view'), true)
  assert.equal(finCtx.kairoTools, undefined)
})
