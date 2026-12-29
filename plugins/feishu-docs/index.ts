import { readFileSync } from 'node:fs'
import type { BossSkill, SkillAccount, SkillTurn } from '../../src/extensions/boss-skills.ts'
import { actions, describe, FeishuApi, links, missing, problem, tokenOk, url } from './api.ts'
import type { Action, Link, Slice } from './api.ts'
import { blocked, copyPlan, newPlan, preview, submit, titleText } from './save.ts'
import type { Plan } from './save.ts'

const guide = readFileSync(new URL('SKILL.md',import.meta.url),'utf8')
const prefix = /^(?:\/飞书|\/feishu|\$feishu-docs)(?=\s|$)\s*/i
const approval = /^确认飞书\s+([0-9a-f]{8})$/i
const write = /复制|保存到|另存|转存|上传|存到|搬到|迁移|导入|克隆|拷贝/
const create = /^(?:请)?(?:帮我)?(?:在飞书)?(?:新建|创建)(?:飞书)?(?:云)?文档|^(?:新建|创建)\s/
const child = /第\s*(\d+)\s*(?:课|篇|份|个)/
const follow = /^(?:下一页|继续读|继续看|列出子文档|列出链接|查看目录|读取第|第\s*\d+\s*[课篇份个])|^(?:检查权限|能复制吗|总结一下|概括一下)[？?。！!\s]*$|(?:这篇|这份|刚才的|上面的|该)(?:飞书|文档|课件|链接)|(?:子文档|分课|浏览器\s*mcp|原链接|上个链接)/i
const help = [
  '飞书云文档 · 用应用身份访问',
  '发新版文档或知识库链接，可附上问题。用「列出子文档」「读取第 2 篇」「下一页」继续。',
  '「/飞书 权限」查看授权，「/飞书 文件夹」和「/飞书 知识空间」查看位置。',
  '「/飞书 复制 来源链接 目标文件夹链接」生成副本计划。要包含当前页直接链接的文档，写「复制全部」。',
  '「/飞书 新建 文件夹或知识库链接 标题」下一行写正文。所有保存操作都需要单独确认。',
].join('\n')
type Session = {
  updated:number, source?:Link, selected?:Link, children?:Link[], plan?:Plan, wanted?:Link[],
  cursor?:string, offset?:number, ended?:boolean, question?:string
}

