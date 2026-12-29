import test from 'node:test'
import assert from 'node:assert/strict'
import { parseGrillCommand, parseGrillStep, renderGrillStep, grillAnswer } from '../src/grill.ts'

const ask = { kind: 'ask' as const, question: '先做什么？', options: ['调研', '试做'], recommended: 1, why: '验证快' }
const summary = { kind: 'summary' as const, title: '首轮', summary: '先试做', keyPoints: ['范围'], open: ['预算'] }
const json = JSON.stringify(ask)
const parse = (value: unknown) => parseGrillStep(JSON.stringify(value))

test('命令必须独立且位于输入开头', () => {
  for (const text of ['', '/grill-meX', '/grill-me。', ' /grill-me', '请\n/grill-me', '/grill']) {
    assert.equal(parseGrillCommand(text), undefined)
  }
  assert.deepEqual(parseGrillCommand('/grill-me'), { action: 'start', text: '' })
  for (const text of ['总结 一季度', 'finish later', 'answering', '预算  20 万\n  下周启动']) {
    assert.deepEqual(parseGrillCommand('/grill-me\r\n' + text), { action: 'start', text })
  }
})

test('中英文控制命令与原话', () => {
  for (const [command, action] of Object.entries({
    finish: 'finish', 总结: 'finish', cancel: 'cancel', 退出: 'cancel', status: 'status', 状态: 'status',
  })) assert.deepEqual(parseGrillCommand('/grill-me\t' + command + ' '), { action, text: '' })
  assert.deepEqual(parseGrillCommand('/grill-me answer\n退出\n  1'), { action: 'answer', text: '退出\n  1' })
})

const fence = (lang: string, body = json) => '```' + lang + '\r\n' + body + '\r\n```'
test('单个 JSON 或指定围栏，可带短说明', () => {
  for (const body of [json, fence('json'), fence('grill')]) {
    assert.deepEqual(parseGrillStep('这里是问题：\n' + body + '\n请回答。'), ask)
  }
  assert.deepEqual(parse(summary), summary)
  const tricky = { ...ask, question: '包含 ":{}" 和 \\ 的问题？' }
  assert.deepEqual(parse(tricky), tricky)
})

test('拒绝嵌套提取、多个载荷、错误围栏和超长输入', () => {
  for (const raw of ['', 'null', '{', json + json, '[' + json + ']', '{"wrapped":' + json + '}',
    '{"bad":' + json, JSON.stringify(json), fence('js'), fence(''), fence('json', '[' + json + ']'),
    fence('grill') + '\n' + fence('json'), json + '\n' + fence('json'), '```json\n' + json,
    '字'.repeat(201) + json, ' '.repeat(32769) + json]) assert.equal(parseGrillStep(raw), undefined)
})

test('拒绝额外字段、重复键、缺失字段及错误类型', () => {
  for (const extra of ['action', '__proto__', 'constructor', 'prompt']) {
    for (const step of [ask, summary]) assert.equal(parse({ ...step, [extra]: '执行' }), undefined)
  }
  assert.equal(parseGrillStep('{"wh\\u0079":"覆盖",' + json.slice(1)), undefined)
  for (const change of [{ kind: 'other' }, { question: '  ' }, { why: undefined }, { why: ask },
    { why: '\u0000' }, { question: 5 }, { options: ['a', ask] }]) assert.equal(parse({ ...ask, ...change }), undefined)
})

test('选项数量、去重、文本上限及从零开始的推荐序号', () => {
  for (const options of [[], ['a'], ['a', 'b', 'c', 'd', 'e'], ['a', ' a '], ['a', ' '], ['a', '字'.repeat(201)]]) {
    assert.equal(parse({ ...ask, options }), undefined)
  }
  for (const recommended of [-1, 2, 0.5, '1', null, false]) assert.equal(parse({ ...ask, recommended }), undefined)
  const max = { ...ask, options: ['字'.repeat(200), '乙', '丙', '丁'], recommended: 3,
    question: '问'.repeat(500), why: '因'.repeat(500) }
  assert.deepEqual(parse(max), max)
  assert.deepEqual(parse({ ...ask, recommended: 0 }), { ...ask, recommended: 0 })
  for (const key of ['question', 'why']) assert.equal(parse({ ...ask, [key]: '字'.repeat(501) }), undefined)
})

test('总结允许空数组，拒绝空项与超限', () => {
  const empty = { ...summary, keyPoints: [], open: [] }
  assert.deepEqual(parse(empty), empty)
  assert.match(renderGrillStep(empty), /已定：\n暂无\n未决：\n暂无/)
  for (const change of [{ title: '' }, { title: '字'.repeat(121) }, { summary: '字'.repeat(2001) },
    { summary: '\n' }, { open: null }, { keyPoints: [' '] }, { open: [ask] }, { open: ['字'.repeat(501)] },
    { keyPoints: Array(21).fill('项') }]) assert.equal(parse({ ...summary, ...change }), undefined)
})

test('中文纯文本渲染，用户编号从一开始', () => {
  assert.equal(renderGrillStep(ask), '先做什么？\n1. 调研\n2. 试做\n推荐：2. 试做\n原因：验证快')
  assert.equal(renderGrillStep(summary), '首轮\n先试做\n已定：\n- 范围\n未决：\n- 预算')
})

test('只转换完整答案，保留自定义补充', () => {
  for (const s of ['1', ' A ', 'a', '１']) assert.equal(grillAnswer(ask, s), '调研')
  for (const s of ['2', 'Ｂ', '按推荐', '采纳建议']) assert.equal(grillAnswer(ask, s), '试做')
  for (const s of ['0', '-1', '3', 'C', '99', '９', ' ']) assert.equal(grillAnswer(ask, s), '')
  for (const s of ['1，但先访谈', '3 天', 'A/B', '²', '按推荐，加 2 人', '原话\n  第二行', '/grill-me finish']) {
    assert.equal(grillAnswer(ask, s), s)
  }
})
