import test from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { AgentTurnRequest } from '../src/codex.ts'
import { renderChoiceCard } from '../src/feishu.ts'
import { BossAgentApp } from '../src/main.ts'
import { Store } from '../src/store.ts'
import type { PendingCard } from '../src/store.ts'

const first = {kind:'ask',question:'目标是什么？',options:['利润','客户数'],recommended:1,why:'优先开拓市场'}
const next = {kind:'ask',question:'团队规模？',options:['十人','二十人'],recommended:0,why:'便于试点'}
const summary = {kind:'summary',title:'试点',summary:'先试行三个月。',keyPoints:['客户数'],open:[]}
const mock = (i:number):unknown => [first,next,summary][i]
function setup(t:TestContext, result:(i:number)=>unknown=mock,initial?:Store) {
  const store=initial || new Store(':memory:')
  if (!initial) t.after(()=>store.close())
  const calls: AgentTurnRequest[] = [], cards:PendingCard[]=[], replies:string[]=[]
  const app=new BossAgentApp(store,{async run(req){
    const i=calls.push(req)-1
    const value=await result(i)
    return {ok:true,text:typeof value==='string'?value:JSON.stringify(value)}
  }},{async start(){},async sendText(_,text){replies.push(text)},
    async sendCard(_,c){cards.push(c);return 'm'+c.cardId},async patchCard(){}},
    {bossOpenId:'bo',codexAccess:'full'})
  const web=async (text:string)=>{app.handleWebBossMessage(text);await app.waitForIdle()}
  const send=(text:string,openId='bo')=>app.handleIncomingMessage({text,openId,messageId:randomUUID()})
  const act=(c:PendingCard,choiceIndex?:number,note?:string)=>app.handleCardAction({cardId:c.cardId,operatorOpenId:'bo',choiceIndex,note},'web').toast.type
  return {app,calls,cards,replies,store,web,send,act}
}

test('无主题时先询问目标；单次只问一题，推荐项在首位，选项、员工与过期回调均有保护',async t=>{
  const {send,cards,app,calls,act,store}=setup(t)
  await send('/grill-me')
  assert.equal(app.getInterviewState()?.stage,'topic')
  assert.equal(calls.length,0)
  await send('我准备调整销售奖励方案')
  assert.equal(calls[0].access,'read')
  assert.equal(cards[0].options[0],'客户数')
  assert.match(JSON.stringify(renderChoiceCard(cards[0])),/客户数（推荐）/)
  await send('/grill-me 退出','employee')
  assert.equal(app.getInterviewState()?.stage,'ask')
  assert.equal(app.handleCardAction({cardId:cards[0].cardId,operatorOpenId:'employee',choiceIndex:1}).toast.type,'warning')
  assert.equal(act(cards[0],0),'success')
  assert.equal(act(cards[0],1),'warning')
  await app.waitForIdle()
  assert.equal(calls.length,2)
  assert.match(JSON.stringify(calls[1].contextData),/客户数/)
  assert.equal(act(cards[1],undefined,'团队有十五个人'),'success')
  await app.waitForIdle()
  assert.match(JSON.stringify(calls[2].contextData),/十五个人/)
  assert.equal(app.getInterviewState(),null)
  assert.equal(cards[2].kind,'knowledge_save')
  assert.ok(cards[2].options.includes('按结论继续'))
  assert.equal(store.listTagsWithAging().length,0)
})

test('跨网页、飞书、重启续答，保留所选引擎和选项，跳过项不隐式拍板',async t=>{
  const temp=new Store(':memory:')
  t.after(()=>temp.close())
  const path=join(temp.baseDir,'db')
  const db=new Store(path,temp.baseDir)
  try { await setup(t,mock,db).web('/agy /grill-me 调整销售提成') } finally {db.close()}
  const reopened=new Store(path,temp.baseDir)
  try {
    const {app,send,cards,calls,web}=setup(t,i=>[next,summary][i],reopened)
    await send('/grill-me 状态')
    assert.equal(calls.length,0)
    await send('1')
    assert.match(JSON.stringify(calls[0].contextData),/客户数/)
    assert.equal(calls[0].engine,'agy')
    assert.equal(app.getInterviewState()?.number,2)
    await web('/grill-me 总结')
    assert.match(cards.at(-1)!.body,/团队规模/)
    assert.ok(!cards.at(-1)!.options.includes('按结论继续'))
    assert.equal(app.getInterviewState(),null)
  } finally {reopened.close()}
})

test('AGY 计划模式、显式取消、状态查询和快捷指令不产生多余调用',async t=>{
  const {app,web,send,calls,cards}=setup(t)
  await web('/agy /plan /grill-me 星河项目有什么风险')
  assert.equal(calls[0].engine,'agy')
  assert.equal((calls[0].contextData as {plan:boolean}).plan,true)
  await send('简报')
  await web('/grill-me 状态')
  await web('/grill-me 退出')
  assert.equal(calls.length,1)
  assert.equal(app.getInterviewState(),null)
  assert.equal(app.store.getCard(cards[0].cardId)?.state,'done')
})

test('无效内容不变成可操作卡，重试保留问题，重复问题可直接本地总结',async t=>{
  const {web,send,cards,calls,app}=setup(t,i=>['invalid',first,first,'no json'][i])
  await web('/grill-me 客户A报价')
  assert.equal(app.getInterviewState()?.stage,'retry')
  assert.equal(cards.length,0)
  await web('/grill-me')
  await send('按推荐')
  assert.equal(app.getInterviewState()?.stage,'retry')
  await web('/grill-me 总结')
  assert.equal(calls.length,4)
  assert.match(cards.at(-1)!.body,/客户数/)
  assert.equal(app.getInterviewState(),null)
})

test('退出正在生成的访谈后，迟到的回复不覆盖新话题',async t=>{
  const deferred=Promise.withResolvers<unknown>()
  const {app,web,cards,send}=setup(t,i=>i===0?deferred.promise:next)
  app.handleWebBossMessage('/grill-me 旧主题')
  await send('/grill-me 退出')
  await send('/grill-me 新主题')
  deferred.resolve(first)
  await app.waitForIdle()
  assert.equal(app.getInterviewState()?.goal,'新主题')
  assert.equal(cards.length,1)
})

test('访谈超过普通卡片的六次续派仍可继续，普通网页对话不抢答',async t=>{
  const {web,app,calls}=setup(t,i=>({...first,question:'第'+i+'个问题？'}))
  await web('/grill-me 销售目标')
  for(let i=0;i<8;i++) await web('1')
  assert.equal(app.getInterviewState()?.number,9)
  await web('另外看看销售面板')
  assert.equal(calls.length,10)
  assert.equal(app.getInterviewState()?.number,9)
  await web('退出追问')
  assert.equal(app.getInterviewState(),null)
})
