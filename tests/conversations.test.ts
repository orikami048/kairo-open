import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { AgentRunner, Engine } from '../src/codex.ts'
import { Store } from '../src/store.ts'
import { createWebServer } from '../src/web.ts'

type Conversation = { id: string, engine: Engine }
type Detail = Conversation & {
  messages: { sender: string, text: string }[]
  thinking: unknown
  grill: unknown
}

async function fixture(t: TestContext, beforeReply?: (engine: Engine) => Promise<void>) {
  const base = mkdtempSync(join(process.cwd(), '.kairo-conversations-'))
  const db = join(base, 'test.db')
  let store: Store | undefined
  let web: Awaited<ReturnType<typeof createWebServer>> | undefined
  async function stop() {
    try { await web?.close() }
    finally {
      web = undefined
      store?.close()
      store = undefined
    }
  }
  t.after(async () => {
    try { await stop() }
    finally { rmSync(base, { recursive: true, force: true }) }
  })
  writeFileSync(join(base, '.env'), 'BOSS_OPEN_ID=ou_first\nFEISHU_APP_ID=\nFEISHU_APP_SECRET=\nSTAFF_WHITELIST_JSON=[]\n')
  const calls: string[] = []
  const runner: AgentRunner = {
    async run({ engine = 'default', contextData }) {
      const { question } = contextData as { question: string }
      const text = engine + ' 收到 ' + question
      calls.push(text)
      await beforeReply?.(engine)
      return { ok: true, text }
    },
  }
  async function restart() {
    await stop()
    store = new Store(db, base)
    web = await createWebServer({ port: 0, store, runner })
    return store
  }
  const initialStore = await restart()

  async function api<T = unknown>(path: string, body?: unknown, expected = 200): Promise<T> {
    assert.ok(web)
    const response = await fetch(web.url + '/api/' + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    })
    const result = await response.json()
    assert.equal(response.status, expected, path + ' ' + JSON.stringify(result))
    return result as T
  }
  async function create(engine: Engine, text: string): Promise<Conversation> {
    const { id, mode } = await api<{ id: string, mode: string }>('conversations', { engine, text, domain: 'auto' })
    assert.ok(typeof id === 'string' && id.length > 0)
    assert.equal(mode, 'async')
    return { id, engine }
  }
  async function list() {
    const { conversations } = await api<{ conversations: (Conversation & { title: string })[] }>('conversations')
    return conversations.map(({ id, engine, title }) => {
      assert.equal(typeof title, 'string')
      return { id, engine }
    })
  }
  async function history({ id, engine }: Conversation, ...questions: string[]) {
    const deadline = Date.now() + 5000
    const expected = questions.flatMap(text => [['boss', text], ['assistant', engine + ' 收到 ' + text]])
    for (;;) {
      const detail = await api<Detail>('conversations/' + id)
      assert.equal(detail.id, id)
      assert.equal(detail.engine, engine)
      if (!detail.thinking && detail.messages.length >= expected.length) {
        assert.deepEqual(detail.messages.map(m => [m.sender, m.text]), expected)
        return
      }
      if (Date.now() >= deadline) assert.fail('会话未完成 ' + JSON.stringify(detail))
      await delay(20)
    }
  }
  return { api, create, list, history, restart, calls, initialStore }
}

test('两个助手并行处理，先完成的回复不串入另一会话', async t => {
  const gate = Promise.withResolvers<void>()
  const { api, create, list, history } = await fixture(t, async engine => {
    if (engine === 'default') await gate.promise
  })
  try {
    const first = await create('default', '分析甲方案')
    const second = await create('agy', '分析乙方案')
    assert.notEqual(first.id, second.id)
    await history(second, '分析乙方案')
    const pending = await api<Detail>('conversations/' + first.id)
    assert.ok(pending.thinking)
    assert.deepEqual(pending.messages.map(m => m.text), ['分析甲方案'])
    assert.deepEqual(new Set(await list()), new Set([first, second]))
    gate.resolve()
    await history(first, '分析甲方案')
    await history(second, '分析乙方案')
  } finally { gate.resolve() }
})

