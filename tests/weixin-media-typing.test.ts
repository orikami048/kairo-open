import assert from 'node:assert/strict'
import { createCipheriv, randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { Store } from '../src/store.ts'
import { WeixinApi } from '../src/weixin-api.ts'
import { WeixinReplies } from '../src/weixin-replies.ts'

test('个人微信 API：支持 image_item / file_item 解析、AES 加解密下载与输入中状态', async () => {
  const aesKey = randomBytes(16)
  const plain = Buffer.from('hello-weixin-file')
  const cipher = createCipheriv('aes-128-ecb', aesKey, null)
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()])
  const calls: Array<{ url: string, body?: unknown }> = []

  const api = new WeixinApi(async (input, init) => {
    const url = String(input)
    calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined })
    if (url.includes('/getupdates')) {
      return Response.json({
        ret: 0,
        get_updates_buf: 'cur_2',
        msgs: [
          {
            message_type: 1,
            from_user_id: 'u_alice',
            message_id: '101',
            context_token: 'ctx_1',
            item_list: [{
              type: 2,
              image_item: {
                url: 'https://novac2c.cdn.weixin.qq.com/c2c/download?id=1',
                aes_key: aesKey.toString('hex'),
                file_name: 'quote.jpg',
                mid_size: encrypted.length,
              },
            }],
          },
          {
            message_type: 1,
            from_user_id: 'u_alice',
            message_id: '102',
            context_token: 'ctx_2',
            item_list: [{
              type: 4,
              file_item: {
                media: { encrypt_query_param: 'enc_abc', aes_key: Buffer.from(aesKey.toString('hex')).toString('base64') },
                file_name: '合同草案.pdf',
                len: String(plain.length),
              },
            }],
          },
          {
            // SSRF 防护：非 weixin.qq.com 的附件地址应被忽略
            message_type: 1,
            from_user_id: 'u_alice',
            message_id: '103',
            context_token: 'ctx_3',
            item_list: [{ type: 2, image_item: { url: 'https://evil.test/steal.png' } }],
          },
        ],
      })
    }
    if (url.includes('/getconfig')) {
      return Response.json({ ret: 0, typing_ticket: 'ticket_xyz' })
    }
    if (url.includes('/sendtyping')) {
      return Response.json({ ret: 0 })
    }
    if (url.includes('novac2c.cdn.weixin.qq.com')) {
      return new Response(new Uint8Array(encrypted), { status: 200, headers: { 'content-type': 'image/jpeg' } })
    }
    throw new Error('unexpected url: ' + url)
  })

  const account = { bot: 'bot_1', user: 'u_alice', token: 'tok_1', base: 'https://ilinkai.weixin.qq.com' }
  const res = await api.updates(account, 'cur_1', new AbortController().signal)
  assert.equal(res.cursor, 'cur_2')
  assert.equal(res.messages.length, 2)
  assert.equal(res.messages[0].text, '[图片]')
  assert.equal(res.messages[0].media?.[0].type, 'image')
  assert.equal(res.messages[1].text, '[文件: 合同草案.pdf]')
  assert.equal(res.messages[1].media?.[0].fileName, '合同草案.pdf')

  const downloaded = await api.downloadMedia!(account, res.messages[0].media![0], new AbortController().signal)
  assert.deepEqual(downloaded.buffer, plain)

  const cfg = await api.getConfig!(account, 'u_alice', 'ctx_1', new AbortController().signal)
  assert.equal(cfg.typingTicket, 'ticket_xyz')
  await api.sendTyping!(account, 'u_alice', 'ticket_xyz', 1, new AbortController().signal)
  await api.sendTyping!(account, 'u_alice', 'ticket_xyz', 2, new AbortController().signal)
  assert.ok(calls.some(c => c.url.includes('/sendtyping')))
})

test('微信回复引擎：将已校验图片路径透传给视觉模型', async t => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  let seenImages: string[] | undefined
  const replies = new WeixinReplies({
    store,
    owner: 'ou_boss',
    update() {},
    runner: {
      async run(req) {
        seenImages = req.images
        return { ok: true, text: '已识别图片' }
      },
    },
  })
  const entry = replies.begin('default', 'weixin')
  const answer = await replies.generate(entry, '帮我看看这张图', [], false, undefined, ['C:/tmp/a.png'])
  assert.equal(answer, '已识别图片')
  assert.deepEqual(seenImages, ['C:/tmp/a.png'])
})
