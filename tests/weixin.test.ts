import assert from 'node:assert/strict'
import {test} from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { WeixinReplies, failureKind } from '../src/weixin-replies.ts'
import {Store} from '../src/store.ts'
import {createWebServer} from '../src/web.ts'
import {WX_BASE,WxExpired} from '../src/weixin-api.ts'
import type {WxApi,WxMessage} from '../src/weixin-api.ts'
import type {AgentRunner,AgentTurnRequest,AgentTurnResult} from '../src/codex.ts'

const incoming = (id:string,user='owner') => ({id,user,text:'消息'+id,context:'private-ctx'})
const account = {user:'owner',bot:'robot',token:'never-print-me',base:WX_BASE}
async function until(test:()=>unknown) {
  for(let i=0;i<150;i++) { if(await test()) return; await delay(30) }
  assert.fail('等待超时')
}

function fixture(run?:AgentRunner['run']){
  const store = new Store(':memory:')
  const sent:string[] = [], received:AgentTurnRequest[] = [], inbox:WxMessage[] = []
  const api:WxApi = {
    async qr(){return {key:'private-key',content:'mock-qr'}},
    async poll(){return {status:'confirmed',account}},
    async updates(){return {cursor:'next',messages:inbox.splice(0)}},
    async send(a,m,text){assert.equal(a.token,account.token);sent.push(m.user+text)}
  }
  const open = async () => {
    const web = await createWebServer({store,port:0,weixinApi:api, runner:{async run(req) {
      received.push(req)
      if (run) return run(req)
      return {ok:true,text:'答'+(req.contextData as {question:string}).question}
    }}})
    async function call(path:string,body?:object,status=200) {
      const r=await fetch(web.url+'/api/'+path,body?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}:{})
      assert.equal(r.status,status)
      const response = await r.text()
      assert.doesNotMatch(response,/never-print-me|private-key|private-ctx/)
      return JSON.parse(response)
    }
    return {call, close:()=>web.close()}
  }
  return {store,api,open,inbox,sent,received}
}

test('扫码人自动配对，重复消息只回复一次，微信会话和本机追问分开处理',async t=>{
  const {open,store,inbox,sent,received} = fixture()
  const {close,call} = await open()
  t.after(async()=>{await close();store.close()})
  inbox.push(incoming('1'),incoming('1'),incoming('2','guest'),incoming('3','guest'))
  await call('weixin/login',{engine:'agy'})
  await until(()=>sent.length===1)
  const view = await call('weixin')
  assert.equal(view.status,'connected')
  assert.deepEqual(sent,['owner答消息1'])
  assert.equal(view.peers.length,2)
  assert.equal(received[0].engine,'agy')
  assert.equal(received[0].access,'read')
  assert.equal(received[0].chatOnly,true)
  assert.equal(received[0].scheduleRpc,undefined)
  const {conversations,legacy} = await call('conversations')
  assert.equal(legacy.length,0)
  assert.equal(conversations.length,1)
  const c = conversations[0]
  assert.equal(c.channel,'weixin')
  assert.equal(c.id,view.peers[0].thread)
  const path = 'conversations/'+c.id
  assert.deepEqual((await call(path)).messages.map((m:{channel:string})=>m.channel),['weixin','weixin'])
  await call(path+'/chat',{text:'改助手',engine:'default'},400)
  await call(path+'/chat',{text:'/schedule 测试'},400)
  await call(path+'/chat',{text:'桌面私密'})
  await until(()=>received.length===2)
  inbox.push(incoming('4'))
  await until(()=>sent.length===2)
  assert.doesNotMatch(JSON.stringify(received[2]),/桌面私密/)
  assert.match(JSON.stringify(received[2]),/消息1/)
  await call('weixin/approve',{id:view.peers[1].id})
  await until(()=>sent.length===3)
  assert.equal(sent[2],'guest答消息3')
  assert.doesNotMatch(JSON.stringify(received[3]),/消息1/)
  assert.equal((await call('conversations')).conversations.length,2)
  await call('weixin/revoke',{id:view.peers[0].id})
  inbox.push(incoming('5'))
  await until(async()=>(await call('weixin')).peers.some((p:{status:string})=>p.status==='pending'))
  assert.equal(sent.length,3)
  assert.equal((await call('weixin/disconnect',{})).status,'offline')
  assert.equal((await call(path)).messages.length,6)
  assert.equal(store.db.prepare('SELECT * FROM wx_links').get(),undefined)
})

