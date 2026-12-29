import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import type { Handlers } from '../src/feishu.ts'
import { Store } from '../src/store.ts'
import { validateAndSnapshotArtifacts } from '../src/app/artifacts.ts'
import { createWebServer } from '../src/web.ts'
import type { WebOptions } from '../src/web.ts'

const secret = 'private-test-secret'
const defaults = `FEISHU_APP_ID=cli_test
FEISHU_APP_SECRET=${secret}
BOSS_OPEN_ID=ou_boss
STAFF_WHITELIST_JSON=[]
REDLINE_AMOUNT_CNY=5000
CODEX_MODEL=test-model
`

async function fixture(t: TestContext, options: WebOptions = {}, env = defaults) {
  const store = new Store(':memory:')
  const base = store.baseDir
  const envPath = join(base, '.env')
  writeFileSync(envPath, env)
  const patches: string[] = [], texts: string[] = [], handlers: Handlers[] = []
  let closed = 0
  const web = await createWebServer({
    port: 0, store,
    runner: { async run() { return { ok: true, text: '核对订单。\n```boss-card\n{"title":"订单","summary":"请核对订单号"}\n```' } } },
    transportFactory: () => ({
      async start(h) { handlers.push(h) },
      async sendText(id, text) { texts.push(id + ':' + text) },
      async sendCard(_, card) { return 'om_' + card.cardId },
      async patchCard(id, card) { patches.push(id + ':' + card.state) },
      close() { closed++ },
    }),
    ...options,
  })
  t.after(async () => {
    await web.close()
    store.close()
  })
  async function api(path: string, method = 'GET', body?: unknown, expected = 200) {
    const res = await fetch(web.url + '/api/' + path, {
      method, headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    assert.equal(res.headers.get('Cache-Control'), 'no-store')
    const json = await res.json()
    assert.equal(res.status, expected, path + ' ' + JSON.stringify(json))
    return json
  }
  return { web, base, envPath, api, store, handlers, texts, patches, closed: () => closed }
}

test('状态只返回密钥存在标记，含完整分舱、问题类型和计数', async t => {
  const { api, store } = await fixture(t)
  store.addChatMessage({ channel: 'web', sender: 'boss', text: '误粘贴 ' + secret })
  const state = await api('state')
  assert.equal(JSON.stringify(state).includes(secret), false)
  assert.deepEqual(state.config, {
    appId: 'cli_test', hasAppSecret: true, feishuDomain: 'feishu', bossOpenId: 'ou_boss',
    confirmedBossOpenId: 'ou_boss', pendingBossOpenId: '', whitelist: [],
    codexAccess: 'read', codexEffort: 'low', codexCwd: '', codexUseUserConfig: false, feishuEngine: 'default',
    staffEffort: 'medium', staffTimeoutMs: 90000,
    financeOpenId: '', financeName: '',
    hasHeartbeatUrl: false, heartbeatTarget: '', heartbeatIntervalSec: 60,
    workbuddyAuthMode: 'auto', hasWorkbuddyKey: false,
    dshAuthMode: 'auto', hasDshKey: false,
  })
  assert.deepEqual(state.domains, ['销售', '财务', '交付', '战略', '综合'])
  assert.deepEqual(Object.keys(state.knowledge), ['销售','财务','综合','私人'])
  assert.equal(state.issueTypes.length, 6)
  assert.deepEqual(state.counts, { verified: 0, pending: 0, blocked: 0, ongoing: 0, alerts: 0, choices: 0 })
  assert.equal(state.feishu.status, 'disconnected')
})

test('Web 指定分舱讨论、拍板、沉淀、读回以及飞书原卡更新，双端共用时间线', async t => {
  const { api, web, handlers, patches, store } = await fixture(t)
  await api('feishu/start', 'POST')
  assert.equal((await api('state')).feishu.status, 'connected')
  const text = '销售报价；另外交付排期'
  assert.deepEqual(await api('chat', 'POST', { text, domain: '财务' }), { ok: true, mode: 'async' })
  await web.app.waitForIdle()
  const { cards, messages, counts } = await api('state')
  assert.equal(cards.length, 1)
  const { cardId, messageId } = cards[0]
  assert.equal(messageId, 'om_' + cardId)
  assert.equal(cards[0].domain, '财务')
  assert.equal(counts.choices, 1)
  assert.equal(messages[0].text, text)
  assert.equal(messages[1].text, '核对订单。')
  assert.equal(messages[2].cardId, cardId)
  assert.equal(messages[2].channel, 'web')
  const action = `cards/${cardId}/act`
  assert.equal((await api(action, 'POST', { choiceIndex: 0 })).ok, true)
  await web.app.waitForIdle()
  assert.equal((await api(action, 'POST', { choiceIndex: 0 })).ok, false)
  assert.deepEqual(patches, [messageId + ':done'])
  const state = await api('state')
  assert.equal(state.cards[0].state, 'done')
  const file = state.knowledge.财务[0]
  const doc = await api('knowledge/doc?scope=财务&file=' + encodeURIComponent(file))
  assert.match(doc.content, /请核对订单号/)
  assert.ok(doc.content.includes(cardId))
  await handlers[0].handleIncomingMessage({ messageId: 'f1', openId: 'ou_boss', text: '简报' })
  assert.deepEqual(store.listChatMessages(2).map(m => [m.channel, m.sender]), [['feishu', 'boss'], ['feishu', 'assistant']])
  await handlers[0].handleIncomingMessage({ messageId: 'f2', openId: 'staff', text: '线上系统停服崩溃，已完成初步取证 https://example.org' })
  const updated = await api('state')
  assert.equal(updated.counts.alerts, 1)
  assert.equal(updated.counts.verified, 1)
  assert.deepEqual(updated.tasks[0].evidenceLinks, ['https://example.org'])
  assert.equal(updated.cards[0].kind, 'decision_choice')
  assert.equal(updated.cards[0].payload.urgent, true)
})

test('未配置飞书时自动拆分、快捷指令与本地拍板可独立使用', async t => {
  const { api, web, store } = await fixture(t, {}, 'FEISHU_APP_ID=\nBOSS_OPEN_ID=\nFEISHU_APP_SECRET=\n')
  await api('feishu/start', 'POST', {}, 400)
  await api('chat', 'POST', { text: '销售报价；交付排期', domain: 'auto' })
  await web.app.waitForIdle()
  const cards = store.listCards()
  assert.equal(cards.length, 2)
  assert.equal(cards[0].messageId, undefined)
  await api(`cards/${cards[0].cardId}/act`, 'POST', { choiceIndex: 1 })
  await web.app.waitForIdle()
  const reply = await api('chat', 'POST', { text: '标签' })
  assert.equal(reply.mode, 'shortcut')
  assert.match(reply.reply, /核对订单号/)
  assert.equal(store.briefingCounts().choices, 1)
  await api('config', 'POST', { appId: 'cli_first', appSecret: secret, bossOpenId: 'ou_first' })
  await api('feishu/start', 'POST')
  const remaining = 'cards/' + cards[1].cardId + '/act'
  assert.equal(web.app.handleCardAction({ operatorOpenId: 'ou_first', cardId: cards[1].cardId, choiceIndex: 3 }).toast.type, 'warning')
  assert.equal((await api(remaining, 'POST', { choiceIndex: 3 })).ok, true)
  await web.app.waitForIdle()
  assert.equal(store.briefingCounts().choices, 0)
  await api('chat', 'POST', { text: '讨论' })
  await web.app.waitForIdle()
  const bound = store.listCards()[0]
  assert.equal(bound.targetOpenId, 'ou_first')
  await api('config', 'POST', { bossOpenId: 'ou_second' })
  assert.equal((await api('cards/' + bound.cardId + '/act', 'POST', { choiceIndex: 3 })).ok, false)
})

test('模型和飞书回执均不阻塞 Web 请求，回执晚到也能刷新已拍板原卡', { timeout: 5000 }, async t => {
  const model = Promise.withResolvers<void>()
  const sent = Promise.withResolvers<string>()
  const sending = Promise.withResolvers<void>()
  const patched: string[] = []
  const { api, web, store } = await fixture(t, {
    runner: { async run() { await model.promise; return { ok: true, text: '核对单据\n```boss-card\n{"title":"单据","summary":"核对单据"}\n```' } } },
    transportFactory: () => ({
      async start() {},
      async sendText() {},
      async sendCard() { sending.resolve(); return sent.promise },
      async patchCard(id, card) { patched.push(id + ':' + card.state) },
    }),
  })
  try {
    await api('feishu/start', 'POST')
    assert.equal((await api('chat', 'POST', { text: '销售下一步' })).mode, 'async')
    assert.deepEqual(store.listChatMessages().map(m => m.sender), ['boss'])
    model.resolve()
    await sending.promise
    const finished = Promise.withResolvers<void>()
    const notify = web.app.onStateChange
    web.app.onStateChange = reason => {
      notify?.(reason)
      if (reason === 'finished') finished.resolve()
    }
    const [{ cardId }] = store.listCards()
    await api('cards/' + cardId + '/act', 'POST', { choiceIndex: 3 })
    await finished.promise
    assert.equal(store.getCard(cardId)?.state, 'done')
  } finally {
    model.resolve()
    sent.resolve('om_late')
    await web.app.waitForIdle()
  }
  assert.deepEqual(patched, ['om_late:done'])
})

test('标签增删改查，取消 90 天老化打扰与非法属性拦截', async t => {
  const { api, store } = await fixture(t)
  const input = { domain: '全局', issueType: '通用', content: '旧规则' }
  const { tag } = await api('tags', 'POST', input)
  const path = 'tags/' + tag.id
  assert.equal((await api('tags')).tags[0].needsReview, false)
  store.updateTag(tag.id, { createdAt: new Date(Date.now() - 400 * 86400000).toISOString() })
  assert.equal((await api('tags')).tags[0].needsReview, false)
  await api(path, 'PATCH', { domain: '销售', issueType: '业务讨论', content: '新规则', active: false })
  const [changed] = (await api('tags')).tags
  assert.equal(changed.content, '新规则')
  assert.equal(changed.active, false)
  assert.equal(changed.needsReview, false)
  await api(path, 'PATCH', { domain: '未知' }, 400)
  await api(path, 'PATCH', { createdAt: '2000' }, 400)
  await api(path, 'DELETE')
  assert.deepEqual((await api('tags')).tags, [])
})

test('知识库仅限合法业务线 Markdown 和两份记忆，读写均拒绝穿越', async t => {
  const { api } = await fixture(t)
  for (const [scope, file] of [['销售', '../x.md'], ['财务', '..\\x.md'], ['交付', 'a.txt'], ['销售', 'a:b.md'],
    ['销售', 'NUL.md'], ['非法', 'a.md'], ['../memory', 'declined.md'], ['memory', 'other.md']]) {
    await api('knowledge/doc', 'PUT', { scope, file, content: '越界' }, 400)
    await api('knowledge/doc?' + new URLSearchParams({ scope, file }), 'GET', undefined, 400)
  }
  for (const [scope, file] of [['战略', '季度计划.md'], ['memory', 'decisions.md'], ['memory', 'declined.md']]) {
    for (const content of ['# 计划\n本周', '更新后']) {
      assert.deepEqual(await api('knowledge/doc', 'PUT', { scope, file, content }), { ok: true, file })
      assert.deepEqual(await api('knowledge/doc?' + new URLSearchParams({ scope, file })), { scope, file, content })
    }
  }
})

test('配置留空保留密钥和其他字段，拒绝换行注入，重启可读回', async t => {
  const { api, envPath, base, web } = await fixture(t)
  const whitelist = [{ openId: 'ou_a', name: '张#三', allowedDomains: ['财务'] }]
  await api('config', 'POST', { appSecret: '   ', feishuDomain: 'lark', whitelist })
  const saved = readFileSync(envPath, 'utf8')
  assert.ok(saved.includes('FEISHU_APP_SECRET=' + secret))
  assert.ok(saved.includes('CODEX_MODEL=test-model'))
  await api('config', 'POST', { appId: 'cli_id\r\nINJECTED=value' }, 400)
  await api('config', 'POST', { appSecret: 'test\nBAD=evil' }, 400)
  await api('config', 'POST', { whitelist: [{ openId: 'ou_a', allowedDomains: ['未知'] }] }, 400)
  assert.equal(readFileSync(envPath, 'utf8'), saved)
  assert.equal((await api('state')).config.feishuDomain, 'lark')
  await web.close()
  const restarted = await createWebServer({ baseDir: base, port: 0 })
  try {
    const { config } = await (await fetch(restarted.url + '/api/state')).json()
    assert.equal(config.feishuDomain, 'lark')
    assert.deepEqual(config.whitelist, whitelist)
    assert.equal(config.hasAppSecret, true)
    restarted.app.handleWebBossMessage('简报')
  } finally { await restarted.close() }
  const reopened = await createWebServer({ baseDir: base, port: 0 })
  try {
    const { messages } = await (await fetch(reopened.url + '/api/state')).json()
    assert.equal(messages[0].text, '简报')
    assert.equal(messages[1].sender, 'assistant')
  } finally { await reopened.close() }
})

test('whoami 只捕获首条私聊，SSE 广播、确认并停止，未保存前不写入磁盘', async t => {
  const { api, web, handlers, texts, closed, envPath } = await fixture(t, {}, defaults.replace('ou_boss', ''))
  const stream = await fetch(web.url + '/api/stream', { signal: AbortSignal.timeout(5000) })
  const reader = stream.body!.getReader()
  try {
    assert.equal(stream.headers.get('content-type'), 'text/event-stream')
    await api('feishu/whoami', 'POST')
    assert.equal((await api('state')).feishu.status, 'whoami')
    const msg = { messageId: 'm', text: '你好', openId: 'ou_first' }
    await handlers[0].handleIncomingMessage({ ...msg, chatType: 'group' })
    assert.deepEqual(texts, [])
    await Promise.all([handlers[0].handleIncomingMessage({ ...msg, chatType: 'p2p' }),
      handlers[0].handleIncomingMessage({ ...msg, openId: 'ou_other' })])
    let received = ''
    const decoder = new TextDecoder()
    while (!received.includes('event: whoami\ndata: {"openId":"ou_first"}\n\n')) {
      const next = await reader.read()
      assert.ok(!next.done)
      received += decoder.decode(next.value, { stream: true })
    }
    assert.match(received, /event: update\ndata: {"reason":"feishu","ts":\d+}\n\n/)
    assert.equal(texts.length, 1)
    assert.match(texts[0], /^ou_first:.*ou_first/)
    assert.equal(closed(), 1)
    const state = await api('state')
    assert.equal(state.config.bossOpenId, 'ou_first')
    assert.equal(state.feishu.status, 'disconnected')
    assert.ok(!readFileSync(envPath, 'utf8').includes('ou_first'))
    await api('config', 'POST', { bossOpenId: 'ou_first' })
    assert.ok(readFileSync(envPath, 'utf8').includes('BOSS_OPEN_ID=ou_first'))
    await api('feishu/start', 'POST')
    await api('feishu/stop', 'POST')
    await handlers[1].handleIncomingMessage(msg)
    assert.equal((await api('state')).messages.length, 0)
    assert.equal(closed(), 2)
  } finally { await reader.cancel() }
})

test('飞书启动失败不暴露异常内的凭证，仍可本地使用', async t => {
  const { api } = await fixture(t, { transportFactory() { throw new Error(secret) } })
  const res = await api('feishu/start', 'POST', {}, 502)
  assert.match(res.error, /连接失败/)
  const state = await api('state')
  assert.equal(state.feishu.status, 'error')
  assert.ok(!JSON.stringify([state, res]).includes(secret))
  assert.equal((await api('chat', 'POST', { text: '简报' })).mode, 'shortcut')
})

test('测试连接同时校验飞书实发消息与 Codex 就绪状态', async t => {
  const { api, texts } = await fixture(t, {
    runner: {
      async run() { return { ok: true, text: 'ok' } },
      async check() { return { ok: true, detail: '本机 Codex 已登录' } },
    },
  })
  const res = await api('connection/test', 'POST')
  assert.equal(res.ok, true)
  assert.equal(res.feishu.ok, true)
  assert.equal(res.codex.ok, true)
  assert.ok(texts.some(line => line.includes('Kairo 连接测试成功')))
})

test('智能体沙盒权限与推理深度热切换并实时同步到下一次调用', async t => {
  const seen: { access: string, effort?: string, cwd: string }[] = []
  const { api, web, base } = await fixture(t, {
    runner: {
      async run(req) {
        seen.push({ access: req.access, effort: req.effort, cwd: req.cwd })
        return { ok: true, text: '收到。' }
      },
    },
  })
  await api('config', 'POST', { codexAccess: 'full', codexEffort: 'high', codexCwd: base, codexUseUserConfig: true })
  const state = await api('state')
  assert.equal(state.config.codexAccess, 'full')
  assert.equal(state.config.codexEffort, 'high')
  assert.equal(state.config.codexCwd, base)
  assert.equal(state.config.codexUseUserConfig, true)
  await api('chat', 'POST', { text: '查一下本机工具' })
  await web.app.waitForIdle()
  assert.deepEqual(seen[0], { access: 'full', effort: 'high', cwd: base })
})

test('飞书默认回复助手支持 Codex 与 AGY 热切换、重启保留且不中断连接', async t => {
  const engines: string[] = []
  const { api, web, base, handlers, closed } = await fixture(t, {
    runner: {
      async run(req) {
        engines.push(req.engine ?? 'default')
        return { ok: true, text: '收到。' }
      },
      async check(engine = 'default') {
        return { ok: true, detail: engine === 'agy' ? 'Antigravity 已就绪' : 'Codex 已就绪' }
      },
    },
  })
  await api('feishu/start', 'POST')
  assert.equal((await api('state')).config.feishuEngine, 'default')
  await api('config', 'POST', { feishuEngine: 'invalid' }, 400)
  await api('config', 'POST', { feishuEngine: 'agy' })
  assert.equal(closed(), 0)
  assert.equal((await api('state')).feishu.status, 'connected')
  assert.equal((await api('state')).config.feishuEngine, 'agy')
  await handlers[0].handleIncomingMessage({ messageId: 'fe1', openId: 'ou_boss', text: '今天销售怎么样' })
  await handlers[0].handleIncomingMessage({ messageId: 'fe2', openId: 'ou_boss', text: '/codex 查下回款' })
  await web.app.waitForIdle()
  assert.deepEqual(engines, ['agy', 'default'])
  const testRes = await api('connection/test', 'POST')
  assert.equal(testRes.ok, true)
  assert.match(testRes.codex.detail, /Antigravity/)
  const reopened = new Store(':memory:')
  const web2 = await createWebServer({ port: 0, baseDir: base, store: reopened })
  t.after(async () => { await web2.close(); reopened.close() })
  const state2 = await (await fetch(web2.url + '/api/state')).json()
  assert.equal(state2.config.feishuEngine, 'agy')
})

test('非本地 Host、跨域请求、非 JSON、畸形与超大请求被拒绝', async t => {
  const { web, api } = await fixture(t)
  for (const method of ['GET', 'POST']) {
    const status = await new Promise(resolve => {
      const req = request(web.url + '/api/' + (method === 'GET' ? 'state' : 'config'),
        { method, headers: { Host: 'localhost.bad.example', 'Content-Type': 'application/json' } },
        res => { res.resume(); resolve(res.statusCode) })
      req.end()
    })
    assert.equal(status, 403)
  }
  const url = web.url + '/api/config'
  const headers = { 'Content-Type': 'application/json' }
  assert.equal((await fetch(url, { method: 'POST', headers: { ...headers, origin: 'http://evil.test' } })).status, 403)
  assert.equal((await fetch(url, { method: 'POST', body: '{}' })).status, 415)
  assert.equal((await fetch(url, { method: 'POST', headers, body: '{' })).status, 400)
  await api('config', 'POST', [], 400)
  await api('config', 'POST', { text: 'x'.repeat(1024 * 1024) }, 413)
  assert.equal((await fetch(web.url + '/api/feishu/stop', { method: 'POST', headers: { origin: web.url } })).status, 200)
  assert.equal((await api('state')).config.feishuDomain, 'feishu')
})

test('静态资源仅提供指定入口，缺首页时有提示，编码路径不能越界', async t => {
  const { web, base } = await fixture(t)
  const get = (path: string) => fetch(web.url + path)
  assert.match(await (await get('/')).text(), /index.html/)
  const root = join(base, 'public')
  mkdirSync(join(root, 'assets'), { recursive: true })
  for (const name of ['index.html', 'styles.css', 'app.js', 'assets/图.svg']) {
    writeFileSync(join(root, name), name)
    const res = await get(name === 'index.html' ? '/' : '/' + name)
    assert.equal(await res.text(), name)
  }
  assert.ok(existsSync(join(base, '.env')))
  for (const path of ['/.env', '/assets/..%2f..%2f.env', '/assets/..%5c..%5c.env', '/assets/%zz']) {
    const res = await get(path)
    assert.ok(res.status === 400 || res.status === 404)
    assert.ok(!(await res.text()).includes(secret))
  }
})

test('智能体检测只允许两个固定入口，检测不发飞书消息', async t => {
  const { api, texts } = await fixture(t, { runner: undefined },
    defaults + 'CODEX_BIN=./probe.cjs\nKAIRO_AGY_BIN=./probe.cjs\nKAIRO_WSL_BIN=./probe.cjs\n')
  await api('agents/test', 'POST', { engine: 'custom' }, 400)
  await api('agents/test', 'POST', { engine: 'wsl' }, 400)
  for (const engine of ['default', 'agy']) {
    const result = await api('agents/test', 'POST', { engine })
    assert.equal(result.ok, false)
  }
  assert.deepEqual(texts, [])
})

test('模型配置拒绝未发现的选项并允许恢复默认', async t => {
  const { api, envPath } = await fixture(t)
  await api('models?engine=other','GET',undefined,400)
  await api('config','POST',{agyModel:'--unknown'},400)
  await api('config','POST',{codexModel:''})
  assert.ok(!readFileSync(envPath,'utf8').includes('CODEX_MODEL=test-model'))
})

test('AGY 模型自动发现、保存并传给后续调用', async t => {
  const store = new Store(':memory:')
  const bin = join(store.baseDir, 'mock-agy.cjs')
  writeFileSync(bin, `
    const args = process.argv.slice(2)
    if (args[0] === 'models') console.log(JSON.stringify([{name:'demo-high', display_name:'Demo (High)'}]))
    else {
      require('node:fs').readFileSync(0,'utf8')
      console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',response:args[args.indexOf('--model')+1]}}))
    }
  `)
  writeFileSync(join(store.baseDir,'.env'), 'KAIRO_AGY_BIN=' + bin)
  const web = await createWebServer({store,port:0})
  t.after(async () => { await web.close(); store.close() })
  const list = async () => (await fetch(web.url+'/api/models?engine=agy')).json()
  assert.deepEqual((await list()).models, [{id:'demo-high',label:'Demo (High)'}])
  const save = await fetch(web.url+'/api/config',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({agyModel:'demo-high'})})
  assert.equal(save.status,200)
  assert.equal((await list()).selected,'demo-high')
  const { CodexRunner } = await import('../src/codex.ts')
  const result = await new CodexRunner({agyBin:bin,agyModel:(await list()).selected}).run({
    engine:'agy',prompt:'test',contextData:{},cwd:store.baseDir,access:'read',effort:'low'
  })
  assert.equal(result.text,'demo-high')
})

test('AGY 版本可用但未登录时不能通过验证，主动登录后复查且不返回身份信息', async t => {
  const store = new Store(':memory:')
  const bin = join(store.baseDir, 'mock-login.cjs')
  writeFileSync(bin, `
    const fs = require('node:fs')
    const args = process.argv.slice(2).join(' ')
    const marker = __filename + '.logged'
    if (args === '--version') console.log('1.5.31')
    else if (args === 'login --status') {
      if (!fs.existsSync(marker)) process.exit(1)
      console.log('private@example.com')
    } else if (args === 'login') fs.writeFileSync(marker,'ok')
    else process.exit(2)
  `)
  writeFileSync(join(store.baseDir,'.env'), 'KAIRO_AGY_BIN=' + bin)
  const web = await createWebServer({store,port:0})
  t.after(async () => { await web.close(); store.close() })
  const post = (path:string,body:object) => fetch(web.url+'/api/agents/'+path,{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)
  })
  const before = await (await post('test',{engine:'agy'})).json()
  assert.equal(before.ok,false)
  assert.equal(before.account,'signedOut')
  assert.equal((await post('agy/login',{})).status,400)
  const after = await (await post('agy/login',{confirm:true})).json()
  assert.equal(after.ok,true)
  assert.equal(after.account,'verified')
  assert.ok(!JSON.stringify(after).includes('private@example.com'))
})

