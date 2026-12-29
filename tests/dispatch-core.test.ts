import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../src/store.ts'
import { Outbox, type OutboxItem } from '../src/outbox.ts'
import { DispatchService, type DispatchServiceDeps } from '../src/app/dispatch.ts'
import type { DispatchCardAction, DispatchIntent, DispatchMode, DispatchSnapshot } from '../src/dispatch/contracts.ts'
import { addWorkingMinutes, classifyDispatchReply, isPureDispatchAck, normalizeAlias } from '../src/policy/dispatch.ts'
import { schema } from '../src/store/schema.ts'

const at = (time: string, day = 21) => Date.parse(`2026-12-${day}T${time}:00+08:00`)
function fixture(t: TestContext) {
  const store = new Store(':memory:')
  t.after(() => store.close())
  store.db.exec(schema)
  const state = { now: at('01:30'), owner: 'boss', account: 'app', active: true }
  const clock = () => state.now
  const outbox = new Outbox(store.db,clock)
  const sent: OutboxItem[] = []
  const deps: DispatchServiceDeps = {
    store, outbox, clock, getOwnerOpenId: () => state.owner, getAccountId: () => state.account,
    getFinanceOpenId: () => 'fin', getFinanceName: () => '林会计', isActive: () => state.active,
    renderer: {
      renderEmployeeCard: (d,x) => ({ status: x.status, mode: d.mode, id: x.id }),
      renderBossProgressCard: s => ({ version: s.dispatch.version, counts: s.counts }),
      renderAliasConfirmCard: d => d.ambiguous, renderEmployeeDisambiguationCard: c => c,
    },
    async deliverOutboxItem(item) {
      const lease = outbox.beginSend(item.id)!
      const remoteId = 'om_' + item.id
      assert.ok(outbox.markAccepted(item.id, lease.leaseToken, remoteId))
      sent.push(item)
      return { status: 'accepted', remoteId }
    },
  }
  const service = new DispatchService(deps)
  store.setPersonName('xu','Xu')
  let seq = 0
  function prepare(targets: string[], mode: DispatchMode = 'ack', extra: Partial<DispatchIntent> = {}) {
    const intent = { title: '核对排班', targets, message: '请核对明天的安排', mode, ...extra }
    const source = { channel: 'feishu' as const, messageId: 'boss-' + ++seq }
    return { intent, source, result: service.prepare(intent,source) }
  }
  async function create(targets = ['Xu'], mode: DispatchMode = 'ack', extra: Partial<DispatchIntent> = {}) {
    const { intent, source, result } = prepare(targets,mode,extra)
    assert.equal(result.status, 'ready')
    return service.createFromResolved(intent,result.resolved,source)
  }
  function msg(openId = 'xu', text = '收到', replyTo?: string) {
    return { openId, text, replyTo, chatType: 'p2p', messageId: 'msg-' + ++seq, occurredAt: clock() }
  }
  function action(s: DispatchSnapshot, kind: DispatchCardAction['kind'], i = 0, note?: string): DispatchCardAction {
    const x = s.targets[i]
    return { kind, dispatchId: s.dispatch.id, targetId: x.id, operatorOpenId: x.employeeOpenId, messageId: x.sentMessageId, note }
  }
  const effects = (type: OutboxItem['effectType']) => sent.filter(x => x.effectType === type)
  const notices = () => effects('dispatch_boss_notice')
  const patches = () => effects('dispatch_card_patch')
  return { service, store, deps, state, sent, effects, notices, patches, msg, prepare, create, action, outbox }
}

test('凌晨 Xu + 财务，双向卡片和纯回执均无需模型，最后一人触发一条总汇', async t => {
  const { service, create, effects, notices, patches, msg, state } = fixture(t)
  const s = await create(['Xu','财务'])
  assert.deepEqual(effects('dispatch_send').map(x => x.recipientId), ['xu','fin'])
  for (const [i,item] of effects('dispatch_send').entries()) {
    assert.equal(item.payload.targetId, s.targets[i].id)
    assert.equal(item.payload.employeeOpenId,item.recipientId)
    assert.equal(item.payload.dispatchId,s.dispatch.id)
    assert.equal(item.payload.text,s.targets[i].outboundText)
    assert.ok(item.payload.card)
  }
  assert.equal(effects('dispatch_boss_card').length,1)
  assert.ok(s.dispatch.bossCardMessageId)
  let staffPipelineCalls = 0
  for (const [i,id] of ['xu','fin'].entries()) {
    state.now += 1000
    const result = await service.handleEmployeeTextMessage(msg(id))
    if (result.continueStaffPipeline) staffPipelineCalls++
    assert.ok(result.handled)
    assert.equal(patches().length,i+1)
    assert.equal(patches()[i].payload.messageId,s.dispatch.bossCardMessageId)
    assert.equal(notices().length,i)
  }
  assert.equal(staffPipelineCalls,0)
  assert.ok(patches()[1].aggregateVersion > patches()[0].aggregateVersion)
  assert.match(String(notices()[0].payload.text),/2\/2/)
  assert.equal(service.getSnapshot(s.dispatch.id)?.dispatch.status,'completed')
})

