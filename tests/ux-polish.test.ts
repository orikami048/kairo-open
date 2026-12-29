import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Store } from '../src/store.ts'
import { createWebServer } from '../src/web.ts'
import { RESTART_EXIT_CODE } from '../src/supervisor.ts'
import { inspectFeishuPermissions } from '../src/web/feishu-permissions.ts'

test('服务元数据、一键重启接口（守护/手动模式）与退出码常量', async t => {
  assert.equal(RESTART_EXIT_CODE, 75)
  const store = new Store(':memory:')
  writeFileSync(join(store.baseDir, '.env'), 'BOSS_OPEN_ID=ou_boss\nFEISHU_APP_ID=\nFEISHU_APP_SECRET=\n')
  let restarted = 0
  const web = await createWebServer({
    port: 0,
    store,
    onRestart: () => { restarted++ },
  })
  t.after(async () => { await web.close(); store.close() })

  const state = await (await fetch(web.url + '/api/state')).json()
  assert.equal(typeof state.server.version, 'string')
  assert.ok(state.server.bootId.length >= 8)

  const live = await (await fetch(web.url + '/api/health/live')).json()
  assert.equal(live.bootId, state.server.bootId)
  assert.equal(live.version, state.server.version)

  const res = await (await fetch(web.url + '/api/system/restart', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })).json()
  assert.equal(res.ok, true)
  assert.equal(res.restarting, true)
  await delay(20)
  assert.equal(restarted, 1)

  // 非守护模式且无 onRestart 回调时，返回清晰手动提示而不崩溃
  const prevEnv = process.env.KAIRO_SUPERVISED
  delete process.env.KAIRO_SUPERVISED
  const store2 = new Store(':memory:')
  const web2 = await createWebServer({ port: 0, store: store2 })
  t.after(async () => {
    if (prevEnv !== undefined) process.env.KAIRO_SUPERVISED = prevEnv
    await web2.close()
    store2.close()
  })
  const manual = await (await fetch(web2.url + '/api/system/restart', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })).json()
  assert.equal(manual.ok, false)
  assert.equal(manual.mode, 'manual')
  assert.match(manual.detail, /启动 Kairo\.cmd/)
})

test('飞书权限体检清单识别已开通/缺失权限、生成一键申请链接且不泄露密钥', async t => {
  const emptyReport = await inspectFeishuPermissions({ appId: '', appSecret: '' })
  assert.equal(emptyReport.ok, false)
  assert.match(emptyReport.error!, /App ID/)

  const secret = 'super-secret-value-xyz'
  const mockFetch: typeof fetch = async (url, opts) => {
    const u = new URL(String(url))
    assert.equal(u.origin, 'https://open.feishu.cn')
    assert.equal(opts?.redirect, 'error')
    if (u.pathname.endsWith('/tenant_access_token/internal')) {
      return Response.json({ code: 0, tenant_access_token: 'tok_secret_123' })
    }
    if (u.pathname.endsWith('/application/v6/scopes')) {
      return Response.json({
        code: 0,
        data: {
          scopes: [
            { scope_name: 'im:message:send_as_bot', grant_status: 1, scope_type: 'tenant' },
            { scope_name: 'im:message.p2p_msg:readonly', grant_status: 1, scope_type: 'tenant' },
            { scope_name: 'contact:user.base:readonly', grant_status: 1, scope_type: 'tenant' },
            { scope_name: 'approval:approval', grant_status: 0, scope_type: 'tenant' },
            { scope_name: 'docx:document:readonly', grant_status: 1, scope_type: 'user' },
          ],
        },
      })
    }
    throw new Error('unexpected ' + u.pathname)
  }

  const store = new Store(':memory:')
  writeFileSync(join(store.baseDir, '.env'), `BOSS_OPEN_ID=ou_boss\nFEISHU_APP_ID=cli_test99\nFEISHU_APP_SECRET=${secret}\n`)
  const web = await createWebServer({ port: 0, store, feishuFetch: mockFetch })
  t.after(async () => { await web.close(); store.close() })

  const report = await (await fetch(web.url + '/api/feishu/permissions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })).json()
  assert.equal(report.ok, true)
  assert.equal(report.summary.granted, 3)
  assert.equal(report.summary.missingRequired, 0)
  assert.equal(report.summary.missingTotal, report.summary.total - 3)
  assert.match(report.batchApplyUrl, /https:\/\/open\.feishu\.cn\/app\/cli_test99\/auth\?q=/)
  assert.match(report.batchApplyUrl, /approval%3Aapproval/)
  assert.match(report.batchApplyUrl, /docs%3Adocument\.media%3Aupload/)
  const approvalItem = report.items.find((i: { id: string }) => i.id === 'approval')
  assert.equal(approvalItem.granted, false)
  assert.match(approvalItem.applyUrl, /approval%3Aapproval/)
  assert.doesNotMatch(JSON.stringify(report), new RegExp(`${secret}|tok_secret_123`))
})

test('员工会话页直接发飞书消息：未连接诚实报错不伪造气泡，已连接实发并记入往来记录', async t => {
  const store = new Store(':memory:')
  writeFileSync(join(store.baseDir, '.env'), 'BOSS_OPEN_ID=ou_boss\nFEISHU_APP_ID=cli_demo\nFEISHU_APP_SECRET=sec_demo\n')
  const sent: Array<{ openId: string, text: string }> = []
  const web = await createWebServer({
    port: 0,
    store,
    transportFactory: () => ({
      async start() {},
      close() {},
      async sendText(openId, text) {
        sent.push({ openId, text })
        return { status: 'accepted', remoteId: 'om_sent_1' }
      },
      async sendCard() { return 'om_card_1' },
      async patchCard() {},
    }),
  })
  t.after(async () => { await web.close(); store.close() })

  async function post(path: string, body: unknown, expectedStatus = 200) {
    const res = await fetch(web.url + '/api/' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    const json = await res.json()
    assert.equal(res.status, expectedStatus, JSON.stringify(json))
    return json
  }

  // 不能给自己发消息，也不能发空文本
  await post('staff/threads/ou_boss/send', { text: '你好' }, 400)
  await post('staff/threads/ou_emp1/send', { text: '   ' }, 400)

  // 未连接飞书时，诚实返回 ok: false，不伪造已发送消息记录
  const offline = await post('staff/threads/ou_emp1/send', { text: '请尽快把发票发我' })
  assert.equal(offline.ok, false)
  assert.equal(sent.length, 0)
  const beforeThread = await (await fetch(web.url + '/api/staff/threads/ou_emp1')).json()
  assert.equal(beforeThread.messages.length, 0)

  // 连接飞书后，实发消息并写入员工往来记录
  await post('feishu/start', {})
  const okRes = await post('staff/threads/ou_emp1/send', { text: '明早 10 点前发我最终版报价' })
  assert.equal(okRes.ok, true)
  assert.deepEqual(sent, [{ openId: 'ou_emp1', text: '明早 10 点前发我最终版报价' }])
  const afterThread = await (await fetch(web.url + '/api/staff/threads/ou_emp1')).json()
  assert.equal(afterThread.messages.length, 1)
  assert.equal(afterThread.messages[0].direction, 'out')
  assert.equal(afterThread.messages[0].kind, 'boss_reply')
  assert.equal(afterThread.messages[0].text, '明早 10 点前发我最终版报价')
})
