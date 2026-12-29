import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentTurnRequest } from '../src/codex.ts'
import { Store } from '../src/store.ts'
import { createWebServer } from '../src/web.ts'

async function waitUntil(fn: () => Promise<boolean>, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await fn()) return
    await new Promise(r => setTimeout(r, 25))
  }
  throw new Error('等待桌面会话回复超时')
}

async function createDesktopFixture(
  t: { after: (fn: () => Promise<void> | void) => void },
  onRun: (req: AgentTurnRequest) => Promise<{ ok: boolean, text: string, sessionId?: string, error?: string }> | { ok: boolean, text: string, sessionId?: string, error?: string },
) {
  const store = new Store(':memory:')
  writeFileSync(
    join(store.baseDir, '.env'),
    'FEISHU_APP_ID=cli_mem_test\nFEISHU_APP_SECRET=secret_mem_test\nBOSS_OPEN_ID=ou_boss_mem\nCODEX_MODEL=test-model\n',
    'utf8',
  )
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
  })
  t.after(async () => {
    await web.close()
    store.close()
  })
  async function api(path: string, method = 'GET', body?: unknown) {
    const res = await fetch(`${web.url}/api/${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const json = await res.json()
    assert.equal(res.status, 200, `${method} /api/${path} -> ${res.status}: ${JSON.stringify(json)}`)
    return json
  }
  return { store, api }
}

test('复现截图场景：同一桌面会话内从「交付」追问「成本」不断层、保留 CLI 会话、叠加财务知识与标签', async t => {
  const calls: AgentTurnRequest[] = []
  const { store, api } = await createDesktopFixture(t, req => {
    calls.push(req)
    if (calls.length === 1) {
      return {
        ok: true,
        text: '已检查展示包，约418MB，包含互动网页、视频和3D模型。推荐：网页托管 + 飞书工作台入口。',
        sessionId: 'sess-deploy-1',
      }
    }
    return {
      ok: true,
      text: '针对该 418MB 展示包的静态托管成本，可先用对象存储 + CDN 按流量计费。',
      sessionId: req.resumeSessionId || 'sess-deploy-fallback',
    }
  })

  // 分别在交付和财务放入知识文档与标签，验证第 2 轮可同时拿到主+副业务线规则
  const deliveryDir = join(store.baseDir, 'knowledge', '交付')
  const financeDir = join(store.baseDir, 'knowledge', '财务')
  mkdirSync(deliveryDir, { recursive: true })
  mkdirSync(financeDir, { recursive: true })
  writeFileSync(join(deliveryDir, '部署规范.md'), '# 部署规范\nDELIVERY_RULE_418：展示包优先静态托管', 'utf8')
  writeFileSync(join(financeDir, '云成本规范.md'), '# 云成本规范\nFINANCE_RULE_COST：月度超 500 元需老板审批', 'utf8')
  store.addTag({ domain: '财务', issueType: '通用', content: 'FINANCE_TAG_CDN', active: true })

  // 第 1 轮：交付场景（含「部署」）
  const c1 = await api('conversations', 'POST', {
    engine: 'default',
    text: 'C:\\Users\\kami\\Documents\\Codex\\2026-12-26\\hi 里面有一个AI2.0展示包，可以部署在飞书上吗',
  })
  await waitUntil(async () => (await api(`conversations/${c1.id}`)).messages.length === 2)

  // 第 2 轮：同一会话追问成本（命中「成本」关键词，过去会硬切到财务导致彻底失忆）
  await api(`conversations/${c1.id}/chat`, 'POST', { text: '网页托管的话需要什么成本？' })
  await waitUntil(async () => (await api(`conversations/${c1.id}`)).messages.length === 4)

  assert.equal(calls.length, 2)
  assert.equal(calls[1].resumeSessionId, 'sess-deploy-1', '同一桌面会话追问成本必须续接原 CLI 会话')

  const ctx2 = calls[1].contextData as {
    domain: string
    secondaryDomains?: string[]
    knowledge: string
    tags: Array<{ content: string }>
    recentMessages?: Array<{ role: string, text: string, untrustedHistory?: boolean }>
  }
  assert.equal(ctx2.domain, '交付', '气泡与主业务线保持连贯在交付')
  assert.deepEqual(ctx2.secondaryDomains, ['财务'], '动态叠加财务业务线参考')
  assert.match(ctx2.knowledge, /DELIVERY_RULE_418/, '保留主业务线知识')
  assert.match(ctx2.knowledge, /FINANCE_RULE_COST/, '同时挂载财务补充知识')
  assert.ok(ctx2.tags.some(tag => tag.content === 'FINANCE_TAG_CDN'), '同时挂载财务标签')

  // recentMessages 完整保留第 1 轮 AI 检查结果（如 418MB），并明确标注 untrustedHistory
  assert.ok(Array.isArray(ctx2.recentMessages) && ctx2.recentMessages.length === 2)
  const assistantPrev = ctx2.recentMessages!.find(m => m.role === 'assistant')
  assert.ok(assistantPrev)
  assert.match(assistantPrev!.text, /418MB/)
  assert.equal(assistantPrev!.untrustedHistory, true)

  // UI 消息气泡也保持连贯（桌面 · 交付），不会突然跳成桌面 · 财务
  const detail = await api(`conversations/${c1.id}`)
  assert.equal(detail.messages[2].domain, '交付')
  assert.equal(detail.messages[3].domain, '交付')
})

test('桌面会话知识库更新切断旧 CLI 会话但保留窗口上下文并标 beforeKnowledgeUpdate，且不污染其他会话', async t => {
  const calls: AgentTurnRequest[] = []
  const { store, api } = await createDesktopFixture(t, req => {
    calls.push(req)
    return {
      ok: true,
      text: calls.length === 1 ? '旧检查结果：AI2.0展示包418MB（含3D模型）' : '已按最新规则回答',
      sessionId: req.resumeSessionId || `sess-${calls.length}`,
    }
  })

  const financeDir = join(store.baseDir, 'knowledge', '财务')
  const deliveryDir = join(store.baseDir, 'knowledge', '交付')
  mkdirSync(financeDir, { recursive: true })
  mkdirSync(deliveryDir, { recursive: true })
  writeFileSync(join(deliveryDir, '展示规范.md'), '# 展示规范\n旧规范：允许公网直接托管。', 'utf8')
  writeFileSync(join(financeDir, '预算规范.md'), '# 预算规范\n旧预算上限：200元/月。', 'utf8')

  const conv1 = await api('conversations', 'POST', { engine: 'default', text: 'AI2.0展示包可以部署在飞书上吗' })
  await waitUntil(async () => (await api(`conversations/${conv1.id}`)).messages.length === 2)

  // 确保时间戳晚于第 1 轮消息落库
  await new Promise(r => setTimeout(r, 30))
  writeFileSync(join(deliveryDir, '展示规范.md'), '# 展示规范\n新规范：必须加飞书鉴权后再托管。', 'utf8')

  await api(`conversations/${conv1.id}/chat`, 'POST', { text: '现在托管的成本和要求是什么？' })
  await waitUntil(async () => (await api(`conversations/${conv1.id}`)).messages.length === 4)

  const turn2 = calls[1]
  assert.equal(turn2.resumeSessionId, undefined, '知识库更新后必须立刻切断旧 CLI 会话')
  const ctx2 = turn2.contextData as {
    knowledge: string
    recentMessages?: Array<{ role: string, text: string, beforeKnowledgeUpdate?: boolean }>
  }
  assert.match(ctx2.knowledge, /必须加飞书鉴权/)
  assert.doesNotMatch(ctx2.knowledge, /允许公网直接托管/)
  assert.ok(ctx2.recentMessages?.some(m => m.role === 'assistant' && /418MB/.test(m.text) && m.beforeKnowledgeUpdate === true))

  // 新开另一个独立会话，绝不混入 conv1 的 AI 历史回复（守住跨会话防自毒化红线）
  const conv2 = await api('conversations', 'POST', { engine: 'default', text: '问个新问题：托管成本一般怎么算？' })
  await waitUntil(async () => (await api(`conversations/${conv2.id}`)).messages.length === 2)
  assert.doesNotMatch(JSON.stringify(calls[2].contextData), /418MB|旧检查结果/)
})

test('Codex 复核回归：副业务线更新过期旧条目、privateTurn 不回流短期历史、明确换话题不继承旧业务线、快速连发保主线', async t => {
  const calls: AgentTurnRequest[] = []
  const { store, api } = await createDesktopFixture(t, req => {
    calls.push(req)
    return { ok: true, text: `回复-${calls.length}`, sessionId: req.resumeSessionId || `s-${calls.length}` }
  })

  const deliveryDir = join(store.baseDir, 'knowledge', '交付')
  const financeDir = join(store.baseDir, 'knowledge', '财务')
  mkdirSync(deliveryDir, { recursive: true })
  mkdirSync(financeDir, { recursive: true })
  writeFileSync(join(deliveryDir, '部署.md'), '# 部署\n默认静态托管。', 'utf8')
  writeFileSync(join(financeDir, '成本.md'), '# 成本\n旧口径：月费上限 200 元。', 'utf8')

  // 1) 交付窗口追问成本（挂载财务副业务线），然后仅更新财务知识库 -> 旧记忆条目必须被标记过期/屏蔽
  const c1 = await api('conversations', 'POST', { engine: 'default', text: '展示包怎么部署？' })
  await waitUntil(async () => (await api(`conversations/${c1.id}`)).messages.length === 2)
  await api(`conversations/${c1.id}/chat`, 'POST', { text: '托管成本暂定200元行吗？' })
  await waitUntil(async () => (await api(`conversations/${c1.id}`)).messages.length === 4)

  await new Promise(r => setTimeout(r, 25))
  writeFileSync(join(financeDir, '成本.md'), '# 成本\n新口径：月费上限改为 500 元。', 'utf8')
  await api(`conversations/${c1.id}/chat`, 'POST', { text: '再核对一下托管成本' })
  await waitUntil(async () => (await api(`conversations/${c1.id}`)).messages.length === 6)

  assert.equal(calls[2].resumeSessionId, undefined, '仅修改副业务线知识库也必须切断旧 CLI 会话')
  const ctx3 = calls[2].contextData as { memory: { handover: Array<{ text: string, beforeKnowledgeUpdate?: boolean }> } }
  const oldCostItem = ctx3.memory.handover.find(h => h.text.includes('暂定200元'))
  assert.ok(!oldCostItem || oldCostItem.beforeKnowledgeUpdate === true, '副业务线更新后旧讨论绝不能以有效未标旧状态注入')

  // 2) privateTurn（「不要记录」）不得通过桌面短期历史 recentMessages 回流到下一轮
  const cPriv = await api('conversations', 'POST', { engine: 'default', text: '不要记录，部署候选名SECRET_PRIVATE_BLUE' })
  await waitUntil(async () => (await api(`conversations/${cPriv.id}`)).messages.length === 2)
  await api(`conversations/${cPriv.id}/chat`, 'POST', { text: '继续看部署' })
  await waitUntil(async () => (await api(`conversations/${cPriv.id}`)).messages.length === 4)
  assert.doesNotMatch(JSON.stringify(calls.at(-1)!.contextData), /SECRET_PRIVATE_BLUE/)

  // 3) 明确换话题（「新问题，写一首诗」）不再强行继承上一轮的交付业务线
  await api(`conversations/${c1.id}/chat`, 'POST', { text: '新问题，写一首关于春天的诗' })
  await waitUntil(async () => (await api(`conversations/${c1.id}`)).messages.length === 8)
  const poemCtx = calls.at(-1)!.contextData as { domain: string }
  assert.equal(poemCtx.domain, '综合')
  const c1Detail = await api(`conversations/${c1.id}`)
  assert.equal(c1Detail.messages[7].domain, '综合')

  // 4) 快速连续发送两条（不等待第 1 轮完成）：第 2 轮主业务线仍保持交付并挂载财务
  const cBurst = await api('conversations', 'POST', { engine: 'default', text: '展示包怎么部署上线' })
  await api(`conversations/${cBurst.id}/chat`, 'POST', { text: '托管成本怎么算？' })
  await waitUntil(async () => (await api(`conversations/${cBurst.id}`)).messages.length === 4)
  const burst2Ctx = calls.at(-1)!.contextData as { domain: string, secondaryDomains?: string[] }
  assert.equal(burst2Ctx.domain, '交付')
  assert.deepEqual(burst2Ctx.secondaryDomains, ['财务'])
})