for (const count of [1,5]) test(`${count} 人逐次更新，齐员只弹一次，重复消息不转入下一单`, async t => {
  const { create, service, msg, patches, notices } = fixture(t)
  const s = await create(Array.from({length: count}, (_,i) => 'ou_' + i))
  for (const [i,x] of s.targets.entries()) {
    const message = msg(x.employeeOpenId)
    await service.handleEmployeeTextMessage(message)
    if (i === count-1) await create([x.employeeOpenId])
    await service.handleEmployeeTextMessage(message)
    assert.equal(patches().length,i+1)
    assert.equal(notices().length,Number(i === count-1))
  }
  assert.equal(service.getSnapshot(s.dispatch.id,true)?.events?.filter(e => e.eventType === 'acknowledged').length,count)
})

test('同一张任务卡先收到再完成，重复点击幂等', async t => {
  const { service, action, create, notices, patches } = fixture(t)
  const s = await create(['Xu'],'task')
  const ack = action(s,'emp_ack')
  const response = await service.handleCardAction(ack)
  assert.deepEqual(response.card,{ type: 'raw', data: { status:'acknowledged', mode:'task', id:s.targets[0].id } })
  await service.handleCardAction(ack)
  assert.equal(patches().length,1)
  assert.equal(notices().length,0)
  assert.equal(service.listActive()[0].counts.completed,0)
  const completion = await service.handleCardAction(action(s,'emp_complete'))
  assert.match(JSON.stringify(completion.card),/completed/)
  assert.equal(service.listActive().length,0)
  assert.equal(notices().length,1)
  assert.equal(patches().length,2)
  assert.equal((await service.handleCardAction(ack)).toast.type,'warning')
})

test('卡点、收集答案、备注和审批分别路由，卡片与通知不外泄敏感备注', async t => {
  const { service, action, create, notices, patches } = fixture(t)
  const s = await create(['Xu','财务'],'collect')
  const block = action(s,'emp_block',0,'卡住了')
  assert.match(JSON.stringify((await service.handleCardAction(block)).card),/blocked/)
  await service.handleCardAction(block)
  assert.equal(notices().length,1)
  const answer = action(s,'emp_reply',1,'银行卡 6222 1111 2222 3333，密钥 sk-test')
  const reply = await service.handleCardAction(answer)
  assert.match(JSON.stringify(reply.card),/replied/)
  assert.doesNotMatch(JSON.stringify([reply,notices()]),/6222|sk-test/)
  assert.equal(notices().length,2)
  await service.recordSubstantialProgress({dispatchId:s.dispatch.id,targetId:s.targets[0].id,employeeOpenId:'xu',
    sourceMessageId:'approval',text:'请审批付款',requiresApproval:true})
  assert.equal(notices().length,2)
  assert.equal(patches().length,3)
  const task = await create(['Xu'],'task')
  await service.handleCardAction(action(task,'emp_reply',0,'预计周五'))
  assert.match(String(notices()[2].payload.text),/预计周五/)
})

test('别名验证候选和身份，多步确认，重名和未找到不自动发，别名按账号隔离', async t => {
  const { store, service, prepare, sent, state, deps } = fixture(t)
  store.setPersonName('a','王明')
  store.setPersonName('b','王明')
  store.setPersonName('c','张三丰')
  assert.equal(prepare(['陌生人','Xu']).result.status,'unresolved')
  const { result } = prepare(['王明','张三'])
  assert.equal(result.status,'needs_confirmation')
  const { draft } = result
  assert.deepEqual(draft.ambiguous.map(x => x.candidates.length),[2,1])
  const confirm: DispatchCardAction = { kind:'alias_confirm',draftId:draft.draftId,alias:'王明',operatorOpenId:'boss',employeeOpenId:'a' }
  for (const bad of [{operatorOpenId:'xu'}, {employeeOpenId:'c'}, {alias:'别名'}])
    assert.equal((await service.handleCardAction({...confirm,...bad})).toast.type,'warning')
  assert.ok((await service.handleCardAction(confirm)).card)
  assert.equal(sent.length,0)
  await service.handleCardAction({...confirm,alias:'张三',employeeOpenId:'c'})
  assert.equal(sent.length,3)
  assert.equal((await service.handleCardAction(confirm)).toast.type,'warning')
  const other = new DispatchService(deps)
  const q = prepare(['王明','张 三'])
  assert.equal(other.prepare(q.intent,q.source).status,'ready')
  state.account = 'other'
  assert.equal(new DispatchService(deps).prepare(q.intent,q.source).status,'needs_confirmation')
  assert.equal(new DispatchService(deps).listAll().length,0)
})

