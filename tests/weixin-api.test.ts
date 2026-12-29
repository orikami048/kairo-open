import assert from 'node:assert/strict'
import { test } from 'node:test'
import { WeixinApi, WX_BASE, WxExpired } from '../src/weixin-api.ts'
import type { WxApi } from '../src/weixin-api.ts'

const signal = new AbortController().signal
const account = { bot: 'bot', user: 'owner', token: 'fake-token', base: WX_BASE }
const msg = { id: '1', user: 'peer', text: 'hi', context: 'ctx' }
const baseInfo = { channel_version: '2.4.10', bot_agent: 'Kairo' }

function mock(...responses: unknown[]) {
  const calls: Request[] = []
  const api: WxApi = new WeixinApi(async (input, init) => {
    calls.push(new Request(input, init))
    const next = responses.shift()
    if (next instanceof Error) throw next
    if (next instanceof Response) return next
    return new Response(typeof next === 'string' ? next : JSON.stringify(next))
  })
  return { api, calls }
}

function checkRequest(req: Request, method: string) {
  assert.equal(req.redirect, 'error')
  assert.equal(req.method, method)
  assert.equal(req.headers.get('iLink-App-Id'), 'bot')
  assert.equal(req.headers.get('iLink-App-ClientVersion'), String(0x02040a))
  if (method === 'GET') {
    assert.equal(req.headers.has('Authorization'), false)
    return
  }
  assert.equal(req.headers.get('Content-Type'), 'application/json')
  assert.equal(req.headers.get('AuthorizationType'), 'ilink_bot_token')
  assert.equal(req.headers.get('Authorization'), 'Bearer fake-token')
  const uin = Buffer.from(req.headers.get('X-WECHAT-UIN') ?? '', 'base64').toString()
  assert.match(uin, /^\d+$/)
  assert.ok(Number(uin) <= 0xffffffff)
}

test('扫码、验证码、切换域名和确认登录', async () => {
  const base = 'https://region.weixin.qq.com'
  const { api, calls } = mock(
    { qrcode: 'a&b', qrcode_img_content: 'image' },
    { status: 'scaned_but_redirect', redirect_host: 'region.weixin.qq.com' },
    { status: 'need_verify_code' },
    { status: 'confirmed', ilink_bot_id: 'bot', ilink_user_id: 'owner', bot_token: account.token, baseurl: WX_BASE + '/' },
    { status: 'confirmed', ilink_bot_id: 'bot', bot_token: 'token', baseurl: base },
  )
  assert.deepEqual(await api.qr(signal), { key: 'a&b', content: 'image' })
  assert.deepEqual(await api.poll('a&b', WX_BASE, signal), { status: 'scaned_but_redirect', base })
  assert.deepEqual(await api.poll('a&b', base, signal), { status: 'need_verify_code' })
  assert.deepEqual(await api.poll('a&b', base, signal, '+1'), { status: 'confirmed', account })
  assert.deepEqual(await api.poll('key', base, signal), { status: 'confirmed', account: { bot: 'bot', token: 'token', base } })
  assert.equal(calls[0].url, 'https://ilinkai.weixin.qq.com/ilink/bot/get_bot_qrcode?bot_type=3')
  assert.equal(calls[1].url, WX_BASE + '/ilink/bot/get_qrcode_status?qrcode=a%26b')
  assert.equal(calls[3].url, base + '/ilink/bot/get_qrcode_status?qrcode=a%26b&verify_code=%2B1')
  for (const req of calls) checkRequest(req, 'GET')
})

test('拒绝非官方地址、凭证、端口及不合法的服务端跳转', async () => {
  const { api, calls } = mock(
    { status: 'scaned_but_redirect', redirect_host: 'weixin.qq.com.evil.example' },
    { status: 'confirmed', ilink_bot_id: 'bot', bot_token: 'token', baseurl: 'http://weixin.qq.com' },
  )
  for (const base of ['http://weixin.qq.com', 'https://fakeweixin.qq.com', 'https://a@weixin.qq.com',
    WX_BASE + ':443', WX_BASE + ':8080', WX_BASE + '/extra', WX_BASE + '?query', WX_BASE + '#fragment']) {
    await assert.rejects(api.updates({ ...account, base }, '', signal))
  }
  assert.equal(calls.length, 0)
  await assert.rejects(api.poll('key', WX_BASE, signal))
  await assert.rejects(api.poll('key', 'https://weixin.qq.com', signal))
  assert.equal(calls.length, 2)
})

