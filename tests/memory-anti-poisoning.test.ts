import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentTurnRequest } from '../src/codex.ts'
import { BossAgentApp } from '../src/main.ts'
import { Store } from '../src/store.ts'
import { buildBusinessContext } from '../src/business-context.ts'
import { timeDecay } from '../src/memory-gate.ts'

const noopTransport = { async start() {}, async sendCard() { return '' }, async patchCard() {}, async sendText() {} }

test('防自毒化核心不变量：40 轮错误 AI 回答注入上下文数为 0，重复提问自动合并替代', async t => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const calls: AgentTurnRequest[] = []
  const app = new BossAgentApp(store, {
    async run(req) {
      calls.push(req)
      return { ok: true, text: '退换货期限是 30 天（错误旧答复）', sessionId: req.resumeSessionId || 'sess-' + calls.length }
    },
  }, noopTransport, { bossOpenId: 'boss' })

  for (let i = 0; i < 40; i++) {
    app.handleWebBossMessage('退换货期限是多少天？')
    await app.waitForIdle()
  }

  // 任何一轮模型上下文（handover + archive）都绝对不能包含 AI 自己编造的 "30 天"
  for (const call of calls) {
    const serialized = JSON.stringify(call.contextData)
    assert.doesNotMatch(serialized, /30 天|错误旧答复/)
  }

  // 重复提问 40 次自动替代旧条目，active 行数恒为 1（历史记录仍保留在 chat_messages）
  const activeCount = store.db.prepare("SELECT count(*) c FROM memory_items WHERE owner='boss' AND status='active'").get() as { c: number }
  const supersededCount = store.db.prepare("SELECT count(*) c FROM memory_items WHERE owner='boss' AND status='superseded'").get() as { c: number }
  assert.equal(activeCount.c, 1)
  assert.equal(supersededCount.c, 39)
  assert.equal(store.listChatMessages(100, 'boss').length, 80)
})

test('零人工干预：硬盘或知识库更新文档后，自动递增 epoch、切断旧会话、屏蔽更新前通用讨论', async t => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const calls: AgentTurnRequest[] = []
  const app = new BossAgentApp(store, {
    async run(req) {
      calls.push(req)
      return { ok: true, text: '已阅', sessionId: req.resumeSessionId || 's-' + calls.length }
    },
  }, noopTransport, { bossOpenId: 'boss' })

  const salesDir = join(store.baseDir, 'knowledge', '销售')
  mkdirSync(salesDir, { recursive: true })
  writeFileSync(join(salesDir, '退换货政策.md'), '# 退换货政策\n旧政策：支持 15 天无理由退货。', 'utf8')

  app.handleWebBossMessage('退换货期限是多少天？')
  await app.waitForIdle()
  app.handleWebBossMessage('退换货有没有其他要求？')
  await app.waitForIdle()
  assert.equal(calls[1].resumeSessionId, 's-1', '知识未变时正常续接会话')
  const epochBefore = store.memory.getKnowledgeEpoch('销售')

  // 直接修改硬盘上的知识库文档（零手工按钮、零 YAML）
  writeFileSync(join(salesDir, '退换货政策.md'), '# 退换货政策\n最新政策：自签收起 7 天内无理由退换货。', 'utf8')

  app.handleWebBossMessage('现在退换货期限是多少天？')
  await app.waitForIdle()
  const epochAfter = store.memory.getKnowledgeEpoch('销售')
  assert.equal(epochAfter, epochBefore + 1, '知识库文档改动自动递增 epoch')

  const last = calls.at(-1)!
  assert.equal(last.resumeSessionId, undefined, '知识库更新后必须立刻切断旧会话续接')
  const ctx = last.contextData as { knowledge: string, memory: { handover: unknown[], archive: unknown[] } }
  assert.match(ctx.knowledge, /7 天内无理由退换货/)
  assert.doesNotMatch(ctx.knowledge, /15 天/)
  // 更新前的无主体通用政策闲聊被自动屏蔽，无法干扰新知识库
  assert.equal(ctx.memory.handover.length, 0)
  assert.equal(ctx.memory.archive.length, 0)
})

