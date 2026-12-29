import { randomUUID } from 'node:crypto'
import type { SkillAccount } from '../../src/extensions/boss-skills.ts'

export class FeishuError extends Error {}
export const actions = {
  read: ['读取新版文档','docx:document:readonly','docx:document'],
  copy: ['复制云文档','docs:document:copy','drive:drive'],
  create: ['新建文档','docx:document:create','docx:document'],
  edit: ['写入正文','docx:document:write_only','docx:document'],
  folder: ['列出云空间文件','space:document:retrieve','drive:drive:readonly','drive:drive'],
  spaces: ['列出知识空间','wiki:space:retrieve','wiki:wiki:readonly','wiki:wiki'],
  node: ['读取知识库节点','wiki:node:read','wiki:wiki:readonly','wiki:wiki'],
  wiki: ['创建知识库节点','wiki:node:create','wiki:wiki'],
}
export type Action = keyof typeof actions
export function missing(scopes: Set<string>, wanted: Action[]) {
  return wanted.filter(k=>!actions[k].slice(1).some(s=>scopes.has(s)))
}
export function describe(k: Action) { return actions[k][0] + '（' + actions[k][1] + '）' }
export function problem(err: unknown) {
  return err instanceof FeishuError ? err.message : '飞书请求没有得到有效响应，请检查连接。'
}

export type Link = { kind:'docx'|'wiki'|'folder', token:string, host:string }
export const tokenOk = (s: unknown): s is string => typeof s === 'string' && /^[a-zA-Z0-9]{5,128}$/.test(s)
export function links(text: string) {
  const found = new Map<string, Link>()
  for (const match of text.matchAll(/https:\/\/((?:[a-z0-9-]+\.)?(?:feishu\.cn|larksuite\.com))\/(docx|wiki|drive\/folder)\/([a-zA-Z0-9]+)(?![a-zA-Z0-9_.-])/gi)) {
    const [,host,route,token] = match
    if (!tokenOk(token)) continue
    const kind = route.toLowerCase() === 'drive/folder' ? 'folder' : route.toLowerCase() as Link['kind']
    found.set(kind + '/' + token,{kind,token,host:host.toLowerCase()})
  }
  return [...found.values()]
}
export function url(ref: Link) {
  return 'https://' + ref.host + '/' + (ref.kind==='folder'?'drive/folder':ref.kind) + '/' + ref.token
}

type Reply = {
  code:number, tenant_access_token?:string, expire?:number, data?:unknown
  error?:{permission_violations?:Array<{subject:string}>}
}
type NodeInfo = { space_id:string, obj_type:string, obj_token:string, node_token:string, title:string }
type Rich = { text_run?:{content?:string, text_element_style?:{link?:{url?:string}}}, mention_doc?:{title?:string,url?:string}, equation?:{content:string} }
type Blocks = { items:Array<Record<string, unknown>>, has_more:boolean, page_token?:string }
type FileInfo = {token:string,name:string,url?:string,type:string}
export type Slice = { body:string, children:Link[], next?:string, blocks:number, images:number }

function extract(response: Blocks): Slice {
  if (!Array.isArray(response.items) || (response.has_more && !response.page_token))
    throw new FeishuError('飞书返回的正文分页不完整。')
  const lines:string[] = [], targets:string[] = []
  let images = 0
  for (const block of response.items) {
    if (block.block_type===27) images++
    for (const value of Object.values(block)) {
      const elements = (value as {elements?:Rich[]} | undefined)?.elements
      if (!Array.isArray(elements)) continue
      const parts:string[] = []
      for (const e of elements) {
        const target = e.text_run?.text_element_style?.link?.url || e.mention_doc?.url
        if (target) {
          try { targets.push(decodeURIComponent(target)) } catch { targets.push(target) }
        }
        parts.push(e.text_run?.content || e.mention_doc?.title || e.equation?.content || '')
      }
      lines.push(parts.join(''))
    }
  }
  const body = lines.join('\n')
  return {body, children:links(body+'\n'+targets.join('\n')).filter(x=>x.kind!=='folder'),
    blocks:response.items.length,images,next:response.has_more?response.page_token:undefined}
}

// All requests go to the official API. No user-supplied origin, forwarded redirects or raw API errors.
export class FeishuApi {
  private readonly account: SkillAccount
  private readonly http: typeof fetch
  private readonly stop: AbortSignal
  private token?: {value:string, until:number}
  private renewing?: Promise<string>
  constructor(account: SkillAccount, http: typeof fetch, stop: AbortSignal) {
    this.account = account
    this.http = http
    this.stop = stop
  }

  private async request(path:string, body?:unknown, auth?:string): Promise<Reply> {
    this.stop.throwIfAborted()
    const headers:Record<string,string> = {'Content-Type':'application/json'}
    if (auth) headers.Authorization = 'Bearer '+auth
    const base = this.account.feishuDomain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn'
    const response = await this.http(`${base}/open-apis/` + path, {
      method:body===undefined?'GET':'POST', headers, redirect:'error',
      signal:AbortSignal.any([this.stop,AbortSignal.timeout(9500)]),
      body:body===undefined ? undefined : JSON.stringify(body),
    })
    const reply = await response.json() as Reply
    this.stop.throwIfAborted()
    if (typeof reply?.code !== 'number' || (!response.ok && reply.code===0)) throw new Error('invalid response')
    return reply
  }

