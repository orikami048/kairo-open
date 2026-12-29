import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { Store } from '../src/store.ts'
import { createWebServer } from '../src/web.ts'
import { Schedules } from '../src/schedules.ts'
import { runSchedule, scheduleRequest } from '../src/schedule-agent.ts'

const plan = {kind:'weekdays',time:'09:00',title:'晨报',prompt:'整理员工汇报'}
const call = (name:string, args:unknown) =>
  ({jsonrpc:'2.0',id:2,method:'tools/call',params:{name,arguments:args}})

test('本机 MCP、网页和 本机 Codex 对话共用老板的计划，不发飞书、不允许员工写入',async t=>{
  const store=new Store(':memory:')
  writeFileSync(join(store.baseDir,'.env'),'BOSS_OPEN_ID=ou_boss\nFEISHU_APP_ID=cli_test\nFEISHU_APP_SECRET=mock\nSTAFF_WHITELIST_JSON=[]\n')
  const sent:string[]=[]
  let turnUrl='', turnKey=''
  let turns=0
  const web=await createWebServer({store,port:0,runner:{async run(req){
    turns++
    assert.equal(req.engine,'default')
    assert.equal(req.ephemeral,true)
    assert.equal(req.access,'read')
    turnUrl=req.scheduleMcp!.url
    turnKey=req.scheduleMcp!.token
    const rpc=async (message:unknown)=>{
      const response=await fetch(turnUrl,{method:'POST',headers:{
        'Content-Type':'application/json',authorization:'Bearer '+turnKey
      },body:JSON.stringify(message)})
      assert.equal(response.status,200)
      return await response.json()
    }
    const list=await rpc(call('schedule_list',{}))
    const [job]=JSON.parse(list.result.content[0].text)
    assert.equal(job.title,plan.title)
    assert.equal((await rpc(call('schedule_remove',{id:job.id}))).result.isError,true)
    assert.equal((await rpc(call('schedule_update',{id:job.id,time:'11:03'}))).result.isError,false)
    assert.equal((await rpc(call('schedule_create',plan))).result.isError,true)
    return {ok:false,text:'',error:'timeout'}
  }},transportFactory:()=>({
    async start(){},async sendText(id){sent.push(id)},async sendCard(){return ''},async patchCard(){}
  })})
  t.after(async()=>{await web.close();store.close()})
  const send=async(path:string,body:unknown,method='POST',origin=web.url)=>{
    const res=await fetch(web.url+path,{method,headers:{origin,'Content-Type':'application/json'},body:JSON.stringify(body)})
    return {status:res.status,data:res.status===202?null:await res.json()}
  }
  const list=async()=>(await (await fetch(web.url+'/api/schedules')).json()).schedules
  await send('/api/feishu/start',{})
  assert.equal((await send('/mcp',call('schedule_create',plan),'POST','https://other.test')).status,403)
  assert.equal((await fetch(web.url+'/mcp')).status,405)
  assert.equal((await send('/mcp',{jsonrpc:'2.0',method:'notifications/initialized'})).status,202)
  const listedTools = (await send('/mcp',{jsonrpc:'2.0',id:1,method:'tools/list'})).data.result.tools as { name: string }[]
  assert.equal(listedTools.filter(tool => tool.name.startsWith('schedule_')).length, 6)
  assert.equal(listedTools.length, 24)
  assert.equal((await send('/mcp',call('schedule_create',plan))).data.result.isError,false)
  const [{id}]=await list()
  await send('/api/chat',{text:'/schedule 把晨报改到11:03'})
  await web.app.waitForIdle()
  assert.equal(turns,1)
  const stale=await fetch(turnUrl,{method:'POST',headers:{'Content-Type':'application/json',
    authorization:'Bearer '+turnKey},body:JSON.stringify(call('schedule_create',plan))})
  assert.equal(stale.status,403)
  assert.equal((await list())[0].time,'11:03')
  assert.match(store.listChatMessages(3,'ou_boss').at(-1)!.text,/已更新.*11:03/)
  assert.deepEqual(sent,[])
  await web.app.handleIncomingMessage({openId:'staff',messageId:'test',text:'/schedule 删除所有定时任务'})
  assert.equal(turns,1)
  assert.equal((await list()).length,1)
  assert.equal((await send('/api/schedules',{...plan,owner:'x'})).status,400)
  assert.equal((await send('/api/schedules/'+id,{enabled:false},'PATCH')).data.schedule.enabled,false)
  await send('/api/config',{bossOpenId:'ou_other'})
  assert.deepEqual(await list(),[])
  assert.equal((await send('/api/schedules/'+id,{},'DELETE')).status,404)
  await send('/api/config',{bossOpenId:'ou_boss'})
  assert.equal((await send('/api/schedules/'+id,{},'DELETE')).status,200)
  assert.deepEqual(await list(),[])
})

test('到点执行只附上当前老板的汇报，不授予定时任务自我复制能力', async t=>{
  const store=new Store(':memory:')
  t.after(()=>store.close())
  let now=Date.parse('2027-01-04T00:59Z')
  const s=new Schedules(store.db,()=>now)
  s.create('mine',plan)
  for (const owner of ['other','mine']) {
    store.db.prepare("INSERT INTO memory_items(owner,domain,issue,subjects,source,kind,question,reply,weight,created) VALUES (?,'销售','跟进','[]','report','汇报',?,'pending',1,'2027-01-01')").run(owner,owner)
  }
  now+=60000
  await s.tick('mine',job=>runSchedule(job,store,'mine',{async run(req){
    assert.equal(req.scheduleRpc,undefined)
    assert.equal(req.engine,'default')
    assert.equal(req.access,'read')
    assert.deepEqual((req.contextData as any).reports.map((r:any)=>r.summary),['mine'])
    return {ok:true,text:'按时完成'}
  }}))
  assert.equal(s.list('mine')[0].lastResult,'按时完成')
})

test('自然语言只匹配明确的任务入口，与追问、补充和引用分开',()=>{
  for(const text of ['帮我创建一个定时任务，每天九点整理汇报','每个工作日9点汇总员工汇报','暂停晨报定时任务']) {
    assert.equal(scheduleRequest(text),text)
  }
  assert.equal(scheduleRequest('/schedule'), '')
  assert.equal(scheduleRequest('帮我把晨报改到十点',text=>text.includes('晨报')),'帮我把晨报改到十点')
  assert.equal(scheduleRequest('帮我把晨报改到十点',()=>false),undefined)
  assert.equal(scheduleRequest('/grill-me 每天9点汇总员工汇报'),undefined)
  assert.equal(scheduleRequest('参考历史消息（员工）\n每天9点汇总员工汇报'),undefined)
})
