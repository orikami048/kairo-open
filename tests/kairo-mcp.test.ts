import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { test } from 'node:test'
import { Store } from '../src/store.ts'
import { createWebServer } from '../src/web.ts'

function rpc(id: number, method: string, params: Record<string, unknown> = {}) {
  return { jsonrpc: '2.0', id, method, params }
}

test('外部 MCP 默认开启、Token 分权 Fail-Closed、隐私过滤、隔离聊天、脱敏与 stdio 代理端到端', async t => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const seenRunnerCalls: Array<{ chatOnly?: boolean, skipExtensions?: boolean, access?: string }> = []
  let leakedToken = ''
  const web = await createWebServer({
    port: 0,
    store,
    runner: {
      async run(req) {
        seenRunnerCalls.push({ chatOnly: req.chatOnly, skipExtensions: req.skipExtensions, access: req.access })
        return { ok: true, text: `隔离回复:${leakedToken || 'clean'}` }
      },
    },
  })
  t.after(() => web.close())

  const postMcp = async (body: unknown, token?: string) => {
    const res = await fetch(web.url + '/mcp', {
      method: 'POST',
      headers: {
        origin: web.url,
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    })
    return { status: res.status, data: res.status === 202 ? null : await res.json() }
  }

  // 1) 默认开启，未创建 Token 前本机同源可用，且返回 24 个工具
  const status0 = await (await fetch(web.url + '/api/mcp/status')).json()
  assert.equal(status0.enabled, true)
  assert.equal(status0.authMode, 'local_default')
  assert.equal(status0.tools.length, 24)
  assert.equal((await postMcp({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202)
  const defaultList = await postMcp(rpc(1, 'tools/list'))
  assert.equal(defaultList.status, 200)
  assert.equal(defaultList.data.result.tools.length, 24)

  // 2) 签发 read Token 后，自动切为强校验 Fail-Closed：匿名请求立即 401
  const readIssued = await (await fetch(web.url + '/api/mcp/tokens', {
    method: 'POST',
    headers: { origin: web.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: '只读测试', scope: 'read' }),
  })).json()
  assert.equal(readIssued.ok, true)
  assert.ok(String(readIssued.token).startsWith('kmcp_'))
  assert.equal((await postMcp(rpc(2, 'tools/list'))).status, 401)

  // read Token 仅见 13 个只读工具，强行调用控制工具被拒绝并记审计
  const readList = await postMcp(rpc(3, 'tools/list'), readIssued.token)
  assert.equal(readList.status, 200)
  assert.equal(readList.data.result.tools.length, 13)
  const deniedWrite = await postMcp(rpc(4, 'tools/call', { name: 'domain_create', arguments: { name: '越权测试' } }), readIssued.token)
  assert.equal(deniedWrite.status, 200)
  assert.equal(deniedWrite.data.result.isError, true)

  // 3) 签发 control Token：隔离聊天、拒绝斜杠命令、过滤 privateTurn、脱敏
  const ctrlIssued = await (await fetch(web.url + '/api/mcp/tokens', {
    method: 'POST',
    headers: { origin: web.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'Codex 测试', scope: 'control' }),
  })).json()
  leakedToken = ctrlIssued.token
  const ctrlList = await postMcp(rpc(5, 'tools/list'), ctrlIssued.token)
  assert.equal(ctrlList.data.result.tools.length, 24)

  const badSlash = await postMcp(rpc(6, 'tools/call', { name: 'conversation_chat', arguments: { text: '/schedule 每天9点汇报' } }), ctrlIssued.token)
  assert.equal(badSlash.data.result.isError, true)

  const chatOut = await postMcp(rpc(7, 'tools/call', { name: 'conversation_chat', arguments: { text: '简单总结一下当前状态' } }), ctrlIssued.token)
  assert.equal(chatOut.data.result.isError, false)
  assert.equal(seenRunnerCalls.length, 1)
  assert.deepEqual(seenRunnerCalls[0], { chatOnly: true, skipExtensions: true, access: 'read' })
  const chatPayload = JSON.parse(chatOut.data.result.content[0].text)
  assert.equal(chatPayload.ok, true)

  // 插入一条私密消息及其回复，conversation_get 必须隐藏两者
  store.addChatMessage({ channel: 'web', sender: 'boss', text: '别记下来，这是我私人密码讨论' }, 'local-boss', chatPayload.conversationId)
  store.addChatMessage({ channel: 'web', sender: 'assistant', text: '好的，私人回复不应暴露' }, 'local-boss', chatPayload.conversationId)
  const convGet = await postMcp(rpc(8, 'tools/call', { name: 'conversation_get', arguments: { id: chatPayload.conversationId } }), readIssued.token)
  const convText = convGet.data.result.content[0].text
  assert.doesNotMatch(convText, /私人密码讨论|私人回复不应暴露/)

  // 4) kairo-mcp.ts stdio 桥端到端连通运行中的 Kairo /mcp
  const stdioResult = await new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, [join(process.cwd(), 'src', 'kairo-mcp.ts')], {
      env: { ...process.env, KAIRO_MCP_URL: web.url + '/mcp', KAIRO_MCP_TOKEN: readIssued.token },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let out = ''
    let err = ''
    child.stdout.on('data', chunk => { out += chunk.toString('utf8') })
    child.stderr.on('data', chunk => { err += chunk.toString('utf8') })
    child.on('error', reject)
    child.on('close', code => code === 0 ? resolve(out) : reject(new Error(`exit ${code}: ${err}`)))
    child.stdin.write(JSON.stringify(rpc(9, 'tools/call', { name: 'health_get', arguments: {} })) + '\n')
    child.stdin.end()
  })
  const parsedStdio = JSON.parse(stdioResult.trim())
  assert.equal(parsedStdio.id, 9)
  assert.equal(parsedStdio.result.isError, false)

  // 5) 暂停外部 MCP 立即返回 403；恢复后撤销 Token 立即返回 401
  await fetch(web.url + '/api/mcp/toggle', {
    method: 'POST',
    headers: { origin: web.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: false }),
  })
  assert.equal((await postMcp(rpc(10, 'tools/list'), readIssued.token)).status, 403)
  await fetch(web.url + '/api/mcp/toggle', {
    method: 'POST',
    headers: { origin: web.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true }),
  })
  const delRes = await fetch(web.url + '/api/mcp/tokens/' + encodeURIComponent(readIssued.record.id), {
    method: 'DELETE',
    headers: { origin: web.url },
  })
  assert.equal(delRes.status, 200)
  assert.equal((await postMcp(rpc(11, 'tools/list'), readIssued.token)).status, 401)

  // 6) 审计日志记录了调用，但绝不含敏感正文或 Token 明文
  const statusFinal = await (await fetch(web.url + '/api/mcp/status')).json()
  assert.ok(statusFinal.audit.length >= 4)
  assert.doesNotMatch(JSON.stringify(statusFinal), new RegExp(readIssued.token))
  assert.doesNotMatch(JSON.stringify(statusFinal.audit), /私人密码讨论|简单总结/)
})
