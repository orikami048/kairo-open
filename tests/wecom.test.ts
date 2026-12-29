import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { WeComChannel, type WeComClientLike } from '../src/wecom.ts'

test('企业微信渠道：脱敏快照、群聊静默省额度、流式回复、隔离权限与附件安全下载', async t => {
  const baseDir = mkdtempSync(join(tmpdir(), 'kairo-wecom-'))
  t.after(() => rmSync(baseDir, { recursive: true, force: true }))

  const handlers = new Map<string, Array<(...args: unknown[]) => void>>()
  const streams: Array<{ streamId: string, content: string, finish?: boolean }> = []
  const runs: Array<{ access?: string, chatOnly?: boolean, skipExtensions?: boolean, prompt?: string }> = []
  const fakeClient: WeComClientLike = {
    connect() {
      queueMicrotask(() => handlers.get('authenticated')?.forEach(fn => fn()))
      return this
    },
    disconnect() {},
    on(event: string, fn: (...args: any[]) => void) {
      const list = handlers.get(event) ?? []
      list.push(fn)
      handlers.set(event, list)
      return this
    },
    async replyStreamNonBlocking(_frame, streamId, content, finish) {
      streams.push({ streamId, content, finish })
      return { headers: { req_id: 'r1' }, errcode: 0 }
    },
    async sendMessage() {
      return { headers: { req_id: 'r2' }, errcode: 0 }
    },
    async downloadFile() {
      return { buffer: Buffer.from('PDF-TEST'), filename: '../evil-quote.pdf' }
    },
  }

  const channel = new WeComChannel({
    baseDir,
    runner: {
      async run(req) {
        runs.push({ access: req.access, chatOnly: req.chatOnly, skipExtensions: req.skipExtensions, prompt: req.prompt })
        return { ok: true, text: '已收到并整理完成' }
      },
    },
    update() {},
    clientFactory: () => fakeClient,
  })

  channel.configure({
    botId: 'aib_1234567890',
    secret: 'super-secret-value-never-leak',
    engine: 'default',
    groupMode: 'smart',
  })
  assert.doesNotMatch(JSON.stringify(channel.snapshot()), /super-secret-value-never-leak/)
  assert.ok(channel.snapshot().botIdMasked.endsWith('7890'))

  await channel.start()
  await flush()
  assert.equal(channel.snapshot().status, 'connected')

  // 1) 无关群聊闲聊 -> 静默不调模型
  handlers.get('message.text')?.forEach(fn => fn({
    headers: { req_id: 'req-1' },
    body: { msgtype: 'text', msgid: 'm1', aibotid: 'aib_1234567890', chattype: 'group', chatid: 'chat_1', from: { userid: 'u1' }, text: { content: '收到谢谢' } },
  }))
  await flush()
  assert.equal(runs.length, 0)
  assert.equal(channel.snapshot().silentCount, 1)

  // 2) @Kairo 群消息 + 带隔离参数 + 流式回复
  handlers.get('message.text')?.forEach(fn => fn({
    headers: { req_id: 'req-2' },
    body: { msgtype: 'text', msgid: 'm2', aibotid: 'aib_1234567890', chattype: 'group', chatid: 'chat_1', from: { userid: 'u1' }, text: { content: '@Kairo 帮我看下' } },
  }))
  await new Promise(r => setTimeout(r, 40))
  assert.equal(runs.length, 1)
  assert.deepEqual(
    { access: runs[0].access, chatOnly: runs[0].chatOnly, skipExtensions: runs[0].skipExtensions },
    { access: 'read', chatOnly: true, skipExtensions: true },
  )
  assert.equal(streams.length, 2)
  assert.equal(streams[0].finish, false)
  assert.equal(streams[1].finish, true)
  assert.equal(streams[1].content, '已收到并整理完成')

  // 3) 重复 msgid 去重
  handlers.get('message.text')?.forEach(fn => fn({
    headers: { req_id: 'req-2-dup' },
    body: { msgtype: 'text', msgid: 'm2', aibotid: 'aib_1234567890', chattype: 'group', chatid: 'chat_1', from: { userid: 'u1' }, text: { content: '@Kairo 帮我看下' } },
  }))
  await new Promise(r => setTimeout(r, 20))
  assert.equal(runs.length, 1)

  // 4) 单聊文件消息 -> 下载落盘并清理穿越文件名
  handlers.get('message.file')?.forEach(fn => fn({
    headers: { req_id: 'req-3' },
    body: { msgtype: 'file', msgid: 'm3', aibotid: 'aib_1234567890', chattype: 'single', from: { userid: 'u2' }, file: { url: 'https://wecom.example/file', aeskey: 'abc' } },
  }))
  await t.waitFor(() => {
    assert.equal(channel.snapshot().dmCount, 1)
    assert.equal(runs.length, 2)
  }, { timeout: 2000 })

  channel.stop()
  assert.equal(channel.snapshot().status, 'offline')
})