test('登录状态校验及取消，晚到的确认不能重新接通',async t=>{
  const {open,store,api}=fixture()
  let resolve!:()=>void
  api.poll = async(_k,_b,_s,code)=>{
    if(!code) return {status:'need_verifycode'}
    await new Promise<void>(r=>resolve=r)
    return {status:'confirmed',account}
  }
  const {close,call}=await open()
  t.after(async()=>{await close();store.close()})
  await call('weixin/login',{engine:'wsl'},400)
  await call('weixin/login',{engine:'default'})
  await until(async()=>(await call('weixin')).status==='verify')
  await call('weixin/verify',{code:'wrong'},400)
  await call('weixin/verify',{code:'123456'})
  await until(()=>!!resolve)
  await call('weixin/disconnect',{})
  resolve()
  assert.equal((await call('weixin')).status,'offline')
})

test('Windows 加密存储，恢复游标和原会话，登录失效清除凭据',{skip:process.platform!=='win32'},async t=>{
  const {open,store,api,inbox,sent}=fixture()
  let web=await open()
  t.after(async()=>{await web.close();store.close()})
  inbox.push(incoming('1'))
  await web.call('weixin/login',{engine:'default'})
  await until(()=>sent.length===1)
  const id=(await web.call('weixin')).peers[0].thread
  assert.doesNotMatch(JSON.stringify(store.db.prepare('SELECT * FROM wx_links').get()),/never-print-me/)
  await web.close()
  let cursor=''
  api.updates=async(_,c)=>{cursor=c;return {cursor:c,messages:[incoming('1'),incoming('2')]}}
  web=await open()
  await until(()=>sent.length===2)
  assert.equal(cursor,'next')
  assert.equal((await web.call('weixin')).peers[0].thread,id)
  api.updates=async()=>{throw new WxExpired()}
  await until(async()=>(await web.call('weixin')).status==='expired')
  assert.equal(store.db.prepare('SELECT * FROM wx_links').get(),undefined)
})

test('微信回复失败时把脱敏原因和编号发到原会话，重复投递、本机续聊和测试不会多发微信', async t=>{
  const f=fixture(async()=>({ok:false,text:'',error:'执行超时 private-ctx never-print-me'}))
  const {store,inbox,sent,received}=f
  const {call,close}=await f.open()
  t.after(async()=>{await close();store.close()})
  await call('weixin/test',{},400)
  inbox.push(incoming('private-1'),incoming('private-1'))
  await call('weixin/login',{engine:'default'})
  await until(()=>sent.length===1)
  const {logs,peers}=await call('weixin')
  assert.equal(logs.length,1)
  assert.equal(logs[0].result,'timeout')
  assert.equal(logs[0].delivery,'accepted')
  assert.match(sent[0],/^owner.*超时.*稍后/)
  assert.ok(sent[0].includes(logs[0].id))
  assert.doesNotMatch(sent[0],/登录|private|never-print-me/)
  assert.doesNotMatch(JSON.stringify(logs),/消息|private|owner|never-print-me/)
  const path = 'conversations/'+peers[0].thread
  const messages = (await call(path)).messages
  assert.equal(messages[1].sender,'system')
  assert.equal(messages[1].channel,'weixin')
  assert.equal('owner'+messages[1].text,sent[0])
  await call(path+'/chat',{text:'desktop secret'})
  await until(async()=>(await call('weixin')).logs[0].finishedAt)
  assert.equal((await call('weixin')).logs[0].source,'desktop')
  await call('weixin/test',{})
  await until(async()=>!(await call('weixin')).testing)
  const test = (await call('weixin')).logs[0]
  assert.equal(test.source,'test')
  assert.equal(test.delivery,'none')
  assert.equal(test.result,'timeout')
  assert.equal(sent.length,1)
  assert.equal(received.length,3)
  assert.doesNotMatch(JSON.stringify(received[2]),/desktop secret|private-1/)
  assert.equal((await call(path)).messages.length,4)
})

