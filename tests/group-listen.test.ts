import assert from 'node:assert/strict'
import { test } from 'node:test'
import { GroupListenBuffer, evaluateGroupMessage, formatGroupContext, isSmallTalkOrAck } from '../src/group-listen.ts'

test('群聊旁听引擎：闲聊静默省额度、上下文保留、@ 与命令与追问与业务问句精准触发', () => {
  const buf = new GroupListenBuffer({ maxEntries: 15, ttlMs: 30 * 60_000, activeFollowupMs: 5 * 60_000 })
  const baseTime = 1_700_000_000_000

  assert.equal(isSmallTalkOrAck('好的'), true)
  assert.equal(isSmallTalkOrAck('收到👍'), true)
  assert.equal(isSmallTalkOrAck('+1'), true)
  assert.equal(isSmallTalkOrAck('明天预算怎么算？'), false)

  // 无关闲聊：静默但不丢上下文
  const d1 = evaluateGroupMessage(buf, {
    channel: 'wecom', chatId: 'g1', senderId: 'u1', senderName: '张三',
    text: '今天项目 A 客户要求降价 15%', mode: 'smart', now: baseTime,
  })
  assert.equal(d1.reply, false)
  assert.equal(d1.reason, 'silent_listen')

  const d2 = evaluateGroupMessage(buf, {
    channel: 'wecom', chatId: 'g1', senderId: 'u2', senderName: '李四',
    text: '收到', mode: 'smart', now: baseTime + 10_000,
  })
  assert.equal(d2.reply, false)
  assert.equal(d2.reason, 'silent_listen')

  // @ 触发：应能带上前面两句静默上下文
  const d3 = evaluateGroupMessage(buf, {
    channel: 'wecom', chatId: 'g1', senderId: 'u1', senderName: '张三',
    text: '总结一下刚才聊的', mode: 'smart', isMentioned: true, now: baseTime + 20_000,
  })
  assert.equal(d3.reply, true)
  assert.equal(d3.reason, 'mentioned')
  assert.equal(d3.recentContext.length, 2)
  assert.match(formatGroupContext(d3.recentContext), /降价 15%/)

  // 机器人回复后 5 分钟内无 @ 追问 -> active_followup
  buf.record('wecom', 'g1', { senderId: 'bot', senderName: 'Kairo', text: '已总结', isBot: true, at: baseTime + 25_000 })
  const d4 = evaluateGroupMessage(buf, {
    channel: 'wecom', chatId: 'g1', senderId: 'u2', senderName: '李四',
    text: '那最低报价能给多少？', mode: 'smart', now: baseTime + 60_000,
  })
  assert.equal(d4.reply, true)
  assert.equal(d4.reason, 'active_followup')

  // mention_only 模式下，业务问句与追问都保持静默
  const d5 = evaluateGroupMessage(buf, {
    channel: 'feishu', chatId: 'f1', senderId: 'u3',
    text: '这份合同预算有什么风险吗？', mode: 'mention_only', now: baseTime + 90_000,
  })
  assert.equal(d5.reply, false)
  assert.equal(d5.reason, 'mention_only')

  // smart 模式下，明确业务求助问句可直接触发
  const d6 = evaluateGroupMessage(buf, {
    channel: 'feishu', chatId: 'f1', senderId: 'u3',
    text: '这份合同预算有什么风险吗？', mode: 'smart', now: baseTime + 95_000,
  })
  assert.equal(d6.reply, true)
  assert.equal(d6.reason, 'business_question')

  // 跨群严格隔离
  assert.equal(buf.recent('feishu', 'g1', baseTime + 100_000).length, 0)
})

test('飞书群 @ 过滤：仅 @Kairo 触发，@其他员工保持静默', () => {
  const buf = new GroupListenBuffer()
  const now = 1_700_000_000_000
  const mentionOther = evaluateGroupMessage(buf, {
    channel: 'feishu', chatId: 'f2', senderId: 'u1', senderName: '王五',
    text: '@张三 你下午有空吗', mode: 'smart', isMentioned: false, now,
  })
  assert.equal(mentionOther.reply, false)
  assert.equal(mentionOther.reason, 'silent_listen')

  const mentionBot = evaluateGroupMessage(buf, {
    channel: 'feishu', chatId: 'f2', senderId: 'u1', senderName: '王五',
    text: '@_user_1 帮我整理一下刚才说的', mode: 'mention_only', isMentioned: true, now: now + 1000,
  })
  assert.equal(mentionBot.reply, true)
  assert.equal(mentionBot.reason, 'mentioned')
})