test('多任务消歧、时间边界、非协同引用、伪造引用与跨员工点击', async t => {
  const { service, create, msg, action, patches, state } = fixture(t)
  const a = await create(['Xu','财务'])
  const b = await create()
  const result = await service.handleEmployeeTextMessage(msg())
  assert.equal(result.disambiguationCandidates?.length,2)
  assert.equal(patches().length,0)
  for (const message of [msg('xu','收到','outside'),msg('xu','收到',a.targets[1].sentMessageId),
    {...msg('fin'),occurredAt:state.now-1},{...msg('fin'),chatType:'group'},{...msg('fin'),chatType:undefined}])
    assert.equal(service.matchEmployeeMessage(message).kind,'none')
  assert.equal((await service.handleCardAction({...action(a,'emp_ack',1),operatorOpenId:'xu'})).toast.type,'warning')
  assert.equal((await service.handleCardAction(action(a,'boss_cancel'))).toast.type,'warning')
  const matched = await service.handleEmployeeTextMessage(msg('xu','收到',b.targets[0].sentMessageId))
  assert.equal(matched.dispatchId,b.dispatch.id)
  assert.equal(service.getSnapshot(a.dispatch.id)?.counts.pending,2)
})

test('带附件、链接、红线、实质内容保留归属并交回员工流程，完成声明待核验', async t => {
  const { service, create, msg, patches } = fixture(t)
  const s = await create(['Xu'],'task')
  for (const message of [{...msg(),attachments:['file']},msg('xu','收到 https://example.com'),msg('xu','收到，请审批付款'),msg('xu','已完成')]) {
    const result = await service.handleEmployeeTextMessage(message)
    assert.equal(result.continueStaffPipeline,true)
    assert.equal(result.targetId,s.targets[0].id)
  }
  assert.equal(patches().length,0)
  const input = {dispatchId:s.dispatch.id,targetId:s.targets[0].id,employeeOpenId:'xu',sourceMessageId:'claim',text:'已完成'}
  await service.recordSubstantialProgress(input)
  await service.recordSubstantialProgress(input)
  assert.equal(service.listActive()[0].targets[0].verificationStatus,'unverified_claim')
  assert.equal(patches().length,1)
})

test('凌晨不催，工作两小时后仅催未回者一次，提醒可引用，再一小时汇总一次', async t => {
  const { service, create, state, msg, effects, notices } = fixture(t)
  const s = await create(['Xu','财务','ou_3','ou_4'])
  await service.handleEmployeeTextMessage(msg())
  assert.equal(s.dispatch.ackDueAt,at('11:00'))
  const run = (time: string) => { state.now = at(time); return service.runDue() }
  for (const time of ['03:30','10:59']) assert.equal((await run(time)).reminded,0)
  assert.equal((await run('11:00')).reminded,3)
  assert.equal((await run('11:01')).reminded,0)
  const reminders = effects('dispatch_remind')
  assert.deepEqual(reminders.map(x => x.recipientId),['fin','ou_3','ou_4'])
  const remote = 'om_' + reminders[0].id
  assert.equal(service.matchEmployeeMessage(msg('ou_3','收到',remote)).kind,'none')
  assert.equal((await service.handleEmployeeTextMessage(msg('fin','收到',remote))).dispatchId,s.dispatch.id)
  assert.equal((await run('11:59')).escalated,0)
  assert.equal((await run('12:00')).escalated,2)
  assert.equal((await run('12:01')).escalated,0)
  assert.equal(notices().length,1)
  assert.match(String(notices()[0].payload.text),/2 人/)
})