  private async authorize() {
    const {appId,appSecret} = this.account
    if (!appId || !appSecret) throw new FeishuError('请先在设置中保存飞书应用凭据。')
    if (this.token && this.token.until>Date.now()) return this.token.value
    if (!this.renewing) {
      this.renewing = this.request('auth/v3/tenant_access_token/internal',{app_id:appId,app_secret:appSecret})
        .then(r=>{
          if (r.code || !r.tenant_access_token) throw new FeishuError('飞书应用身份验证失败，请检查应用配置。')
          this.token = {value:r.tenant_access_token,until:Date.now()+Math.max(0,(r.expire ?? 0)-120)*1000}
          return this.token.value
        }).finally(()=>{ this.renewing=undefined })
    }
    return this.renewing
  }

  private async call<T>(path:string, body?:unknown):Promise<T> {
    const token = await this.authorize()
    const r = await this.request(path,body,token)
    if (r.code===0 && r.data) return r.data as T
    if ([99991663,99991664,99991668].includes(r.code)) this.token=undefined
    const codes = r.error?.permission_violations?.map(v=>v.subject).filter(v=>/^[a-z0-9_.:]{1,80}$/.test(v)) ?? []
    const hint = r.code===99991672 ? '应用缺少接口授权'+(codes.length?'，可选权限 '+codes.join('、'):'')
      : [1770032,1770040,1061004,131006].includes(r.code) ? '当前应用无权访问此文档或目标位置，请检查资源授权'
      : [99991400,99991401].includes(r.code) ? '飞书接口限流，请稍后再查'
      : '飞书接口未完成操作'
    throw new FeishuError(hint+'（'+r.code+'）。')
  }

  async scopes() {
    const data = await this.call<{scopes:{scope_name:string,grant_status:number,scope_type?:string}[]}>('application/v6/scopes')
    return new Set(data.scopes.filter(s=>s.grant_status===1 && s.scope_type!=='user').map(s=>s.scope_name))
  }

  async node(ref:Link) {
    const {node} = await this.call<{node:NodeInfo}>('wiki/v2/spaces/get_node?token='+ref.token)
    if (!tokenOk(node.obj_token) || !tokenOk(node.space_id) || !tokenOk(node.node_token)) throw new Error('invalid node')
    return node
  }

  async resolve(ref:Link) {
    if (ref.kind==='docx') return ref.token
    if (ref.kind==='folder') throw new FeishuError('请提供新版文档链接。')
    const node = await this.node(ref)
    if (node.obj_type!=='docx') throw new FeishuError('此知识库节点不是新版文档，当前支持 docx。')
    return node.obj_token
  }

  async title(id:string) {
    const {document} = await this.call<{document:{title:string}}>('docx/v1/documents/'+id)
    return document.title || '未命名文档'
  }

  async page(id:string, cursor?:string) {
    const params = new URLSearchParams({page_size:'500'})
    if (cursor) params.set('page_token',cursor)
    return extract(await this.call<Blocks>('docx/v1/documents/'+id+'/blocks?'+params))
  }

  async permission(id:string,action:'copy'|'edit') {
    const r = await this.call<{auth_result:boolean}>('drive/v1/permissions/'+id+'/members/auth?type=docx&action='+action)
    return r.auth_result===true
  }

  async folder(target?: Link) {
    return this.call<{files:FileInfo[],has_more:boolean}>('drive/v1/files?page_size=30'+(target?'&folder_token='+target.token:''))
  }

  spaces() {
    return this.call<{items:{name:string}[],has_more:boolean}>('wiki/v2/spaces?page_size=30')
  }

  async copy(id:string, folder:Link, name:string) {
    if (folder.kind!=='folder') throw new FeishuError('请选择云空间文件夹。')
    const {file} = await this.call<{file:FileInfo}>('drive/v1/files/'+id+'/copy',{name,type:'docx',folder_token:folder.token})
    if (!tokenOk(file.token) || file.token===id) throw new Error('unverified copy')
    const actual = links(file.url || '').find(x=>x.kind==='docx' && x.token===file.token)
    return url(actual ?? {host:folder.host,kind:'docx',token:file.token})
  }

  async create(target:Link, title:string) {
    if (target.kind==='wiki') {
      const parent = await this.node(target)
      const {node} = await this.call<{node:NodeInfo}>('wiki/v2/spaces/'+parent.space_id+'/nodes',{
        title, obj_type:'docx',node_type:'origin',parent_node_token:parent.node_token,
      })
      if (!tokenOk(node.obj_token) || !tokenOk(node.node_token) || node.obj_token===parent.obj_token || node.node_token===parent.node_token)
        throw new Error('unverified wiki')
      return {id:node.obj_token,href:url({...target,token:node.node_token})}
    }
    if (target.kind!=='folder') throw new FeishuError('没有指定保存位置。')
    const {document} = await this.call<{document:{document_id:string}}>('docx/v1/documents',{folder_token:target.token,title})
    if (!tokenOk(document.document_id)) throw new Error('unverified document')
    return {id:document.document_id,href:url({host:target.host,kind:'docx',token:document.document_id})}
  }

  async writeNew(id:string, lines:string[]) {
    const children=lines.map(content=>({block_type:2,text:{elements:[{text_run:{content}}]}}))
    const result=await this.call<{children:unknown[]}>('docx/v1/documents/'+id+'/blocks/'+id+
      '/children?document_revision_id=-1&client_token='+randomUUID(),{children,index:-1})
    if (result.children?.length!==children.length) throw new Error('unverified insert')
  }
}
