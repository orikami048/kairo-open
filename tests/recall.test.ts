import test from 'node:test'
import assert from 'node:assert/strict'
import { extractSubjects, relevance, suggestRule } from '../src/recall.ts'

test('老板口述中的员工和客户', () => {
  const keys = extractSubjects('小王负责跟进 A 客户，报价 30 万，底价 26 万，周五给我结果')
  assert.deepEqual(keys.sort(), ['客户:A', '员工:小王'].sort())
  assert.deepEqual(extractSubjects('a客户怎么样了，客户A'), ['客户:A'])
  assert.deepEqual(extractSubjects('客户b'), ['客户:B'])
})

test('显式标签规范化并去重', () => {
  assert.deepEqual(extractSubjects('【项目:北斗】【客户:星河】员工：张三，负责人:张三，项目:ab-12'), [
    '项目:北斗', '客户:星河', '员工:张三', '项目:AB-12',
  ])
  const keys = extractSubjects('A客户 B客户 C客户 D客户 E客户 F客户 G客户 H客户 I客户 【项目:北斗】')
  assert.equal(keys.length, 8)
  assert.equal(keys[0], '项目:北斗')
})

test('自然中文可连续出现', () => {
  assert.deepEqual(extractSubjects('张三负责星河项目，小李跟进星河客户').sort(),
    ['员工:张三', '项目:星河', '员工:小李', '客户:星河'].sort())
  assert.deepEqual(extractSubjects('星河项目进度怎么样了'), ['项目:星河'])
})

test('普通问句和业务词不是实体', () => {
  for (const text of ['', '这个客户', '客户投诉', '客户要求', '销售报价', '项目进度',
    '这个项目', '客户怎么样了', '帮我查一下客户报价', '谁负责这个项目', '客户负责人是谁',
    '今天有几个新客户', '所有客户', '跟进客户', '哪个员工负责']) {
    assert.deepEqual(extractSubjects(text), [], text)
  }
})

test('同类实体冲突时，即使关键词重复也不匹配', () => {
  assert.equal(relevance('A客户报价多少', 'B客户报价30万'), 0)
  assert.equal(relevance('北斗项目进度', '星河项目进度已更新'), 0)
  assert.equal(relevance('客户A', '客户AB'), 0)
  assert.ok(relevance('客户A报价', 'A 客户已经签约') > relevance('客户A报价', '报价30万'))
  assert.ok(relevance('小王怎么样了', '小王负责跟进') > 0)
})

test('中文二字组、英文数字标识符和虚词', () => {
  assert.ok(relevance('退款审批怎么走', '大额退款必须经我审批') > 0)
  assert.ok(relevance('ab-123', '订单 AB-123 已完成') > 0)
  assert.equal(relevance('AB-12', '订单 AB-123 已完成'), 0)
  assert.ok(relevance('30万', '报价 30 万') > 0)
  assert.equal(relevance('客户怎么样了', '项目怎么样了'), 0)
  assert.equal(relevance('报价多少', '明天开会'), 0)
  assert.equal(relevance('', ''), 0)
})

test('明确长期规则和偏好保留原话', () => {
  for (const text of ['以后报价一律先收30%定金', '记住，所有退款必须经我审批', '我喜欢用表格看日报', '以后不要发语音']) {
    assert.equal(suggestRule(text), text)
  }
})

test('排除问题、临时请求、普通陈述、否定记忆和敏感内容', () => {
  for (const text of ['', '以后报价一律先收30%定金？', '以后都要审批吗', '以后要不要统一报价',
    '这次所有退款必须经我审批', '记住明天要开会', '以后再说', '客户今天要求报价', '所有订单都完成了',
    '不要记住，以后报价一律收定金', '别保存这条规则，以后必须先收费', '以后默认密码是abc',
    '以后统一用这个 API_KEY', '记住，所有密钥必须保密', '以后必须' + '收'.repeat(300)]) {
    assert.equal(suggestRule(text), undefined, text)
  }
})

test('避免把转述、不同句子的片段或否定请求拼成规则', () => {
  for (const text of ['客户说以后统一用现金', '以后再聊。请先付款', '不用记，以后都要开票',
    '以后统一报价可不可以', '这笔退款必须经我审批，记住了', '以后统一使用这个token']) {
    assert.equal(suggestRule(text), undefined, text)
  }
})

test('长文本和重复词不放大得分', () => {
  assert.deepEqual(extractSubjects('无'.repeat(50000) + '，客户:ABC-123'), ['客户:ABC-123'])
  assert.equal(relevance('退款', '退款退款退款'), relevance('退款', '退款'))
})