test('精确保留 int64，过滤群、自身、重复和非文本消息', async () => {
  const item = { type: 1, text_item: { text: 'hi' } }
  const row = { message_type: 1, from_user_id: 'peer', context_token: 'ctx', item_list: [item] }
  const rows = [
    { ...row, message_id: '9007199254740992' }, { ...row, message_id: '9007199254740993' },
    { ...row, message_id: '9007199254740992' },
    { ...row, message_id: 'x', item_list: [item, { ...item, type: 2 }, item] },
    { ...row, message_id: 2, group_id: 'group' }, { ...row, message_id: 3, from_user_id: 'a@chatroom' },
    { ...row, message_id: 4, from_user_id: 'owner' }, { ...row, message_id: 5, from_user_id: 'bot' },
    { ...row, message_id: 6, message_type: 2 }, { ...row, message_id: 7, item_list: [{ type: 2 }] },
  ]
  const { api, calls } = mock(JSON.stringify({ ret: 0, errcode: 0, get_updates_buf: 'next', msgs: rows })
    .replace(/"(\d{16})"/g, '$1'))
  assert.deepEqual(await api.updates(account, 'old', signal), { cursor: 'next', messages: [
    { ...msg, id: '9007199254740992' }, { ...msg, id: '9007199254740993' }, { ...msg, id: 'x', text: 'hi\nhi' },
    { ...msg, id: '4', user: 'owner' },
  ] })
  checkRequest(calls[0], 'POST')
  assert.equal(calls[0].url, WX_BASE + '/ilink/bot/getupdates')
  assert.deepEqual(await calls[0].json(), { get_updates_buf: 'old', base_info: baseInfo })
})

test('长回复按 UTF-8 字节顺序分段，保留上下文且 client_id 唯一', async () => {
  const { api, calls } = mock({}, {}, {})
  const text = 'a'.repeat(1999) + '😀中文'
  await api.send(account, msg, text, signal)
  assert.equal(calls.length, 2)
  const ids = new Set<string>()
  let result = ''
  for (const req of calls) {
    checkRequest(req, 'POST')
    assert.equal(req.url, WX_BASE + '/ilink/bot/sendmessage')
    const body = JSON.parse(await req.text())
    const part = body.msg.item_list[0].text_item.text
    assert.ok(Buffer.byteLength(part) <= 2000)
    result += part
    assert.ok(body.msg.client_id)
    ids.add(body.msg.client_id)
    assert.deepEqual(body, { base_info: baseInfo, msg: {
      from_user_id: '', to_user_id: 'peer', client_id: body.msg.client_id, message_type: 2,
      message_state: 2, context_token: 'ctx', item_list: [{ type: 1, text_item: { text: part } }],
    } })
  }
  assert.equal(ids.size, 2)
  assert.equal(result, text)
})

test('区分过期和普通错误，异常不回显敏感字段', async () => {
  const { api } = mock({ ret: -14 }, { ret: -1, errcode: -14 }, { ret: 1, errmsg: 'secret' },
    { errcode: 2 }, new Error('secret'), 'secret', new Response('secret', { status: 502 }))
  await assert.rejects(api.updates(account, '', signal), WxExpired)
  await assert.rejects(api.send(account, msg, 'hi', signal), WxExpired)
  for (let i = 0; i < 5; i++) {
    await assert.rejects(api.poll('secret', WX_BASE, signal), { message: '微信接口请求失败' })
  }
})

test('长轮询超时保留游标，发送和取码超时抛错', async () => {
  const timeout = new DOMException('secret', 'TimeoutError')
  const { api } = mock(timeout, timeout, timeout, timeout)
  assert.deepEqual(await api.updates(account, 'old', signal), { cursor: 'old', messages: [], timedOut: true })
  assert.deepEqual(await api.poll('key', WX_BASE, signal), { status: 'wait' })
  await assert.rejects(api.send(account, msg, 'hi', signal), /超时/)
  await assert.rejects(api.qr(signal), /超时/)
})

test('主动取消中止在途请求，已取消时不发请求', async () => {
  const controller = new AbortController()
  let count = 0
  const api = new WeixinApi(async (_, init) => {
    count++
    return new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('secret')), { once: true })
    })
  })
  const pending = api.updates(account, '', controller.signal)
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  await assert.rejects(api.qr(controller.signal), { name: 'AbortError' })
  assert.equal(count, 1)
})