test('微信配置提问由本人本机直答，普通问题按当前思考强度和时限执行，空答或异常也有提示',async t=>{
  const f=fixture(async req=>{
    const question = (req.contextData as {question:string}).question
    if(question==='消息empty') return {ok:true,text:'   '}
    if(question==='消息bad') throw new Error('401 unauthorized private-ctx never-print-me')
    return {ok:true,text:'normal'}
  })
  const {store,inbox,sent,received}=f
  writeFileSync(join(store.baseDir,'.env'),'CODEX_MODEL=gpt-test\nCODEX_EFFORT=high\nCODEX_TIMEOUT_MS=43210\n')
  const {call,close}=await f.open()
  t.after(async()=>{await close();store.close()})
  const query = '你现在是什么模型high还是low？'
  inbox.push({...incoming('model'),text:query}, incoming('empty'),incoming('bad'),{...incoming('guest','guest'),text:query})
  await call('weixin/login',{engine:'default'})
  await until(()=>sent.length===3)
  assert.match(sent[0],/Codex.*gpt-test.*high/)
  assert.match(sent[1],/没有生成回复/)
  assert.match(sent[2],/登录/)
  assert.doesNotMatch(sent.join(''),/private-ctx|never-print-me/)
  assert.equal(received.length,2)
  assert.equal(received[0].effort,'high')
  assert.equal(received[0].timeoutMs,43210)
  const view=await call('weixin')
  assert.deepEqual(view.logs.map((v:{result:string})=>v.result),['auth','empty','settings'])
  await call('weixin/approve',{id:view.peers[1].id})
  await until(()=>sent.length===4)
  assert.equal(sent[3],'guestnormal')
  await call('config',{codexEffort:'low'})
  inbox.push(incoming('normal'))
  await until(()=>sent.length===5)
  assert.equal(received.at(-1)?.effort,'low')
  assert.doesNotMatch(JSON.stringify(received.at(-1)),/没有生成回复|需要重新验证登录/)
})

test('微信请求发送失败只记本机，提示失败不递归重发，过期断开',async t=>{
  const f=fixture(async()=>({ok:false,text:'',error:'quota exceeded'}))
  const {store,api,inbox}=f
  let attempts=0
  api.send=async()=>{attempts++;if(attempts===1) throw new Error('微信请求超时'); throw new WxExpired()}
  const {call,close}=await f.open()
  t.after(async()=>{await close();store.close()})
  inbox.push(incoming('s1'))
  await call('weixin/login',{engine:'default'})
  await until(async()=>(await call('weixin')).logs[0]?.finishedAt)
  const v=await call('weixin')
  assert.equal(attempts,1)
  assert.equal(v.logs[0].result,'quota')
  assert.equal(v.logs[0].delivery,'timeout')
  const thread=(await call('conversations/'+v.peers[0].thread))
  assert.match(thread.messages.at(-1).text,/微信未能发送失败提示/)
  assert.equal(thread.messages[1].channel,'web')
  inbox.push(incoming('s2'))
  await until(async()=>(await call('weixin')).status==='expired')
  assert.equal((await call('weixin')).logs[0].delivery,'expired')
  assert.equal(attempts,2)
})