test('Codex 按模型返回思考强度，保存扩展档位后下次调用生效', async t => {
  const previous = process.env.CODEX_HOME
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
  })
  const seen: string[] = []
  const { api, base, envPath, web } = await fixture(t, {
    runner: { async run(req) { seen.push(req.effort || ''); return { ok:true, text:'收到' } } }
  }, defaults + 'CODEX_EFFORT=xhigh\n')
  process.env.CODEX_HOME = base
  writeFileSync(join(base, 'models_cache.json'), JSON.stringify({ models: [
    { slug: 'test-model', supported_reasoning_levels: ['low','xhigh','max','ultra','persistent'].map(effort => ({effort})) },
  ] }))
  const data = await api('models?engine=default')
  assert.equal(data.effort, 'xhigh')
  assert.deepEqual(data.models[0].efforts, ['low','xhigh','max','ultra','persistent'])
  await api('config','POST',{ codexEffort:'invalid' },400)
  await api('config','POST',{ codexEffort:'persistent' })
  assert.match(readFileSync(envPath,'utf8'), /CODEX_EFFORT=persistent/)
  await api('chat','POST',{ text:'你好' })
  await web.app.waitForIdle()
  assert.equal(seen[0], 'persistent')
})

test('知识库可新增业务线，保留同名文档，拒绝非法目录', async t => {
  const { api } = await fixture(t)
  for (const scope of ['..','../其他','a\\b','memory','CON','a.','__proto__',' '.repeat(4),'字'.repeat(33)]) {
    await api('knowledge/doc','POST',{scope,title:'记录'},400)
  }
  const create = (scope: string) => api('knowledge/doc','POST',{scope,title:'记录'})
  const doc = await create('产品运营')
  const second = await create('产品运营')
  assert.notEqual(doc.file, second.file)
  await create('私人')
  const state = await api('state')
  assert.deepEqual(Object.keys(state.knowledge), ['销售','财务','综合','私人','产品运营'])
  assert.equal(state.knowledge.产品运营.length,2)
  await api('knowledge/doc','PUT',{...doc,content:'编辑内容'})
  const saved = await api('knowledge/doc?' + new URLSearchParams({scope:doc.scope,file:doc.file}))
  assert.equal(saved.content,'编辑内容')
})

