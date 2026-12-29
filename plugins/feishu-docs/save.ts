import { randomBytes } from 'node:crypto'
import { FeishuApi, FeishuError, describe, missing, problem, url } from './api.ts'
import type { Action, Link } from './api.ts'

type Source = {ref:Link, id:string, name:string}
export type Plan = {
  target:Link, code:string, expires:number
  action:{kind:'copy', items:Source[]} | {kind:'create', title:string, lines:string[]}
}
export function titleText(value:string) {
  return value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,' ').trim().slice(0,100)
}

export async function blocked(api: FeishuApi, actions:Action[]) {
  const absent = missing(await api.scopes(),actions)
  return absent.length ? '应用还需开通 '+absent.map(describe).join('、')+'。' : ''
}

function ticket(target:Link, action:Plan['action']): Plan {
  return {target, action,code:randomBytes(4).toString('hex'),expires:Date.now()+5*60_000}
}

export function newPlan(target:Link, title:string, content:string) {
  const lines = content.split(/\r?\n/).filter(line=>line.trim())
  if (!title || title.length>100 || title!==titleText(title)) throw new FeishuError('请填写 1 至 100 字的单行标题。')
  if (lines.length>50 || content.length>6000 || lines.some(l=>l.length>1500))
    throw new FeishuError('单次新建支持 6000 字、50 段，每段最多 1500 字。请缩短正文。')
  return ticket(target,{kind:'create',title,lines})
}

export async function copyPlan(api:FeishuApi, target:Link, refs:Link[]) {
  if (target.kind!=='folder') throw new FeishuError('保留原排版的副本需要云空间文件夹链接。知识库支持新建文字文档。')
  if (!refs.length || refs.length>25) throw new FeishuError('每次可选 1 至 25 篇文档，请分组提供链接。')
  const items:Source[] = []
  for (const ref of refs) {
    const id = await api.resolve(ref)
    if (items.some(x=>x.id===id)) continue
    if (!await api.permission(id,'copy')) throw new FeishuError('第 '+(items.length+1)+' 篇来源未授权复制。未创建任何副本。')
    const name=Array.from(titleText(await api.title(id))).slice(0,58).join('')+' · 副本'
    items.push({ref,id,name})
  }
  return ticket(target,{kind:'copy',items})
}

export function preview(plan:Plan) {
  const {action,target,code} = plan
  const details = action.kind==='create' ? [
    '新建《'+action.title+'》'+(target.kind==='wiki'?'（知识库子节点）':''),
    action.lines.length ? '写入纯文本，共 '+action.lines.length+' 段\n'+action.lines.join('\n') : '空白文档',
  ] : [
    '复制 '+action.items.length+' 篇文档，保留原件。副本内的原链接不会自动替换。',
    ...action.items.map((x,i)=>(i+1)+'. '+x.name+'  '+url(x.ref)),
  ]
  return ['待确认 · 尚未写入',...details,'保存位置  '+url(target),
    '5 分钟内单独回复「确认飞书 '+code+'」执行，或回复「取消飞书」。'].join('\n')
}

// The caller consumes the one-time ticket synchronously. Never replay an ambiguous POST.
export async function submit(api:FeishuApi, plan:Plan, signal:AbortSignal) {
  const {action,target} = plan
  if (action.kind==='copy') {
    const receipts:string[] = []
    for (const item of action.items) {
      try {
        if (!await api.permission(item.id,'copy')) throw new FeishuError('来源已不允许复制。')
        const href = await api.copy(item.id,target,item.name)
        receipts.push(item.name+'  '+href)
      } catch (err) {
        return ['已收到 '+receipts.length+' 个副本回执，共 '+action.items.length+' 篇。',...receipts,
          '在第 '+(receipts.length+1)+' 篇停止。'+problem(err)+'请先核对目标文件夹，未自动重试。'].join('\n')
      }
      if (signal.aborted) break
    }
    return ['飞书已受理 '+receipts.length+' 篇复制请求，后台处理可能需要一些时间。',...receipts].join('\n')
  }
  let created
  try { created = await api.create(target,action.title) }
  catch (err) { return problem(err)+'未收到新建回执，请先核对目标位置，未自动重试。' }
  if (action.lines.length) {
    try { await api.writeNew(created.id,action.lines) }
    catch (err) { return '文档已创建，正文写入未确认。'+problem(err)+'请先检查此文档，避免重复创建。\n'+created.href }
  }
  return '已创建《'+action.title+'》'+(action.lines.length?'，写入 '+action.lines.length+' 段正文':'')+'。\n'+created.href
}
