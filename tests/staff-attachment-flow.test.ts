import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { BossAgentApp } from '../src/main.ts'
import { Store, type PendingCard } from '../src/store.ts'
import type { AgentTurnRequest, AgentTurnResult } from '../src/codex.ts'
import { RunnerPool } from '../src/runner-pool.ts'
import { invoke } from '../src/adapters/process.ts'

const first = { messageId: 'm-1', openId: 'emp', text: '帮我审批一下这份合同' }
const photo = { messageId: 'm-2', openId: 'emp', text: '[image]', attachments: ['image_key:img_contract_01'] }
const repeated = '19.25万元金额核对无误。图上双方已有盖章，是已签还是样稿？这批采购具体用于什么项目？'
const reply = (message: string) => ({ ok: true, text: JSON.stringify({ action: 'reply', reply: message }) })
const material = {
  evidence: ['采购清单列明传感器和控制板，合计192500元'], summary: '传感器、控制板等采购合计19.25万元',
  intent: 'decision', blocker: 'none', concerns: '运费明细与交付条款可能冲突，签署状态待核实。',
}
const withReview = (review: object, result = reply(repeated)) => ({
  ok: true, text: JSON.stringify({ materialReview: review, ...JSON.parse(result.text) }),
})
const reviewed = {
  ok: true,
  text: JSON.stringify({
    materialReview: material, action: 'ask_boss', scenario: '采购合同审批', summary: '传感器、控制板等采购合计192500元，预付30%',
    assessment: '内部项目未注明。运费明细与交付条款可能冲突，签署状态待核实。',
    staffAck: '收到传感器、控制板等采购合同，合计19.25万元，已提交老板审核。',
    options: [{ label: '暂缓执行', reply: '先核对运费和签署状态，再决定。', financeAction: 'none' }],
  }),
}

function setup(t: TestContext, run: (req: AgentTurnRequest) => Promise<AgentTurnResult>,
  opts: { failDelivery?: boolean, unreadable?: boolean, max?: number } = {}) {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const seen: AgentTurnRequest[] = []
  const cards: PendingCard[] = []
  const staff: string[] = []
  const placeholders: string[] = []
  const shown = Promise.withResolvers<void>()
  const app = new BossAgentApp(store, { async run(req) { seen.push(req); return run(req) } }, {
    async start() {},
    async sendText(_, message) { staff.push(message) },
    async sendCard(to, card) {
      assert.equal(to, 'boss')
      cards.push(card)
      return opts.failDelivery ? '' : card.cardId
    },
    async patchCard() {},
    async sendRawCard(to) {
      placeholders.push(to)
      shown.resolve()
      return 'progress-id'
    },
    async patchRawCard(id, card, final) {
      assert.equal(id, 'progress-id')
      if (final) staff.push(JSON.stringify(card))
    },
    async downloadResource(_, key) {
      if (opts.unreadable) return undefined
      const buffer = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]), Buffer.from(key)])
      return { buffer, contentType: 'image/jpeg' }
    },
    async uploadImage() { return 'img_boss_01' },
  }, { bossOpenId: 'boss', staffTimeoutMs: 3000, staffRateLimit: { max: opts.max ?? 5, windowMs: 60000 } })
  return { app, store, cards, staff, seen, placeholders, shown: shown.promise }
}

test('文字尚在处理时补发合同图，立即接续原话和进度卡，迟到的索图回复失效', async t => {
  const late = Promise.withResolvers<AgentTurnResult>()
  const { app, store, cards, staff, seen, placeholders, shown } = setup(t, async req =>
    req.images ? reviewed : late.promise, { max: 1 })
  const pending = app.handleIncomingMessage(first)
  await shown
  await app.handleIncomingMessage(photo)
  late.resolve(reply('麻烦把合同发我看一下'))
  await pending

  assert.equal(seen.length, 2)
  assert.ok(seen[0].signal?.aborted)
  const next = seen[1]
  const ctx = next.contextData as { employeeMessages: string[], clarifyRound: number, autoForbidden: boolean }
  assert.deepEqual(ctx.employeeMessages, [first.text, photo.text])
  assert.equal(ctx.clarifyRound, 0)
  assert.ok(ctx.autoForbidden)
  assert.equal(next.images?.length, 1)
  assert.match(next.prompt, /先阅读材料/)
  assert.match(next.prompt, /materialReview/)
  assert.doesNotMatch(next.prompt, /麻烦把合同发我看一下/)
  assert.deepEqual(placeholders, ['emp'])
  assert.equal(staff.length, 1)
  assert.match(staff[0], /传感器.*19.25万元/)
  assert.equal(cards.length, 1)
  assert.equal(cards[0].kind, 'decision_choice')
  assert.equal(cards[0].payload.staffRequest?.autoForbidden, true)
  assert.match(cards[0].body, /运费明细与交付条款/)
  assert.deepEqual(cards[0].payload.staffRequest?.bossImageKeys, ['img_boss_01'])
  assert.equal(store.getStaffIntake('boss', 'emp'), undefined)
  const out = store.listStaffMessages('emp').messages.filter(m => m.direction === 'out')
  assert.equal(out.length, 1)
  assert.equal(out[0].cardId, cards[0].cardId)
})