function strip(text:string) {
  return text.replace(/https:\/\/(?:[a-z0-9-]+\.)?feishu\.cn\/(?:docx|wiki|drive\/folder)\/[a-z0-9]+(?:[?#][\x21-\x7e]*)?/gi,' ').trim()
}
function safeExcerpt(text:string) {
  return text.replace(/https?:\/\/[^\s，。；）】]+/gi,'[链接]').replace(/[\u202a-\u202e\u2066-\u2069]/g,'')
}
function shortList(slice:Slice, refs:Link[]) {
  return refs.length ? ['本页包含 '+refs.length+' 篇关联文档。',...refs.slice(0,25).map((ref,i)=>(i+1)+'. '+url(ref)),
    ...(refs.length>25?['这里只展示前 25 篇。']:[]), ...(slice.next?['源文档还有后续页面。']:[])].join('\n') : '这页没有识别到关联文档。'
}
const analysisLimit = 18000

export function createSkill(account:SkillAccount,http:typeof fetch):BossSkill {
  const stop = new AbortController()
  const api = new FeishuApi(account,http,stop.signal)
  const sessions = new Map<string,Session>()
  const state = (scope:string) => {
    for (const [key,item] of sessions) if (Date.now()-item.updated>30*60_000) sessions.delete(key)
    return sessions.get(scope)
  }
  async function inspect() {
    try {
      const scopes = await api.scopes()
      return ['飞书应用授权 · 具体文档或目录还需单独授权',...Object.keys(actions).map(key=>{
        const k=key as Action
        return missing(scopes,[k]).length ? '缺少  '+describe(k) : '已开通  '+actions[k][0]
      })].join('\n')
    } catch (err) { return problem(err) }
  }

  async function handle(turn:SkillTurn, s:Session):Promise<string> {
    const raw = turn.text.trim()
    const text = raw.replace(prefix,'').trim()
    const confirm = approval.exec(text)
    if (text==='取消飞书' || text==='取消') {
      s.plan=undefined
      s.wanted=undefined
      return '已取消待确认的飞书计划。'
    }
    if (/^确认飞书/.test(text)) {
      const plan = s.plan
      if (!confirm || !plan || plan.code!==confirm[1].toLowerCase() || Date.now()>=plan.expires)
        return '没有匹配的有效确认码，未执行写入。'
      s.plan=undefined
      return submit(api,plan,stop.signal)
    }
    // A new instruction invalidates any previous proposal in this conversation.
    s.plan=undefined
    if (!text || text==='帮助') return help
    if (/^(?:权限|检查权限|检测权限|飞书(?:云?文档)?权限(?:检查|状态|查询|查看|体检)?)[？?。！!\s]*$/.test(text) && !(/^检查权限[？?。！!\s]*$/.test(text) && s.source)) return inspect()
    const refs=links(text)
    const folders=refs.filter(x=>x.kind==='folder')
    const docs=refs.filter(x=>x.kind!=='folder')
    const instruction=strip(text)
    const first=instruction.split(/\r?\n/)[0].trim()
    const multiStep = write.test(instruction) && /(?:新建|创建|建一|建个|再建|写一篇)/.test(instruction)
    if (multiStep && !create.test(first)) {
      s.wanted=undefined
      return '复制和新建要分开确认，尚未写入。先发「/飞书 复制全部 来源文档链接 目标文件夹链接」，再发「/飞书 新建 知识库父节点链接 标题」，下一行可附正文。'
    }
    if (/^(?:知识空间|知识库列表)$/.test(text)) {
      const list=await api.spaces()
      return ['应用可见的知识空间（前 30 个）',...(list.items || []).map(x=>titleText(x.name))].join('\n')
    }

    if (create.test(first) && (prefix.test(raw) || refs.length || /飞书/.test(first))) {
      s.wanted=undefined
      const targets=links(text.split(/\r?\n/)[0]).filter(x=>x.kind!=='docx')
      const title=strip(text.split(/\r?\n/)[0]).replace(create,'').replace(/^[\s：:]+/,'').trim()
      const content=text.split(/\r?\n/).slice(1).join('\n').trim()
      const target=targets[0]
      const needs:Action[]=[target?.kind==='wiki'?'wiki':'create']
      if (target?.kind==='wiki') needs.push('node')
      if (content) needs.push('edit')
      const issue=await blocked(api,needs)
      if (issue) return issue+'未新建文档。'
      if (targets.length!==1 || !title) return '用「/飞书 新建 目标文件夹或知识库链接 标题」，下一行可写正文。'
      s.plan=newPlan(target,title,content)
      return preview(s.plan)
    }

    const queryOnly=/(?:不要|不用|禁止|不许|别|无法|不能|为什么|是否|权限|能否|能不能|可以吗|吗[？?。]*$|[？?]$)/.test(instruction)
    const requestCopy=write.test(instruction) && !queryOnly
    const wantsAll=/(?:全部|所有|整套|整组|(?:和|连同|含|包括|以及|带上)(?:所有)?(?:子文档|分课|关联文档))/.test(instruction)
    const waiting=folders.length && !docs.length && /^(?:这里|这个|存到这里|放这里|这个文件夹)?$/.test(instruction) ? s.wanted : undefined
    s.wanted=undefined
    if (!docs.length && !requestCopy && !waiting && (folders.length || /^(?:文件夹|云空间)$/.test(text))) {
      const list=await api.folder(folders[0])
      const items=(list.files || []).filter(x=>tokenOk(x.token)).map(x=>{
        const ref=links(x.url || '').find(l=>l.token===x.token)
        return titleText(x.name)+(ref?'  '+url(ref):'')
      })
      return ['应用可见的云空间内容（前 30 项）',...items].join('\n')
    }

    if (docs.length) {
      s.source=docs[0]
      s.selected=undefined
      s.children=undefined
      s.cursor=undefined
      s.offset=0
      s.ended=false
      s.question=undefined
    }
    if (!s.source) return '请在此对话发送飞书新版文档或知识库节点链接。\n'+help
    const nth=first.match(child)
    if (nth) {
      if (!s.children || docs.length) {
        const parent=await api.resolve(s.source)
        s.children=(await api.page(parent)).children.filter(x=>x.token!==s.source!.token && x.token!==parent)
      }
      const selected=s.children[Number(nth[1])-1]
      if (!selected) return '当前目录页没有这个序号。可发「列出子文档」查看。'
      s.selected=selected
      s.ended=false
      s.question=undefined
    }
    if ((/目录|总入口|列出子文档/.test(first) || wantsAll) && !nth) s.selected=undefined
    const source=s.selected ?? s.source
    const id=await api.resolve(source)
    const next=/^(?:下一页|继续读|继续看)/.test(first) && !docs.length && !nth
    if (next && s.ended) return '已经读到当前文档末尾。'
    const cursor=next?s.cursor:undefined
    const [page,title,canCopy,scopes]=await Promise.all([
      api.page(id,cursor), api.title(id).catch(()=>''), api.permission(id,'copy').catch(()=>undefined), api.scopes().catch(()=>undefined),
    ])
    const children=page.children.filter(x=>x.token!==id && x.token!==source.token)
    if (!s.selected) s.children=children
    const offset=next?s.offset ?? 0:0
    const question=next?s.question:instruction
    const skim=!question || /^(?:打开|读取|查看|看看|读一下|有这个吗|不是有这个吗|看得到吗|可以看到吗|能读吗|能看吗|能打开吗|读取第\s*\d+\s*[课篇份个]|第\s*\d+\s*[课篇份个])[吗？?。！]*$/.test(question)
      || /浏览器\s*mcp/i.test(question)
    const piece=page.body.slice(offset,offset+(skim?1200:analysisLimit))
    const remaining=page.body.length>offset+piece.length
    s.offset=remaining ? offset+piece.length:0
    s.cursor=remaining ? cursor:page.next
    s.ended=!remaining && !page.next
    const head='已读取'+(title?'《'+titleText(title)+'》':'文档')+'，本页 '+page.blocks+' 个内容块'+
      (page.images?'，含 '+page.images+' 张图片（未识别图片内容）':'')+'。'
    const copyHint=canCopy===undefined?'源文件复制权限待核实。':canCopy?'源文件允许复制。':'源文件不允许复制。'
    const missingCopy=scopes && missing(scopes,['copy']).length ? '应用还缺少 '+describe('copy')+'。' : ''
    if (requestCopy || waiting) {
      if (canCopy===false || missingCopy) return head+'\n'+copyHint+missingCopy+'未创建副本。'
      if (/清理|删[掉除]|去掉|改写|去除/.test(instruction))
        return head+'\n直接复制会保留全部原文。需要修改时，可先生成整理稿，再用「/飞书 新建」保存文字版。'
      if (wantsAll && (page.next || s.selected || docs.length>1)) return '请从单页总入口发起整组复制，或直接列出要复制的文档链接。'
      if (docs.some(x=>x.kind==='wiki') && (docs.length>1 || /(?:存到|复制到|转存到|保存到).*知识库/.test(instruction)))
        return '知识库链接可能是目标父节点。请分开操作，每次用一个知识库来源链接和一个云空间文件夹链接复制，或用「/飞书 新建」在知识库内新建。'
      const inputs=waiting ?? (wantsAll ? [source,...children] : docs.length>1 ? docs : [source])
      if (folders.length!==1) {
        s.wanted=inputs
        return head+'\n'+copyHint+'已选 '+inputs.length+' 篇，请发送一个目标云空间文件夹链接。未创建副本。'
      }
      if (!scopes) return head+'\n无法核实应用授权，未创建副本。'
      s.plan=await copyPlan(api,folders[0],inputs)
      return preview(s.plan)
    }
    if (/列出子文档|列出链接|查看目录/.test(first)) return head+'\n'+shortList(page,children)
    if ((queryOnly && write.test(instruction)) || /(?:检查|查看|核实|测试|有没有|有无|缺少|什么|哪些)(?:文档|文件|原件|复制|编辑|应用|飞书)?权限|^(?:文档|文件|复制|编辑|应用|飞书)?权限(?:如何|怎么样|情况)?[吗？?。！!]*$|能否复制|可以复制|能复制|为什么.*(?:保存|转存)|不能.*(?:保存|复制)/.test(first)) {
      const edit=await api.permission(id,'edit').catch(()=>undefined)
      return [head,copyHint,edit===undefined?'原件编辑权限待核实。':edit?'原件允许编辑。':'原件不允许编辑。',
        missingCopy || (scopes?'应用已开通复制接口，目标位置需另行核实。':'应用授权待核实。')].join('\n')
    }

    const summary=[head,children.length?'识别到 '+children.length+' 篇关联文档，可用「读取第 1 篇」继续。':'',
      s.ended?'':'还有内容，可回复「下一页」。'].filter(Boolean).join('\n')
    s.question=question
    const sample=safeExcerpt(piece).trim()
    if (!sample) return summary+'\n本段没有可提取的文字。'
    if (skim) return [summary,copyHint+missingCopy,sample].join('\n\n')
    const answer=await turn.analyze(guide,{question,content:sample,partial:!s.ended || next,images:page.images},stop.signal).catch(()=>undefined)
    return summary+'\n\n'+(answer || '文字分析未完成，先显示原文片段。\n'+sample.slice(0,600))
  }

  return {
    id:'feishu-docs',name:'飞书云文档',
    description:'老板桌面和飞书私聊共用。自动读取文档链接，复制和新建前单独确认。',
    matches(scope,text) {
      const raw=text.trim()
      if (prefix.test(raw) || /^(?:确认飞书\s+[0-9a-f]{8}|取消飞书|飞书(?:云?文档)?权限(?:检查|状态|查询|查看|体检)?)[？?。！!\s]*$/i.test(raw)) return true
      if (raw.startsWith('/')) return false
      if (links(raw).length || (create.test(raw) && raw.includes('飞书'))) return true
      return !!state(scope)?.source && (follow.test(raw) || /^(?:帮我|请)?(?:另存|复制|转存|保存到|上传到)/.test(raw))
    },
    inspect,
    async run(turn) {
      if (stop.signal.aborted) return '飞书文档技能已停用或账号已切换。'
      const session = state(turn.scope) ?? {updated:Date.now()}
      session.updated=Date.now()
      sessions.set(turn.scope,session)
      if (sessions.size>128) sessions.delete(sessions.keys().next().value!)
      try {
        const result=await handle(turn,session)
        return stop.signal.aborted?'技能配置已变化，请核实操作结果。':result
      } catch (err) { return problem(err) }
    },
    dispose() { stop.abort(); sessions.clear() },
  }
}