test('切老板、切账号、dispose 后冻结，取消后丢弃迟到事件', async t => {
  const { service, create, action, state, msg, sent, store } = fixture(t)
  const s = await create()
  const id = s.dispatch.id
  const before = service.getSnapshot(id,true)
  for (const change of [{owner:'other'}, {account:'other'}, {active:false}]) {
    const old = {...state}
    Object.assign(state,change)
    assert.equal(service.getSnapshot(id),undefined)
    assert.equal(await service.cancel(id),undefined)
    assert.equal((await service.handleCardAction(action(s,'emp_ack'))).toast.type,'warning')
    assert.equal((await service.handleEmployeeTextMessage(msg())).handled,false)
    await assert.rejects(service.createDirectTracked({employeeOpenId:'xu',displayName:'Xu',text:'test',mode:'task'}))
    await service.runDue(at('11:00'))
    service.onTargetDeliveryFailed(id,s.targets[0].id,'failed')
    Object.assign(state,old)
    assert.deepEqual(service.getSnapshot(id,true),before)
  }
  assert.equal(sent.length,2)
  await service.cancel(id)
  const late = msg('xu','收到',s.targets[0].sentMessageId)
  assert.equal(service.matchEmployeeMessage(late).kind,'none')
  assert.equal((await service.handleCardAction(action(s,'emp_ack'))).toast.type,'warning')
  assert.equal(store.dispatch.get({ownerOpenId:'boss',accountId:'app'},id)?.dispatch.status,'cancelled')
})

test('即时通知不与全员汇总重复，派发源消息防重，事务失败无残留', async t => {
  const { service, prepare, deps, outbox, notices, sent, msg } = fixture(t)
  const {intent,source,result} = prepare(['Xu','财务'],'ack',{notifyPolicy:'immediate'})
  assert.equal(result.status,'ready')
  const render = deps.renderer.renderBossProgressCard
  deps.renderer.renderBossProgressCard = () => { throw Error('render failed') }
  await assert.rejects(service.createFromResolved(intent,result.resolved,source),/render failed/)
  assert.equal(service.listAll().length,0)
  assert.equal(outbox.list('boss').length,0)
  deps.renderer.renderBossProgressCard = render
  const [a,b] = await Promise.all([1,2].map(() => service.createFromResolved(intent,result.resolved,source)))
  assert.equal(a.dispatch.id,b.dispatch.id)
  assert.equal(sent.length,3)
  await service.handleEmployeeTextMessage(msg())
  assert.equal(notices().length,1)
  await service.handleEmployeeTextMessage(msg('fin'))
  assert.equal(notices().length,2)
})

test('确定性策略，跨周末及非工作时段', () => {
  assert.equal(normalizeAlias(' Ｘ u 张 '),'xu张')
  assert.equal(addWorkingMinutes(at('18:30',18),120),at('10:30'))
  assert.equal(addWorkingMinutes(at('01:30'),0),at('01:30'))
  assert.equal(addWorkingMinutes(at('10:00'),1),at('10:01'))
  assert.equal(isPureDispatchAck('收到！'),true)
  assert.equal(isPureDispatchAck('OK',['x']),false)
  for (const text of ['收到吗','收到，转账','没收到','收到\nhttps://a','好的，但有问题','收到？']) assert.equal(isPureDispatchAck(text),false)
  assert.equal(classifyDispatchReply('收到'),'ack')
  assert.equal(classifyDispatchReply('我拒绝'),'declined')
  assert.equal(classifyDispatchReply('卡住了'),'blocked')
  assert.equal(classifyDispatchReply('已完成'),'completion_claimed')
  assert.equal(classifyDispatchReply('尚未完成'),'replied')
})

test('老板卡回执迟到，补刷最终版本，初次派发不会重复', async t => {
  const { deps, service, create, msg, patches, effects } = fixture(t)
  const send = deps.deliverOutboxItem
  const gate = Promise.withResolvers<void>()
  deps.deliverOutboxItem = async item => {
    if (item.effectType === 'dispatch_boss_card') await gate.promise
    return send(item)
  }
  const creation = create()
  await new Promise(resolve => setImmediate(resolve))
  await service.handleEmployeeTextMessage(msg())
  assert.equal(patches().length,0)
  gate.resolve()
  const s = await creation
  assert.equal(effects('dispatch_boss_card').length,1)
  assert.equal(patches().length,1)
  assert.equal(patches()[0].payload.messageId,s.dispatch.bossCardMessageId)
  assert.equal(patches()[0].aggregateVersion,s.dispatch.version)
})