test('首条消息锁定助手，拒绝指定引擎和 /agy，重启后仍用原助手续聊', async t => {
  const { api, create, list, history, restart, calls } = await fixture(t)
  const first = await create('default', '讨论甲项目')
  await history(first, '讨论甲项目')
  const second = await create('agy', '讨论乙项目')
  await history(second, '讨论乙项目')
  await api(`conversations/${first.id}/chat`, { text: '/agy 改用乙方案' }, 400)
  await api(`conversations/${first.id}/chat`, { text: '切换助手', engine: 'agy' }, 400)
  await api(`conversations/${second.id}/chat`, { text: '保持助手', engine: 'agy' }, 400)
  await restart()
  assert.deepEqual(new Set(await list()), new Set([first, second]))
  await history(first, '讨论甲项目')
  await history(second, '讨论乙项目')
  await api(`conversations/${second.id}/chat`, { text: '乙项目成本', domain: '财务' })
  await history(second, '讨论乙项目', '乙项目成本')
  await api(`conversations/${first.id}/chat`, { text: '甲项目进度' })
  await history(first, '讨论甲项目', '甲项目进度')
  assert.deepEqual(calls, [
    'default 收到 讨论甲项目', 'agy 收到 讨论乙项目', 'agy 收到 乙项目成本', 'default 收到 甲项目进度',
  ])
})

test('无会话 ID 的旧消息在重启后保留，不混入新会话', async t => {
  const { initialStore, restart, create, history } = await fixture(t)
  const old = initialStore.addChatMessage({ channel: 'web', sender: 'boss', text: '旧项目记录' }, 'ou_first')
  const reopened = await restart()
  const current = await create('default', '分析新项目')
  await history(current, '分析新项目')
  assert.ok(reopened.listChatMessages(80, 'ou_first').some(m => m.id === old.id && m.text === old.text))
})

test('切换老板后列表和详情双向隔离，切回可读原消息', async t => {
  const { api, create, list, history } = await fixture(t)
  const first = await create('agy', '甲方需求')
  await history(first, '甲方需求')
  await api('config', { bossOpenId: 'ou_second' })
  assert.deepEqual(await list(), [])
  await api('conversations/' + first.id, undefined, 404)
  const second = await create('default', '乙方需求')
  await history(second, '乙方需求')
  assert.deepEqual(await list(), [second])
  await api('config', { bossOpenId: 'ou_first' })
  assert.deepEqual(await list(), [first])
  await api('conversations/' + second.id, undefined, 404)
  await history(first, '甲方需求')
})

test('WorkBuddy 会话重启后仍绑定原助手', async t => {
  const {create, history, restart, list, api} = await fixture(t)
  const thread = await create('workbuddy','分析本周毛利')
  await history(thread,'分析本周毛利')
  await restart()
  assert.deepEqual(await list(),[thread])
  await api('conversations/'+thread.id+'/chat',{text:'如何改善'})
  await history(thread,'分析本周毛利','如何改善')
})

test('旧会话表升级保留两个及三个历史助手并支持 dsh', async t => {
  const base = mkdtempSync(join(process.cwd(),'.kairo-conversations-'))
  t.after(()=>rmSync(base,{recursive:true,force:true}))
  const {DatabaseSync} = await import('node:sqlite')
  const db2 = join(base,'old2.db')
  const old2 = new DatabaseSync(db2)
  old2.exec("CREATE TABLE web_conversations(id TEXT PRIMARY KEY,owner TEXT,engine TEXT CHECK(engine IN ('default','agy')),title TEXT,updated TEXT); INSERT INTO web_conversations VALUES ('1','o','default','a','1'),('2','o','agy','b','2')")
  old2.close()
  const store2 = new Store(db2,base)
  try {
    assert.equal(store2.conversation('o','1')?.engine,'default')
    assert.equal(store2.conversation('o','2')?.engine,'agy')
    assert.equal(store2.createConversation('o','workbuddy','c').engine,'workbuddy')
    assert.equal(store2.createConversation('o','dsh','d').engine,'dsh')
  } finally { store2.close() }

  const db3 = join(base,'old3.db')
  const old3 = new DatabaseSync(db3)
  old3.exec("CREATE TABLE web_conversations(id TEXT PRIMARY KEY,owner TEXT,engine TEXT CHECK(engine IN ('default','agy','workbuddy')),title TEXT,updated TEXT); INSERT INTO web_conversations VALUES ('1','o','default','a','1'),('2','o','agy','b','2'),('3','o','workbuddy','w','3')")
  old3.close()
  const store3 = new Store(db3,base)
  try {
    assert.equal(store3.conversation('o','3')?.engine,'workbuddy')
    assert.equal(store3.createConversation('o','dsh','d').engine,'dsh')
  } finally { store3.close() }
})

test('DeepSeek Harness 会话重启后仍绑定原助手', async t => {
  const {create, history, restart, list, api} = await fixture(t)
  const thread = await create('dsh','盘点本月回款风险')
  await history(thread,'盘点本月回款风险')
  await restart()
  assert.deepEqual(await list(),[thread])
  await api('conversations/'+thread.id+'/chat',{text:'给出行动项'})
  await history(thread,'盘点本月回款风险','给出行动项')
})