test('明确报批且已附图，非必要的项目名或签署状态追问改为人工待核，不授权付款', async t => {
  const { app, cards, staff } = setup(t, async () => withReview(material))
  await app.handleIncomingMessage({ ...first, attachments: photo.attachments })
  assert.equal(cards.length, 1)
  assert.equal(cards[0].kind, 'decision_choice')
  assert.match(cards[0].body, /19\.25万元/)
  const payload = cards[0].payload.staffRequest!
  assert.ok(payload.autoForbidden)
  assert.ok(payload.options.every(opt => opt.noReply || opt.financeAction === 'none'))
  assert.equal(staff.length, 1)
  assert.match(staff[0], /已提交老板审核/)
  assert.doesNotMatch(staff[0], /项目|样稿|无误|已批准/)
})

test('带图报批事项始终禁自动且不触发自动学习', async t => {
  const { app, cards, staff } = setup(t, async () => withReview({
    evidence: ['场地费5100元'], summary: '申请使用培训场地', intent: 'decision', blocker: 'none', concerns: '核对费用明细',
  }, reply('属于哪个项目？')))
  await app.handleIncomingMessage({ ...photo, text: '这个帮我走一下' })
  assert.equal(cards[0].kind, 'decision_choice')
  assert.ok(cards[0].payload.staffRequest?.autoForbidden)
  assert.ok(cards[0].payload.staffRequest?.skipLearning)
  assert.match(staff[0], /申请使用培训场地/)
  assert.doesNotMatch(staff[0], /核对费用明细/)
})

test('不等员工提醒，漏读原图时自动重读一次，旧问题不外发且不增加总预算', async t => {
  let attempt = 0
  const { app, cards, staff, seen } = setup(t, async () => ++attempt === 1
    ? reply('请问你具体遇到什么问题？')
    : withReview({
        intent: 'answer', blocker: 'none', evidence: ['同步报错 E52，库存表的列名缺失'],
        summary: '同步失败是因为库存表缺少列名，请先补上表头再同步',
      }))
  await app.handleIncomingMessage({ ...photo, text: '这个怎么弄' })
  assert.equal(seen.length, 2)
  assert.deepEqual(seen[1].images, seen[0].images)
  assert.ok(seen[1].timeoutMs! <= seen[0].timeoutMs!)
  assert.equal(cards.length, 0)
  assert.deepEqual(staff, ['同步失败是因为库存表缺少列名，请先补上表头再同步。'])
})

test('现场照片仅供同步，直接概括事实，缺少内部归属不妨碍记录', async t => {
  const { app, cards, staff, seen } = setup(t, async () => withReview({
    intent: 'report', blocker: 'none', evidence: ['西侧通道的纸箱已移走'], summary: '西侧通道已清空，地面标线可见',
  }, reply('属于哪个库区的项目？')))
  await app.handleIncomingMessage({ ...photo, text: '刚整理好了，给你同步一下' })
  assert.equal(seen.length, 1)
  assert.equal(cards.length, 0)
  assert.deepEqual(staff, ['西侧通道已清空，地面标线可见。已记录。'])
})

test('看不清关键页先说明可见内容，只问缺失部分。未下载的图不能假装看过', async t => {
  const { app, staff, cards } = setup(t, async () => withReview({
    ...material, blocker: 'unreadable', evidence: ['采购传感器，总计栏模糊'],
    summary: '传感器采购单的总金额看不清', question: '能补一张总计栏的清晰照片吗？',
  }))
  await app.handleIncomingMessage({ ...first, attachments: photo.attachments })
  assert.equal(cards.length, 0)
  assert.deepEqual(staff, ['传感器采购单的总金额看不清。能补一张总计栏的清晰照片吗？'])
  const failed = setup(t, async () => reply('附件未能下载，请重发合同。'), { unreadable: true })
  await failed.app.handleIncomingMessage({ ...first, attachments: photo.attachments })
  assert.equal(failed.cards.length, 0)
  assert.match(failed.staff[0], /未能下载/)
})

test('图中有信息但员工没说目标，先总结再问意图，后续无需重发', async t => {
  let turn = 0
  const { app, cards, staff, seen } = setup(t, async () => ++turn === 1
    ? withReview({ ...material, intent: 'unclear', blocker: 'unclear_intent', question: '需要我怎么处理？' })
    : reviewed)
  await app.handleIncomingMessage(photo)
  assert.equal(cards.length, 0)
  assert.match(staff[0], /传感器.*19.25万元。需要我怎么处理/)
  await app.handleIncomingMessage(first)
  assert.deepEqual(seen[1].images, seen[0].images)
  assert.equal(cards.length, 1)
})