test('上下文超限只读重试：优先裁剪历史记忆，绝不截断官方知识库正文', async t => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const salesDir = join(store.baseDir, 'knowledge', '销售')
  mkdirSync(salesDir, { recursive: true })
  const tailMarker = '核心条款-退换货7天最终标准'
  const longDoc = '# 退换货总则\n' + '说明条款。'.repeat(400) + '\n' + tailMarker
  writeFileSync(join(salesDir, '退换货总则.md'), longDoc, 'utf8')

  const calls: AgentTurnRequest[] = []
  const app = new BossAgentApp(store, {
    async run(req) {
      calls.push(req)
      if (calls.length === 1) return { ok: false, text: '', error: 'context_length_exceeded' }
      return { ok: true, text: '按 7 天执行', sessionId: 'ok-1' }
    },
  }, noopTransport, { bossOpenId: 'boss', codexAccess: 'read' })

  app.handleWebBossMessage('退换货总则里的最终标准是什么？')
  await app.waitForIdle()
  assert.equal(calls.length, 2)
  const retryCtx = calls[1].contextData as { knowledge: string, memory: { archive: unknown[] } }
  assert.match(retryCtx.knowledge, new RegExp(tailMarker), '重试时绝不能把知识库截断到 900 字导致尾部关键条款丢失')
  assert.equal(retryCtx.memory.archive.length, 0, '超限重试优先清空 archive 历史记忆')
})

test('长时间记忆保留 + 卡片拒绝自动排除 + 60 天时间衰减仍可召回老客户', async t => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  assert.ok(timeDecay(new Date(Date.now() - 180 * 86_400_000).toISOString()) >= 0.25, '长时间记忆保留最低底权不丢失')
  assert.ok(timeDecay(new Date().toISOString()) > timeDecay(new Date(Date.now() - 60 * 86_400_000).toISOString()))

  const calls: AgentTurnRequest[] = []
  let round = 0
  const app = new BossAgentApp(store, {
    async run(req) {
      calls.push(req)
      round++
      if (round === 1) {
        return {
          ok: true,
          text: '建议先给这个方案。\n```boss-card\n{"title":"临时方案","summary":"给A客户破例免运费"}\n```',
          sessionId: 's1',
        }
      }
      return { ok: true, text: '好的', sessionId: 's2' }
    },
  }, noopTransport, { bossOpenId: 'boss' })

  // 1) 卡片被老板点「拒绝/不存」后，该轮讨论自动从可召回记忆排除
  app.handleWebBossMessage('考虑给A客户破例免运费')
  await app.waitForIdle()
  const card = store.listOpenCards('boss')[0]
  assert.ok(card)
  app.handleCardAction({ operatorOpenId: 'boss', cardId: card.cardId, choiceIndex: 2 }, 'web')
  await app.waitForIdle()

  const built = buildBusinessContext({
    store,
    owner: 'boss',
    domain: '销售',
    issueType: '业务讨论',
    question: 'A客户运费怎么算？',
    engine: 'default',
  })
  assert.doesNotMatch(JSON.stringify(built.plan.memory), /破例免运费/)

  // 2) 老客户记忆即使 120 天后依然能自动召回（无需 90 天人工续期）
  const tOld = store.memory.topic('boss', '销售', '业务讨论', '客户星辰底价 18 万')
  store.memory.commit(store, tOld, 'src-old', '客户星辰底价 18 万', 'AI回复不应出现', { ok: true, text: 'AI回复不应出现' }, 'default', '')
  store.db.prepare("UPDATE memory_items SET created=? WHERE source='src-old'")
    .run(new Date(Date.now() - 120 * 86_400_000).toISOString())
  const recalled = buildBusinessContext({
    store,
    owner: 'boss',
    domain: '销售',
    issueType: '业务讨论',
    question: '客户星辰的底价是多少？',
    engine: 'default',
  })
  const memJson = JSON.stringify(recalled.plan.memory)
  assert.match(memJson, /底价 18 万/)
  assert.doesNotMatch(memJson, /AI回复不应出现/)
})

test('InterviewDesk 共用统一上下文装配器且自动感知知识库更新', async t => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const salesDir = join(store.baseDir, 'knowledge', '销售')
  mkdirSync(salesDir, { recursive: true })
  writeFileSync(join(salesDir, '退换货.md'), '# 退换货\n现行标准：7 天退换。', 'utf8')

  const calls: AgentTurnRequest[] = []
  const app = new BossAgentApp(store, {
    async run(req) {
      calls.push(req)
      return {
        ok: true,
        text: JSON.stringify({
          kind: 'question',
          question: '是否包含定制商品？',
          why: '确定适用范围',
          options: ['仅标品', '全部商品'],
          recommended: 0,
        }),
      }
    },
  }, noopTransport, { bossOpenId: 'boss' })

  app.handleWebBossMessage('/grill-me 梳理退换货售后SOP')
  await app.waitForIdle()
  assert.equal(calls.length, 1)
  const ctx = calls[0].contextData as { knowledge: string }
  assert.match(ctx.knowledge, /7 天退换/)
})