test('同单刷卡串行投递，旧请求不能最后落地', async t => {
  const { deps, service, create, msg, patches } = fixture(t)
  const s = await create(['Xu','财务'])
  const send = deps.deliverOutboxItem
  const gate = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const order: number[] = []
  deps.deliverOutboxItem = async item => {
    const result = await send(item)
    if (item.effectType === 'dispatch_card_patch') {
      if (patches().length === 1) {
        started.resolve()
        await gate.promise
      }
      order.push(item.aggregateVersion)
    }
    return result
  }
  const first = service.handleEmployeeTextMessage(msg())
  await started.promise
  const second = service.handleEmployeeTextMessage(msg('fin'))
  assert.equal(patches().length,1)
  gate.resolve()
  await Promise.all([first,second])
  assert.deepEqual(order,[s.dispatch.version+1,s.dispatch.version+2])
})

test('投递中切老板会阻断迟到写入，夜间重试不会发出员工提醒', async t => {
  const { deps, service, state, create, outbox } = fixture(t)
  const send = deps.deliverOutboxItem
  deps.deliverOutboxItem = async item => {
    if (item.effectType === 'dispatch_remind') return {status:'retryable',reason:'离线'}
    return send(item)
  }
  const s = await create()
  state.now = at('11:00')
  await service.runDue()
  const reminder = outbox.listByAggregate(s.dispatch.id).find(x => x.effectType === 'dispatch_remind')!
  state.now = at('03:30',22)
  assert.equal(outbox.beginSend(reminder.id,30000,true),undefined)
  assert.ok(outbox.getById(reminder.id)!.nextAttemptAt >= at('09:00',22))
  deps.deliverOutboxItem = async () => {
    state.owner = 'new'
    return {status:'accepted',remoteId:'late'}
  }
  const other = await create(['财务'])
  state.owner = 'boss'
  assert.equal(service.getSnapshot(other.dispatch.id)?.targets[0].sentMessageId,'')
  assert.equal(service.getSnapshot(other.dispatch.id)?.dispatch.bossCardMessageId,'')
})

test('离线补发成功后才开始一小时计时，后台补发的消息也可精确引用', async t => {
  const { service, deps, outbox, state, create, msg, notices } = fixture(t)
  const s = await create()
  const send = deps.deliverOutboxItem
  deps.deliverOutboxItem = async () => ({status:'retryable',reason:'离线'})
  state.now = at('11:00')
  assert.equal((await service.runDue()).reminded,0)
  const item = outbox.listByAggregate(s.dispatch.id).find(x => x.effectType === 'dispatch_remind')!
  state.now = at('12:15')
  assert.equal((await service.runDue()).escalated,0)
  deps.deliverOutboxItem = send
  await send(item)
  assert.equal(service.matchEmployeeMessage(msg('xu','收到','om_' + item.id)).kind,'matched')
  state.now = at('13:14')
  assert.equal((await service.runDue()).escalated,0)
  state.now = at('13:15')
  assert.equal((await service.runDue()).escalated,1)
  assert.equal(notices().length,1)
})

test('老板网络慢时员工仍即时拿到原地更新的卡片', async t => {
  const { create, service, action, deps, outbox } = fixture(t)
  const s = await create()
  const gate = Promise.withResolvers<void>()
  const send = deps.deliverOutboxItem
  deps.deliverOutboxItem = async item => {
    await gate.promise
    return send(item)
  }
  const response = service.handleCardAction(action(s,'emp_ack'))
  try {
    const first = await Promise.race([response, new Promise<undefined>(resolve => setImmediate(resolve,undefined))])
    assert.equal(first?.card?.type,'raw')
    assert.deepEqual(outbox.listDue('boss').map(i => i.effectType).sort(),['dispatch_boss_notice','dispatch_card_patch'])
  } finally {
    gate.resolve()
    await new Promise(resolve => setImmediate(resolve))
  }
})

test('多位员工的提醒分秒送达，超时仍只发一条总汇', async t => {
  const { create, service, deps, state, notices } = fixture(t)
  await create(['Xu','财务'])
  const send = deps.deliverOutboxItem
  deps.deliverOutboxItem = async item => {
    if (item.recipientId === 'fin') state.now += 1000
    return send(item)
  }
  state.now = at('11:00')
  assert.equal((await service.runDue()).reminded,2)
  state.now = at('12:00')
  assert.equal((await service.runDue()).escalated,0)
  state.now += 1000
  assert.equal((await service.runDue()).escalated,2)
  assert.equal(notices().length,1)
})