test('合同审批状态同步和撤回后的补图不生成第二份审批', async t => {
  const { app, cards, staff } = setup(t, async req => {
    if (!req.images) return reply('请发一下材料')
    if ((req.contextData as { employeeName: string }).employeeName === 'emp2') {
      return withReview({ ...material, intent: 'cancel' }, { ok: true, text: JSON.stringify({ action: 'archive', reply: '已撤回。' }) })
    }
    return withReview({ ...material, intent: 'report' })
  })
  await app.handleIncomingMessage({ ...first, text: '这份合同已经审批完了', attachments: photo.attachments })
  await app.handleIncomingMessage({ ...photo, openId: 'emp2', text: '请审批合同', attachments: [] })
  await app.handleIncomingMessage({ ...photo, openId: 'emp2', messageId: 'm-3', text: '撤回，先别转老板' })
  assert.equal(cards.length, 0)
  assert.match(staff[0], /已记录/)
  assert.equal(staff.at(-1), '已撤回。')
})

test('两次均缺逐图证据时不发送空泛追问，不丢原图，不把未审材料当已审', async t => {
  const { app, seen, cards, staff, store } = setup(t, async () => reviewed)
  await app.handleIncomingMessage({ ...photo, attachments: [...photo.attachments, 'image_key:img_02'] })
  assert.equal(seen.length, 2)
  assert.equal(cards.length, 0)
  assert.equal(staff.length, 1)
  assert.match(staff[0], /没能可靠提取/)
  assert.equal(store.getStaffIntake('boss', 'emp')?.turns[0].localImages?.length, 2)
})

test('同一批连续补发两图只初审一次，不打断其他员工', async t => {
  const unrelated = Promise.withResolvers<AgentTurnResult>()
  const { app, seen, cards } = setup(t, async req => req.images ? withReview({ ...material, evidence: ['品名与金额', '交付条款'] }) : unrelated.promise)
  const other = app.handleIncomingMessage({ ...first, messageId: 'other', openId: 'other', text: '请帮我确认下进度' })
  const start = app.handleIncomingMessage(first)
  const second = app.handleIncomingMessage(photo)
  const third = app.handleIncomingMessage({ ...photo, messageId: 'm-3', attachments: ['image_key:img_contract_02'] })
  await Promise.all([start, second, third])
  unrelated.resolve(reply('请说明事项'))
  await other
  assert.equal(seen[0].signal?.aborted, false)
  assert.equal(seen.filter(req => req.images).length, 1)
  assert.equal(seen.at(-1)?.images?.length, 2)
  assert.equal(cards.length, 1)
})

test('审批卡推送失败时回执说明已保存在本地，不能照发模型的成功文案', async t => {
  const { app, staff, store } = setup(t, async () => reviewed, { failDelivery: true })
  await app.handleIncomingMessage({ ...first, attachments: photo.attachments })
  assert.equal(store.listOpenCards('boss').length, 1)
  assert.match(staff[0], /暂未送达/)
  assert.doesNotMatch(staff[0], /已提交/)
})

test('取消排队中的旧任务立即让出位置，运行中取消不计入模型故障', async () => {
  const running = Promise.withResolvers<AgentTurnResult>()
  const pool = new RunnerPool({ maxQueue: 1, maxGlobal: 1, failureThreshold: 1,
    getRunner: () => ({ async run(req) { return req.prompt === 'first' ? running.promise : reply('收到') } }) })
  const req: AgentTurnRequest = { prompt: 'first', cwd: '.', access: 'read', contextData: {} }
  const a = new AbortController(), b = new AbortController()
  const active = pool.run({ ...req, signal: a.signal })
  const queued = pool.run({ ...req, signal: b.signal })
  assert.equal(pool.snapshot().queued, 1)
  b.abort()
  assert.equal(pool.snapshot().queued, 0)
  assert.equal((await queued).ok, false)
  const newer = pool.run({ ...req, prompt: 'photo' })
  a.abort()
  running.resolve({ ok: false, text: '', error: 'ECONNRESET' })
  await active
  assert.ok((await newer).ok)
  assert.equal(pool.snapshot().engines.default.lastFailureAt, undefined)
})

test('补图取消只终止对应的本地测试进程，不接受迟到输出', async () => {
  const controller = new AbortController()
  const pending = invoke(() => reply('旧回复'), process.execPath, ['-e', 'setTimeout(()=>{}, 10000)'],
    process.cwd(), 5000, '', 'default', { signal: controller.signal })
  controller.abort()
  const result = await pending
  assert.equal(result.error, '已取消')
  assert.equal(result.ok, false)
})