test('等待助手到达上限时只通知一次，迟到的回复与撤销配对后的提示都不发送',async t=>{
  const first = Promise.withResolvers<AgentTurnResult>()
  const second = Promise.withResolvers<AgentTurnResult>()
  const f=fixture(async req=>(req.contextData as {question:string}).question==='消息slow'?first.promise:second.promise)
  const {store,inbox,sent,received}=f
  writeFileSync(join(store.baseDir,'.env'),'CODEX_TIMEOUT_MS=450\n')
  const {call,close}=await f.open()
  t.after(async()=>{await close();store.close()})
  inbox.push(incoming('slow'))
  await call('weixin/login',{engine:'default'})
  await until(()=>sent.length===1)
  assert.match(sent[0],/超时/)
  first.resolve({ok:true,text:'迟到答案'})
  inbox.push(incoming('revoke'))
  await until(()=>received.length===2)
  await call('weixin/revoke',{id:(await call('weixin')).peers[0].id})
  second.resolve({ok:false,text:'',error:'network error'})
  await until(async()=>(await call('weixin')).logs[0]?.result==='cancelled')
  assert.equal(sent.length,1)
})

test('微信诊断记录持久化，按账号隔离并限定最近30条，错误仅使用固定分类',t=>{
  const store = new Store(':memory:')
  t.after(()=>store.close())
  const create=(owner:string)=>new WeixinReplies({store,owner,runner:{async run(){return {ok:true,text:'ok'}}},update(){}})
  const replies=create('boss')
  for (let i=0;i<33;i++) {
    const e=replies.begin('default','weixin')
    e.result='ok'
    replies.finish(e)
  }
  assert.equal(create('another').list().length,0)
  assert.equal(create('boss').list().length,30)
  assert.equal(create('boss').list()[0].id,replies.list()[0].id)
  assert.equal(failureKind('请求超时'),'timeout')
  assert.equal(failureKind('排队等待超时'),'queue')
  assert.equal(failureKind('ECONNRESET'),'network')
  assert.equal(failureKind('429'),'quota')
  assert.equal(failureKind('ENOENT'),'unavailable')
  assert.equal(failureKind('unrecognized sensitive details'),'failed')
})

test('微信助手展示 DSH provider:model 配置并优先使用结构化 failureKind 分类',async t=>{
  const store = new Store(':memory:')
  t.after(()=>store.close())
  const replies = new WeixinReplies({
    store, owner:'boss', update(){},
    config:()=>({model:'deepseek-account:deepseek-chat',timeoutMs:5000}),
    runner:{ async run(){ return {ok:false,text:'',failureKind:'auth',error:'opaque message'} } },
  })
  const e1 = replies.begin('dsh','weixin')
  const settingsReply = await replies.generate(e1,'现在用的什么模型？',[],true)
  assert.match(settingsReply || '',/DeepSeek Harness/)
  assert.match(settingsReply || '',/deepseek-account:deepseek-chat/)
  assert.equal(e1.result,'settings')
  const e2 = replies.begin('dsh','weixin')
  await replies.generate(e2,'你好',[],false)
  assert.equal(e2.result,'auth')
})

test('助手已生成但微信拒收时保留本机答案，未发出的正文不会作为远端历史或触发第二次发送', async t=>{
  const f=fixture()
  const {store,inbox,api,received}=f
  let sends=0
  api.send=async()=>{if(++sends===1) throw Error('微信接口请求失败')}
  const {call,close}=await f.open()
  t.after(async()=>{await close();store.close()})
  inbox.push(incoming('notSent'))
  await call('weixin/login',{engine:'default'})
  await until(async()=>(await call('weixin')).logs[0]?.finishedAt)
  const v=await call('weixin')
  assert.equal(sends,1)
  assert.equal(v.logs[0].result,'ok')
  assert.equal(v.logs[0].delivery,'failed')
  const thread=await call('conversations/'+v.peers[0].thread)
  assert.equal(thread.messages[1].text,'答消息notSent')
  assert.equal(thread.messages[1].channel,'web')
  assert.match(thread.messages[2].text,/回复已保留在本机/)
  inbox.push(incoming('next'))
  await until(()=>sends===2)
  assert.doesNotMatch(JSON.stringify(received[1].contextData),/答消息notSent/)
})