test('WorkBuddy 模型发现、密钥隔离和命令行回复',async t=>{
  const {api,base,web,envPath} = await fixture(t,{runner:undefined},defaults+'KAIRO_WORKBUDDY_BIN=placeholder\n')
  const cli=join(base,'buddy.mjs')
  writeFileSync(cli,`
    const args=process.argv.slice(2)
    if(args.includes('--help')) console.log('--model <model> Currently supported: (auto, demo)')
    else if(args.includes('--version')) console.log('2.0.0')
    else {
      const prompt=(await import('node:fs')).readFileSync(0,'utf8')
      if (!prompt.includes('请只回复 OK') || args.includes('请只回复 OK') || process.env.FEISHU_APP_SECRET ||
          process.env.CODEBUDDY_API_KEY!=='test-buddy-key' || !args.includes('demo') || !args.includes('--tools=') ||
          !args.includes('--strict-mcp-config') || !args.includes('--no-session-persistence')) process.exit(1)
      console.log(JSON.stringify([{type:'result',subtype:'success',result:'OK',is_error:false}]))
    }`)
  await web.close()
  writeFileSync(envPath,defaults+'KAIRO_WORKBUDDY_BIN='+cli+'\n')
  const instance=await createWebServer({baseDir:base,port:0})
  try {
    const call=async(path:string,body?:unknown)=>{
      const res=await fetch(instance.url+'/api/'+path,{method:body?'POST':'GET',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
      assert.equal(res.status,200)
      return res.json()
    }
    assert.equal((await call('models?engine=workbuddy')).models[1].id,'demo')
    assert.equal((await call('agents/test',{engine:'workbuddy'})).account,'installed')
    await call('config',{workbuddyModel:'demo',workbuddyKey:'test-buddy-key',feishuEngine:'workbuddy'})
    assert.equal((await call('agents/test',{engine:'workbuddy',verify:true})).account,'verified')
    const state=await call('state')
    assert.equal(state.config.feishuEngine,'workbuddy')
    assert.equal(state.config.hasWorkbuddyKey,true)
    assert.ok(!JSON.stringify(state).includes('test-buddy-key'))
    await call('config',{workbuddyKey:''})
    assert.ok(!readFileSync(envPath,'utf8').includes('test-buddy-key'))
  } finally { await instance.close() }
})

test('WorkBuddy CLI 账号模式隔离 API Key，DeepSeek Harness 双模式配置与缓存失效',async t=>{
  const {base,web,envPath} = await fixture(t,{runner:undefined},defaults)
  const wbCli = join(base,'wb-cli.mjs')
  writeFileSync(wbCli,`
    const args = process.argv.slice(2)
    if (args.includes('--help')) console.log('--model <model> Currently supported: (auto, glm-5.1)')
    else if (args.includes('--version')) console.log('2.185.0')
    else {
      if (process.env.CODEBUDDY_API_KEY || process.env.CODEBUDDY_INTERNET_ENVIRONMENT) process.exit(2)
      console.log(JSON.stringify([{type:'result',subtype:'success',result:'OK',is_error:false}]))
    }`)
  const dshCli = join(base,'dsh-cli.mjs')
  writeFileSync(dshCli,`
    const fs = await import('node:fs')
    const args = process.argv.slice(2)
    if (args.includes('--version')) { console.log('0.3.0-rc.4'); process.exit(0) }
    if (args.includes('--dump-config')) {
      const idx = args.indexOf('--patch')
      const patchText = idx >= 0 ? fs.readFileSync(args[idx+1],'utf8') : ''
      console.log(patchText)
      process.exit(0)
    }
    const prompt = fs.readFileSync(0,'utf8')
    if (!prompt.includes('请只回复 OK') || process.env.FEISHU_APP_SECRET) process.exit(1)
    if (process.env.DEEPSEEK_API_KEY === 'sk-valid-dsh-key') {
      console.log(JSON.stringify({type:'session',sessionId:'s1',cwd:process.cwd()}))
      console.log(JSON.stringify({type:'final',sessionId:'s1',reason:{kind:'completed'},text:'OK'}))
      process.exit(0)
    }
    console.log(JSON.stringify({type:'error',message:'401 Unauthorized: DEEPSEEK_API_KEY missing'}))
    process.exit(1)`)
  await web.close()
  writeFileSync(envPath,defaults+`KAIRO_WORKBUDDY_BIN=${wbCli}\nKAIRO_WORKBUDDY_AUTH_MODE=cli\nKAIRO_WORKBUDDY_API_KEY=stale-key\nKAIRO_DSH_BIN=${dshCli}\n`)
  const instance = await createWebServer({baseDir:base,port:0})
  try {
    const call = async (path:string, body?:unknown) => {
      const res = await fetch(instance.url+'/api/'+path,{method:body?'POST':'GET',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
      assert.equal(res.status,200)
      return res.json()
    }
    // WorkBuddy 显式 CLI 模式即使配置了旧 key 也必须彻底剥离 CODEBUDDY_API_KEY 并验证成功
    const wbVerify = await call('agents/test',{engine:'workbuddy',verify:true})
    assert.equal(wbVerify.ok,true)
    assert.equal(wbVerify.account,'verified')
    assert.equal(wbVerify.effectiveAuthMode,'cli')

    // DeepSeek Harness 先配有效 Key 验证通过，再切无 Key 账号模式验证失败，必须立即清除旧 ok 绿标缓存
    await call('config',{dshKey:'sk-valid-dsh-key',dshAuthMode:'apikey',feishuEngine:'dsh',staffEngine:'dsh'})
    const dshOk = await call('agents/test',{engine:'dsh',verify:true})
    assert.equal(dshOk.ok,true)
    assert.equal(dshOk.account,'verified')
    const state1 = await call('state')
    assert.equal(state1.config.feishuEngine,'dsh')
    assert.equal(state1.config.staffEngine,'dsh')
    assert.equal(state1.config.hasDshKey,true)
    assert.ok(!JSON.stringify(state1).includes('sk-valid-dsh-key'))

    await call('config',{dshAuthMode:'account'})
    const dshFail = await call('agents/test',{engine:'dsh',verify:true})
    assert.equal(dshFail.ok,false)
    assert.equal(dshFail.account,'signedOut')
    const state2 = await call('state')
    assert.equal(state2.agentsSummary.dsh.status,'fail')

    // 验证失败（无效 API Key）后，即使被动重新检测，状态也不能重新变绿；且飞书连接测试也必须反映失败
    await call('config',{dshKey:'sk-invalid-dsh-key',dshAuthMode:'apikey'})
    const invalidVerify = await call('agents/test',{engine:'dsh',verify:true})
    assert.equal(invalidVerify.ok,false)
    const passiveAfterFail = await call('agents/test',{engine:'dsh',force:true,verify:false})
    assert.equal(passiveAfterFail.ok,false)
    const state3 = await call('state')
    assert.equal(state3.agentsSummary.dsh.status,'fail')
    const connTest = await call('connection/test',{})
    assert.equal(connTest.codex.ok,false)

    // 误粘贴进聊天消息的 workbuddyKey / dshKey 必须在 /api/state 返回前被完整脱敏
    await call('config',{workbuddyKey:'wb-super-secret-999',dshKey:'dsh-super-secret-888'})
    instance.app.store.addChatMessage({channel:'web',sender:'boss',text:'测试密钥 wb-super-secret-999 和 dsh-super-secret-888'},'ou_boss')
    const state4Text = JSON.stringify(await call('state'))
    assert.ok(!state4Text.includes('wb-super-secret-999'))
    assert.ok(!state4Text.includes('dsh-super-secret-888'))

    // 产物扫描必须拦截 CODEBUDDY_API_KEY、JSON 密钥字段以及实际配置的密钥字面值
    const artDir = join(base,'art-leak-test')
    mkdirSync(artDir,{recursive:true})
    writeFileSync(join(artDir,'a.txt'),'CODEBUDDY_API_KEY=anything')
    writeFileSync(join(artDir,'b.json'),'{"dshKey":"nonstandard-secret-val"}')
    writeFileSync(join(artDir,'c.md'),'plain leak: custom-configured-key-12345')
    const scan = validateAndSnapshotArtifacts(artDir,['a.txt','b.json','c.md'],false,['custom-configured-key-12345'])
    assert.equal(scan.valid.length,0)
    assert.equal(scan.rejected.length,3)
  } finally { await instance.close() }
})

test('WorkBuddy / DSH 宿主层工作区 MCP 严格只读，拦截写入删除操作',async t=>{
  let turn = 0
  const seenTools: string[][] = []
  const seenResults: Array<{isError?: boolean, result?: string}> = []
  const {web,store} = await fixture(t,{
    runner:{
      async run(req) {
        const ctx = req.contextData as {
          kairoWorkspaceTools?: Array<{name:string}>
          kairoWorkspaceResults?: Array<{isError?: boolean, result?: string}>
        }
        if (ctx.kairoWorkspaceTools) seenTools.push(ctx.kairoWorkspaceTools.map(x=>x.name))
        if (ctx.kairoWorkspaceResults?.length) seenResults.push(ctx.kairoWorkspaceResults.at(-1)!)
        turn++
        if (turn === 1) {
          return {ok:true,text:'{"kairoWorkspaceMcp":{"name":"domain_create","arguments":{"name":"非法新建"}}}'}
        }
        return {ok:true,text:'已收到只读限制提示。'}
      },
    },
  })
  const convRes = await fetch(web.url+'/api/conversations',{
    method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({engine:'dsh',text:'帮我新建一个业务线'}),
  })
  assert.equal(convRes.status,200)
  const conv = await convRes.json() as {ok:boolean, id:string}
  assert.equal(conv.ok,true)
  // 等待新会话对应的 BossDesk 完成本轮异步工作区桥接调用
  await new Promise(resolve => setTimeout(resolve, 150))
  const detail = await (await fetch(web.url+'/api/conversations/'+conv.id)).json() as {messages:Array<{sender:string,text:string}>}
  assert.ok(detail.messages.some(m => m.sender === 'assistant' && m.text.includes('只读限制')))
  assert.ok(seenTools.length >= 1)
  assert.deepEqual(seenTools[0].sort(),['domain_list','knowledge_list','knowledge_read'])
  assert.equal(seenResults[0]?.isError,true)
  assert.match(seenResults[0]?.result || '',/只读模式/)
  assert.ok(!existsSync(join(store.baseDir,'knowledge','非法新建')))
})
