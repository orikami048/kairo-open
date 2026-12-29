import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { crc32 } from 'node:zlib'
import type { AgentTurnRequest, AgentTurnResult } from '../src/codex.ts'
import { FEISHU_MCP_PLUGIN_ID } from '../src/extensions/feishu-mcp-loader.ts'
import { SpecialistRegistry } from '../src/specialists/registry.ts'
import { Store } from '../src/store.ts'
import { createWebServer } from '../src/web.ts'
import type { WebOptions } from '../src/web.ts'

const SECRET = 'super-secret-token-for-spec-test'
const DEFAULT_ENV = `FEISHU_APP_ID=cli_spec_test
FEISHU_APP_SECRET=${SECRET}
BOSS_OPEN_ID=ou_boss_a
STAFF_WHITELIST_JSON=[]
CODEX_MODEL=test-model
`

async function waitUntil(fn: () => Promise<boolean>, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await fn()) return
    await new Promise(r => setTimeout(r, 25))
  }
  throw new Error('等待异步专业助手回复超时')
}

async function createFixture(
  t: TestContext,
  onRun: (req: AgentTurnRequest) => Promise<AgentTurnResult> | AgentTurnResult,
  options: WebOptions = {},
  env = DEFAULT_ENV,
) {
  const store = new Store(':memory:')
  const base = store.baseDir
  writeFileSync(join(base, '.env'), env, 'utf8')
  const feishuSent: string[] = []
  const web = await createWebServer({
    port: 0,
    store,
    runner: {
      async run(req) {
        return await onRun(req)
      },
    },
    transportFactory: () => ({
      async start() {},
      async sendText(id, text) { feishuSent.push(`${id}:${text}`) },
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
  return { web, store, base, api, feishuSent }
}

test('声明式加载内置法务与财务插件，并支持零改代码扩展与跳过非法目录', t => {
  const dir = mkdtempSync(join(tmpdir(), 'kairo-spec-manifest-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  // 1) 内置目录校验
  const builtin = new SpecialistRegistry(dir)
  assert.deepEqual(builtin.ids().slice(0, 2), ['cn-legal', 'cn-finance'])
  const list = builtin.list('ou_boss', 'cli_1', () => 0)
  assert.equal(list[0].id, 'cn-legal')
  assert.equal(list[0].enabled, false)
  assert.equal(list[0].pinned, false)
  assert.equal(list[0].engine, 'default')
  assert.equal(list[1].id, 'cn-finance')
  assert.equal(list[1].engine, 'default')

  const legalDetail = builtin.detail('ou_boss', 'cli_1', 'cn-legal', 0)
  assert.deepEqual(legalDetail.optionalMcpIds, [])
  assert.equal(legalDetail.knowledge.find(k => k.name === '03-红线审查清单.md')?.maxBytes, 4 * 1024)

  // 2) 自定义声明目录：一个合法插件 + 一个含路径穿越的非法插件
  const customSpecRoot = join(dir, 'custom-specialists')
  mkdirSync(join(customSpecRoot, 'cn-hr'), { recursive: true })
  writeFileSync(join(customSpecRoot, 'cn-hr', 'role.md'), '# 中国人力用工助手\n专注绩效与组织合规。', 'utf8')
  writeFileSync(join(customSpecRoot, 'cn-hr', 'workflow.md'), '先结论后落地方案。', 'utf8')
  writeFileSync(join(customSpecRoot, 'cn-hr', 'manifest.json'), JSON.stringify({
    schemaVersion: 1,
    id: 'cn-hr',
    name: '中国公司人力顾问',
    shortName: '中国人力',
    badge: '人力',
    icon: 'briefcase',
    accent: 'stone',
    description: '薪酬绩效与劳动用工管理顾问',
    defaultEngine: 'default',
    roleFile: 'role.md',
    workflowFile: 'workflow.md',
    starterPrompts: ['帮我设计销售提成方案'],
    onboarding: {
      intro: '请填写团队规模与城市',
      questions: [{ id: 'city', label: '所在城市', placeholder: '上海' }],
    },
    capabilities: [],
    optionalBindings: [],
    reviewScopes: ['labor'],
    disclaimer: '仅供参考。',
  }), 'utf8')

  mkdirSync(join(customSpecRoot, 'bad-spec'), { recursive: true })
  writeFileSync(join(customSpecRoot, 'bad-spec', 'manifest.json'), JSON.stringify({
    schemaVersion: 1,
    id: 'bad-spec',
    name: '非法插件',
    shortName: '非法',
    badge: '坏',
    icon: 'scale',
    description: '越界路径',
    roleFile: '../escape.md',
    workflowFile: 'workflow.md',
    starterPrompts: ['x'],
    onboarding: { intro: 'x', questions: [{ id: 'a', label: 'a' }] },
    disclaimer: 'x',
  }), 'utf8')

  const custom = new SpecialistRegistry(dir, customSpecRoot)
  assert.deepEqual(custom.ids(), ['cn-hr'])
})

test('SQLite 兼容旧库迁移：保留历史通用会话并新增 specialist_id 隔离列', t => {
  const dir = mkdtempSync(join(tmpdir(), 'kairo-spec-migrate-'))
  const storesToClose: Store[] = []
  t.after(() => {
    for (const s of storesToClose) {
      try { s.close() } catch {}
    }
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch {}
  })

  // 分支 A：老版本旧库（CHECK 不含 dsh 且无 specialist_id）
  const dbPathA = join(dir, 'data-a', 'boss-agent.db')
  mkdirSync(join(dir, 'data-a'), { recursive: true })
  const legacyDbA = new DatabaseSync(dbPathA)
  legacyDbA.exec(`
    CREATE TABLE web_conversations (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, engine TEXT NOT NULL CHECK(engine IN ('default','agy','workbuddy')),
      title TEXT NOT NULL, updated TEXT NOT NULL
    );
    INSERT INTO web_conversations VALUES ('old-conv-1', 'ou_boss', 'default', '历史通用对话', '2026-01-01T00:00:00.000Z');
  `)
  legacyDbA.close()

  const store = new Store(dbPathA, join(dir, 'a'))
  storesToClose.push(store)

  // 历史会话完整保留
  const old = store.conversation('ou_boss', 'old-conv-1')
  assert.equal(old?.title, '历史通用对话')
  assert.equal(old?.specialistId, undefined)

  // 新建通用会话与专业助手会话互不串流
  const normal = store.createConversation('ou_boss', 'dsh', '普通聊天')
  const legal = store.createConversation('ou_boss', 'default', '审核供应商合同', 'cn-legal')
  const fin = store.createConversation('ou_boss', 'default', '测算税负', 'cn-finance')

  assert.equal(normal.specialistId, undefined)
  assert.equal(legal.specialistId, 'cn-legal')
  assert.equal(fin.specialistId, 'cn-finance')

  const generalIds = store.conversations('ou_boss').map(c => c.id)
  assert.equal(generalIds.includes('old-conv-1'), true)
  assert.equal(generalIds.includes(normal.id), true)
  assert.equal(generalIds.includes(legal.id), false)
  assert.equal(generalIds.includes(fin.id), false)

  assert.deepEqual(store.specialistConversations('ou_boss', 'cn-legal').map(c => c.id), [legal.id])
  assert.deepEqual(store.specialistConversations('ou_boss', 'cn-finance').map(c => c.id), [fin.id])
  assert.equal(store.countSpecialistConversations('ou_boss', 'cn-legal'), 1)

  // 分支 B：近期旧库（CHECK 已含 dsh，但无 specialist_id）
  const dbPathB = join(dir, 'data-b', 'boss-agent.db')
  mkdirSync(join(dir, 'data-b'), { recursive: true })
  const legacyDbB = new DatabaseSync(dbPathB)
  legacyDbB.exec(`
    CREATE TABLE web_conversations (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, engine TEXT NOT NULL CHECK(engine IN ('default','agy','workbuddy','dsh')),
      title TEXT NOT NULL, updated TEXT NOT NULL
    );
    INSERT INTO web_conversations VALUES ('recent-conv-1', 'ou_boss', 'dsh', '近期旧库对话', '2026-06-01T00:00:00.000Z');
  `)
  legacyDbB.close()

  const storeB = new Store(dbPathB, join(dir, 'b'))
  storesToClose.push(storeB)
  assert.equal(storeB.conversation('ou_boss', 'recent-conv-1')?.title, '近期旧库对话')
  const legalB = storeB.createConversation('ou_boss', 'default', '近期旧库法务会话', 'cn-legal')
  assert.equal(storeB.conversations('ou_boss').map(c => c.id).includes(legalB.id), false)
  assert.deepEqual(storeB.specialistConversations('ou_boss', 'cn-legal').map(c => c.id), [legalB.id])
})

test('通用对话 / 法务助手 / 财务助手严格三向隔离：知识包、全局记忆、技能、会话接口均不串流', async t => {
  const captured: AgentTurnRequest[] = []
  const { api, store, feishuSent } = await createFixture(t, req => {
    captured.push(req)
    const ctx = req.contextData as { specialist?: { id?: string }, question?: string }
    const tag = ctx?.specialist?.id || 'general'
    return {
      ok: true,
      text: `回复[${tag}]: ${ctx?.question || 'ok'}`,
      sessionId: `sess_${tag}_${captured.length}`,
    }
  })

  // 在全局记忆、全局知识库、全局自定义技能中埋入专属标记，验证绝不泄漏到专业助手
  store.addTag({ domain: '综合', issueType: '业务讨论', content: 'GLOBAL_TAG_ONLY_MARKER', active: true })
  store.memory.commit(
    store,
    { scope: 'web:ou_boss_a:财务', owner: 'ou_boss_a', domain: '财务', issue: '业务讨论', subjects: [] },
    'msg-global-1',
    'GLOBAL_MEMORY_ONLY_MARKER 去年毛利率确定为 48%',
    '已记录全局业务事实。',
    { ok: true, text: '已记录全局业务事实。', sessionId: 'sess_global_1' },
    'default',
    '',
  )
  await api('extensions/import', 'POST', {
    kind: 'skills',
    name: '全局专属测试技能',
    value: '---\nname: 全局专属测试技能\ndescription: GLOBAL_SKILL_ONLY_MARKER\n---\nGLOBAL_SKILL_ONLY_MARKER',
    enable: true,
  })

  // 启用法务与财务并分别写入隔离知识包
  await api('specialists/cn-legal/config', 'PATCH', { enabled: true, pinned: true })
  await api('specialists/cn-legal/profile', 'POST', {
    answers: { industry: 'SaaS 软件', region: '深圳市南山区', entity: '有限责任公司' },
  })
  await api('specialists/cn-legal/knowledge/03-%E7%BA%A2%E7%BA%BF%E5%AE%A1%E6%9F%A5%E6%B8%85%E5%8D%95.md', 'PUT', {
    content: '# 法务红线\nLEGAL_ONLY_RULE_9981：禁止无限连带赔偿',
  })

  await api('specialists/cn-finance/config', 'PATCH', { enabled: true, pinned: false })
  await api('specialists/cn-finance/profile', 'POST', {
    answers: { industry: '跨境电商', region: '杭州市滨江区', taxpayer: '一般纳税人' },
  })
  await api('specialists/cn-finance/knowledge/02-%E5%9C%B0%E5%8C%BA%E4%B8%8E%E8%A1%8C%E4%B8%9A%E6%B3%95%E8%A7%84%E6%94%BF%E7%AD%96.md', 'PUT', {
    content: '# 杭州财税口径\nFINANCE_ONLY_POLICY_7742：研发加计扣除按最新口径复核',
  })

  // 1) 法务发起对话
  const legalConv = await api('specialists/cn-legal/conversations', 'POST', {
    text: '帮我审一份深圳软件外包合同',
  })
  await waitUntil(async () => {
    const detail = await api(`specialists/cn-legal/conversations/${legalConv.id}`)
    return detail.messages.some((m: { sender: string }) => m.sender === 'assistant')
  })

  // 2) 财务发起对话
  const finConv = await api('specialists/cn-finance/conversations', 'POST', {
    text: '帮我算一下杭州一般纳税人税负',
  })
  await waitUntil(async () => {
    const detail = await api(`specialists/cn-finance/conversations/${finConv.id}`)
    return detail.messages.some((m: { sender: string }) => m.sender === 'assistant')
  })

  assert.equal(captured.length, 2)
  const legalPayload = JSON.stringify(captured[0])
  const finPayload = JSON.stringify(captured[1])

  // 法务仅看到法务自己的知识，绝看不到财务、全局记忆、全局标签、全局技能或未绑定的 MCP
  assert.equal(legalPayload.includes('深圳市南山区'), true)
  assert.equal(legalPayload.includes('LEGAL_ONLY_RULE_9981'), true)
  assert.equal(legalPayload.includes('FINANCE_ONLY_POLICY_7742'), false)
  assert.equal(legalPayload.includes('杭州市滨江区'), false)
  assert.equal(legalPayload.includes('GLOBAL_TAG_ONLY_MARKER'), false)
  assert.equal(legalPayload.includes('GLOBAL_MEMORY_ONLY_MARKER'), false)
  assert.equal(legalPayload.includes('GLOBAL_SKILL_ONLY_MARKER'), false)
  assert.equal(legalPayload.includes('kairoTools'), false)

  // 财务仅看到财务自己的知识，绝看不到法务或全局上下文
  assert.equal(finPayload.includes('杭州市滨江区'), true)
  assert.equal(finPayload.includes('FINANCE_ONLY_POLICY_7742'), true)
  assert.equal(finPayload.includes('LEGAL_ONLY_RULE_9981'), false)
  assert.equal(finPayload.includes('深圳市南山区'), false)
  assert.equal(finPayload.includes('GLOBAL_MEMORY_ONLY_MARKER'), false)

  // 3) 通用会话列表绝不混入专业助手会话，且通用会话接口拒绝访问/续聊专业助手会话
  const generalList = await api('conversations')
  const generalIds = generalList.conversations.map((c: { id: string }) => c.id)
  assert.equal(generalIds.includes(legalConv.id), false)
  assert.equal(generalIds.includes(finConv.id), false)

  await api(`conversations/${legalConv.id}`, 'GET', undefined, 400)
  await api(`conversations/${legalConv.id}/chat`, 'POST', { text: '跨入口续聊' }, 400)

  // 4) 跨专业助手访问他人会话必须 404
  await api(`specialists/cn-finance/conversations/${legalConv.id}`, 'GET', undefined, 404)
  await api(`specialists/cn-finance/conversations/${legalConv.id}/chat`, 'POST', { text: '越权' }, 404)

  // 5) 专业助手绝不自动镜像到飞书，也绝不污染全局 BusinessMemory
  assert.equal(feishuSent.length, 0)
  const memLeak = store.db
    .prepare("SELECT count(*) c FROM memory_items WHERE question LIKE '%深圳软件外包合同%' OR question LIKE '%杭州一般纳税人%'")
    .get() as { c: number }
  assert.equal(memLeak.c, 0)
})

test('会话指纹失效、4KB 红线上限、停用立即中止、多账号隔离与密钥脱敏', async t => {
  const captured: AgentTurnRequest[] = []
  let holdResolve: (() => void) | undefined
  let abortedObserved = false

  const { api } = await createFixture(t, async req => {
    captured.push(req)
    const ctx = req.contextData as { question?: string }
    if (ctx.question === '长任务等待被停用中止') {
      return await new Promise<AgentTurnResult>(resolve => {
        const onAbort = () => {
          abortedObserved = true
          resolve({ ok: false, text: '', error: 'cancelled', failureKind: 'cancelled' })
        }
        req.signal?.addEventListener('abort', onAbort, { once: true })
        holdResolve = () => resolve({ ok: true, text: '不应送达' })
      })
    }
    return { ok: true, text: `ok-${captured.length}`, sessionId: `sess_fp_${captured.length}` }
  })

  // 未启用前禁止新建对话
  await api('specialists/cn-legal/conversations', 'POST', { text: '测试' }, 400)

  // 启用并发起第 1、2 轮对话：配置未变时续接同一 CLI 会话
  await api('specialists/cn-legal/config', 'PATCH', { enabled: true })
  const conv = await api('specialists/cn-legal/conversations', 'POST', { text: '第1问' })
  await waitUntil(async () => (await api(`specialists/cn-legal/conversations/${conv.id}`)).messages.length === 2)
  assert.equal(captured[0].resumeSessionId, undefined)

  await api(`specialists/cn-legal/conversations/${conv.id}/chat`, 'POST', { text: '第2问' })
  await waitUntil(async () => (await api(`specialists/cn-legal/conversations/${conv.id}`)).messages.length === 4)
  assert.equal(captured[1].resumeSessionId, 'sess_fp_1')

  // 修改知识包后，第 3 轮必须立刻丢弃旧 resumeSessionId
  await api('specialists/cn-legal/knowledge/03-%E7%BA%A2%E7%BA%BF%E5%AE%A1%E6%9F%A5%E6%B8%85%E5%8D%95.md', 'PUT', {
    content: '# 更新红线\n新增账期不得超30天',
  })
  await api(`specialists/cn-legal/conversations/${conv.id}/chat`, 'POST', { text: '第3问' })
  await waitUntil(async () => (await api(`specialists/cn-legal/conversations/${conv.id}`)).messages.length === 6)
  assert.equal(captured[2].resumeSessionId, undefined)

  // 03-红线审查清单.md 超过 4 KiB 必须拒绝
  await api('specialists/cn-legal/knowledge/03-%E7%BA%A2%E7%BA%BF%E5%AE%A1%E6%9F%A5%E6%B8%85%E5%8D%95.md', 'PUT', {
    content: 'A'.repeat(4097),
  }, 400)

  // 停用专业助手立即中止在途任务，且不写入过时回复
  await api(`specialists/cn-legal/conversations/${conv.id}/chat`, 'POST', { text: '长任务等待被停用中止' })
  await waitUntil(async () => captured.length >= 4)
  await api('specialists/cn-legal/config', 'PATCH', { enabled: false })
  assert.equal(abortedObserved, true)
  holdResolve?.()
  await new Promise(r => setTimeout(r, 40))
  const afterDisable = await api(`specialists/cn-legal/conversations/${conv.id}`)
  assert.equal(afterDisable.messages.some((m: { text: string }) => m.text === '不应送达'), false)

  // 密钥脱敏校验
  await api('specialists/cn-legal/config', 'PATCH', { enabled: true, customRules: `包含敏感词 ${SECRET}` })
  const detailResp = await api('specialists/cn-legal')
  assert.equal(JSON.stringify(detailResp).includes(SECRET), false)

  // 切换老板账号后，数据完全按 owner 分区隔离
  await api('config', 'POST', { bossOpenId: 'ou_boss_b' })
  const bossBDetail = await api('specialists/cn-legal')
  assert.equal(bossBDetail.specialist.enabled, false)
  assert.equal(bossBDetail.specialist.customRules, '')
  assert.equal(bossBDetail.specialist.knowledgeFilled, 0)
  assert.equal(bossBDetail.conversations.length, 0)
})

test('按需 MCP 隔离绑定：仅绑定飞书 MCP 的法务助手可见飞书工具，未绑定的财务助手不可见', async t => {
  const captured: AgentTurnRequest[] = []
  const { api } = await createFixture(t, req => {
    captured.push(req)
    return { ok: true, text: '已确认工具列表' }
  })

  // 先确保全局关闭飞书 MCP（验证专业助手独立按需绑定不依赖全局开关）
  await api('extensions/toggle', 'POST', { id: FEISHU_MCP_PLUGIN_ID, enabled: false })

  // 仅给法务绑定飞书云文档 MCP；财务保持空绑定
  await api('specialists/cn-legal/config', 'PATCH', {
    enabled: true,
    optionalMcpIds: [FEISHU_MCP_PLUGIN_ID],
  })
  await api('specialists/cn-finance/config', 'PATCH', {
    enabled: true,
    optionalMcpIds: [],
  })

  const legalConv = await api('specialists/cn-legal/conversations', 'POST', { text: '查一下飞书合同目录' })
  await waitUntil(async () => (await api(`specialists/cn-legal/conversations/${legalConv.id}`)).messages.length === 2)

  const finConv = await api('specialists/cn-finance/conversations', 'POST', { text: '查一下财务报表' })
  await waitUntil(async () => (await api(`specialists/cn-finance/conversations/${finConv.id}`)).messages.length === 2)

  assert.equal(captured.length, 2)
  const legalCtx = captured[0].contextData as { kairoTools?: Array<{ name: string }> }
  const finCtx = captured[1].contextData as { kairoTools?: Array<{ name: string }> }

  assert.equal(Array.isArray(legalCtx.kairoTools), true)
  assert.equal(legalCtx.kairoTools!.some(tool => tool.name === 'feishu_doc_read'), true)
  assert.equal(finCtx.kairoTools, undefined)
})

function buildMinimalZip(entries: Array<{ name: string, content: string | Buffer }>): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const item of entries) {
    const nameBuf = Buffer.from(item.name, 'utf8')
    const dataBuf = Buffer.isBuffer(item.content) ? item.content : Buffer.from(item.content, 'utf8')
    const sum = crc32(dataBuf) >>> 0
    const local = Buffer.alloc(30 + nameBuf.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt32LE(sum, 14)
    local.writeUInt32LE(dataBuf.length, 18)
    local.writeUInt32LE(dataBuf.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    nameBuf.copy(local, 30)
    locals.push(local, dataBuf)

    const central = Buffer.alloc(46 + nameBuf.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt32LE(sum, 16)
    central.writeUInt32LE(dataBuf.length, 20)
    central.writeUInt32LE(dataBuf.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt32LE(offset, 42)
    nameBuf.copy(central, 46)
    centrals.push(central)
    offset += local.length + dataBuf.length
  }
  const cdBuf = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cdBuf, eocd])
}

function buildSampleDocx(paragraphs: string[]): Buffer {
  const body = paragraphs
    .map(p => `<w:p><w:r><w:t>${p}</w:t></w:r></w:p>`)
    .join('')
  return buildMinimalZip([
    { name: '[Content_Types].xml', content: '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>' },
    { name: 'word/document.xml', content: `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>` },
  ])
}

const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII='

test('知识包删除/清空/重置、空建档不落假模板、自定义文档新建与 Word 导入', async t => {
  const captured: AgentTurnRequest[] = []
  const { api } = await createFixture(t, req => {
    captured.push(req)
    return { ok: true, text: '已结合自定义知识文档分析' }
  })

  // 1) 空建档提交绝不生成满是（暂未填写）的 01-公司画像.md
  const emptyProfile = await api('specialists/cn-legal/profile', 'POST', { answers: {} })
  assert.equal(emptyProfile.specialist.knowledgeFilled, 0)
  assert.equal(emptyProfile.specialist.status, 'new')
  assert.equal(emptyProfile.specialist.knowledge[0].content, '')

  // 2) 填写画像后删除 01-公司画像.md，应同步清空 profile.answers 并恢复 status=new
  const filled = await api('specialists/cn-legal/profile', 'POST', {
    answers: { industry: '工业软件', region: '苏州工业园区' },
  })
  assert.equal(filled.specialist.knowledgeFilled, 1)
  assert.equal(filled.specialist.status, 'ready')

  const afterDelProfile = await api(
    'specialists/cn-legal/knowledge/' + encodeURIComponent('01-公司画像.md'),
    'DELETE',
  )
  assert.equal(afterDelProfile.deleted, true)
  assert.equal(afterDelProfile.specialist.knowledgeFilled, 0)
  assert.equal(afterDelProfile.specialist.status, 'new')
  assert.deepEqual(afterDelProfile.specialist.profile.answers, {})

  // 3) 新建自定义知识文档 + 拦截非法/重名路径
  await api('specialists/cn-legal/knowledge/create', 'POST', { title: '../escape' }, 400)
  await api('specialists/cn-legal/knowledge/create', 'POST', { title: '01-公司画像' }, 400)
  const created = await api('specialists/cn-legal/knowledge/create', 'POST', {
    title: '标准销售合同模板',
    content: '# 标准销售合同模板\nCUSTOM_TEMPLATE_MARKER_301：验收期不超过 5 个工作日',
  })
  assert.equal(created.doc.name, '标准销售合同模板.md')
  assert.equal(created.doc.builtin, false)
  assert.equal(created.specialist.customKnowledgeCount, 1)

  // 4) 上传真实 .docx 合同自动导入知识包 + 重名自动编号 + .pdf 友好拦截
  const docxBuf = buildSampleDocx(['甲方：示例客户', '违约条款：DOCX_CLAUSE_8899 赔偿不超过合同总额'])
  const uploaded = await api('specialists/cn-legal/knowledge/upload', 'POST', {
    fileName: '供应商标准合同.docx',
    contentBase64: docxBuf.toString('base64'),
  })
  assert.equal(uploaded.doc.name, '供应商标准合同.md')
  assert.equal(uploaded.doc.content.includes('DOCX_CLAUSE_8899'), true)
  assert.equal(uploaded.specialist.customKnowledgeCount, 2)

  const uploadedDup = await api('specialists/cn-legal/knowledge/upload', 'POST', {
    fileName: '供应商标准合同.docx',
    contentBase64: docxBuf.toString('base64'),
  })
  assert.equal(uploadedDup.doc.name, '供应商标准合同 (2).md')
  assert.equal(uploadedDup.specialist.customKnowledgeCount, 3)

  await api('specialists/cn-legal/knowledge/upload', 'POST', {
    fileName: 'scan.pdf',
    contentBase64: Buffer.from('%PDF-1.4 fake').toString('base64'),
  }, 400)

  // 5) 对话自动注入自传自定义知识文档，删除后不再注入
  await api('specialists/cn-legal/config', 'PATCH', { enabled: true, customRules: '优先审赔偿上限' })
  const conv = await api('specialists/cn-legal/conversations', 'POST', { text: '看下标准条款' })
  await waitUntil(async () => (await api(`specialists/cn-legal/conversations/${conv.id}`)).messages.length === 2)
  const payload1 = JSON.stringify(captured[0])
  assert.equal(payload1.includes('CUSTOM_TEMPLATE_MARKER_301'), true)
  assert.equal(payload1.includes('DOCX_CLAUSE_8899'), true)

  // 删除单个自定义文档
  const delCustom = await api(
    'specialists/cn-legal/knowledge/' + encodeURIComponent('标准销售合同模板.md'),
    'DELETE',
  )
  assert.equal(delCustom.deleted, true)
  assert.equal(delCustom.builtin, false)
  assert.equal(delCustom.specialist.customKnowledgeCount, 2)

  // 一键重置全部知识包（清空核心 + 自定义 + 补充规则 + 画像，保留历史对话）
  const afterReset = await api('specialists/cn-legal/knowledge/reset', 'POST', {})
  assert.equal(afterReset.specialist.knowledgeFilled, 0)
  assert.equal(afterReset.specialist.customKnowledgeCount, 0)
  assert.equal(afterReset.specialist.customRules, '')
  assert.equal(afterReset.specialist.status, 'new')
  assert.equal(afterReset.specialist.conversationCount, 1)
})

test('专业助手对话直传 Word 合同/截图附件 + 独立会话删除与越权隔离', async t => {
  const captured: AgentTurnRequest[] = []
  let abortedOnDelete = false
  const { api, store } = await createFixture(t, async req => {
    captured.push(req)
    const ctx = req.contextData as { question?: string }
    if (ctx.question === '等待删除中止的长对话') {
      return await new Promise<AgentTurnResult>(resolve => {
        req.signal?.addEventListener('abort', () => {
          abortedOnDelete = true
          resolve({ ok: false, text: '', error: 'cancelled', failureKind: 'cancelled' })
        }, { once: true })
      })
    }
    return { ok: true, text: '合同排雷完成' }
  })

  await api('specialists/cn-legal/config', 'PATCH', { enabled: true })
  await api('specialists/cn-finance/config', 'PATCH', { enabled: true })
  const generalConv = store.createConversation('ou_boss_a', 'default', '普通老板对话')

  // 1) 仅传 .docx 合同附件（不打字）直接发起审合同对话
  const contractDocx = buildSampleDocx(['外包服务协议', '付款方式：甲方收到最终客户回款后 90 天内支付'])
  const conv = await api('specialists/cn-legal/conversations', 'POST', {
    text: '',
    attachments: [{ name: '客户外包合同.docx', contentBase64: contractDocx.toString('base64') }],
  })
  await waitUntil(async () => (await api(`specialists/cn-legal/conversations/${conv.id}`)).messages.length === 2)
  const turn1Ctx = captured[0].contextData as { attachedFiles?: Array<{ name: string, content: string }> }
  assert.equal(turn1Ctx.attachedFiles?.length, 1)
  assert.equal(turn1Ctx.attachedFiles?.[0].name, '客户外包合同.docx')
  assert.equal(turn1Ctx.attachedFiles?.[0].content.includes('90 天内支付'), true)

  // 2) 续聊附带合同截图 PNG
  await api(`specialists/cn-legal/conversations/${conv.id}/chat`, 'POST', {
    text: '补充一张签章页截图',
    attachments: [{ name: '签章页.png', contentBase64: TINY_PNG_B64 }],
  })
  await waitUntil(async () => (await api(`specialists/cn-legal/conversations/${conv.id}`)).messages.length === 4)
  assert.equal(captured[1].images?.length, 1)
  assert.equal(captured[1].images?.[0].endsWith('.png'), true)

  // 3) 跨助手删除 & 误删普通对话必须 404
  await api(`specialists/cn-finance/conversations/${conv.id}`, 'DELETE', undefined, 404)
  await api(`specialists/cn-legal/conversations/${generalConv.id}`, 'DELETE', undefined, 404)
  assert.ok(store.conversation('ou_boss_a', generalConv.id))

  // 4) 删除正在运行的对话应立刻中止请求并彻底删除记录
  await api(`specialists/cn-legal/conversations/${conv.id}/chat`, 'POST', { text: '等待删除中止的长对话' })
  await waitUntil(async () => captured.length >= 3)
  const delRes = await api(`specialists/cn-legal/conversations/${conv.id}`, 'DELETE')
  assert.equal(delRes.deleted, true)
  assert.equal(abortedOnDelete, true)
  assert.equal(delRes.specialist.conversationCount, 0)
  await api(`specialists/cn-legal/conversations/${conv.id}`, 'GET', undefined, 404)
})

test('对抗审查闭环回归：同老板切 AppID 会话隔离、localDocsPath 不外发、离线零模型调用、Emoji 截断与非 Codex 图片拦截', async t => {
  const captured: AgentTurnRequest[] = []
  const { api } = await createFixture(t, req => {
    captured.push(req)
    return { ok: true, text: '核验回复' }
  })

  // 1) localDocsPath 仅存本地 profile.json，绝不写入 01-公司画像.md 或模型请求
  await api('specialists/cn-legal/config', 'PATCH', { enabled: true })
  const prof = await api('specialists/cn-legal/profile', 'POST', {
    answers: { industry: 'SaaS 软件', region: '上海徐汇区' },
    localDocsPath: 'D:\\SecretClientVault\\内部底价合同',
  })
  assert.equal(prof.specialist.profile.localDocsPath, 'D:\\SecretClientVault\\内部底价合同')
  assert.equal(prof.specialist.knowledge[0].content.includes('SecretClientVault'), false)

  const convA = await api('specialists/cn-legal/conversations', 'POST', { text: '审一下条款' })
  await waitUntil(async () => (await api(`specialists/cn-legal/conversations/${convA.id}`)).messages.length === 2)
  assert.equal(JSON.stringify(captured[0]).includes('SecretClientVault'), false)

  // 2) 离线生成基线严格零模型调用
  const beforeOffline = captured.length
  await api('specialists/cn-legal/learn', 'POST', { offlineOnly: true })
  await waitUntil(async () => {
    const d = await api('specialists/cn-legal')
    return !d.learning && d.specialist.profile.learnedAt > 0
  })
  assert.equal(captured.length, beforeOffline)

  // 3) 上传含 20000 个 emoji 的文本自动截断，绝不拆坏 UTF-16 代理对
  const emojiRes = await api('specialists/cn-legal/knowledge/upload', 'POST', {
    fileName: 'emoji测试.txt',
    contentBase64: Buffer.from('😀'.repeat(20_000), 'utf8').toString('base64'),
  })
  assert.equal(emojiRes.truncated, true)
  assert.equal(emojiRes.doc.content.isWellFormed(), true)
  assert.equal(Buffer.byteLength(emojiRes.doc.content, 'utf8') <= 64 * 1024, true)

  // 4) 非 Codex 引擎附加图片明确拦截（不静默丢弃）
  await api('specialists/cn-legal/conversations', 'POST', {
    text: '看截图',
    engine: 'agy',
    attachments: [{ name: 'contract.png', contentBase64: TINY_PNG_B64 }],
  }, 400)

  // 5) 同一 owner 切换 FEISHU_APP_ID（accountId）后，旧账号会话严格隔离且无法读取或删除
  await api('config', 'POST', { appId: 'cli_spec_other_app' })
  const afterSwitch = await api('specialists/cn-legal')
  assert.equal(afterSwitch.conversations.length, 0)
  assert.equal(afterSwitch.specialist.conversationCount, 0)
  await api(`specialists/cn-legal/conversations/${convA.id}`, 'GET', undefined, 404)
  await api(`specialists/cn-legal/conversations/${convA.id}`, 'DELETE', undefined, 404)
})
