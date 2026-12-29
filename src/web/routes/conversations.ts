import { ENGINES } from '../../codex.ts'
import { listBusinessDomains } from '../../knowledge.ts'
import { HttpError, check, oneOf, nonempty } from '../http.ts'
import type { RouteContext, ApiRequest } from '../route-context.ts'

export async function conversationsRoutes(ctx: RouteContext, req: ApiRequest) {
  const { route, path, method, body } = req
  const { store, app, owner, weixin, desk } = ctx
  if (route === 'GET /api/conversations') {
    return {conversations:weixin.conversations(), legacy:store.listChatMessages(80, owner)}
  }
  const thread = path.match(/^\/api\/conversations\/([^/]+)(\/chat)?$/)
  const first = route === 'POST /api/conversations'
  if (first || thread) {
    const current = thread && store.conversation(owner,thread[1])
    if (thread && !current) throw new HttpError(404,'会话不存在')
    if (current?.specialistId) throw new HttpError(400, '请在专业助手工作台内查看或继续该会话')
    if (current && method === 'GET' && !thread?.[2]) {
      if (weixin.has(current.id)) return weixin.detail(current)
      const active = desk(current)
      return {...current, messages:store.listChatMessages(80,owner,current.id),
        thinking:active.getThinkingState(), grill:active.getInterviewState()}
    }
    check(first || (method === 'POST' && thread?.[2]))
    check(first || !('engine' in body), '已有会话不能更换助手，请新建会话')
    const text = nonempty(body.text)
    check(!/^\/(?:agy|workbuddy|dsh|deepseek|codex|wsl)(?:\s|$)/i.test(text),'请在新建会话时选择助手')
    if (current && weixin.has(current.id)) {
      check(!/^\/(?:schedule|grill-me)(?:\s|$)/i.test(text),'使用命令请新建本机会话')
      weixin.enqueue(current,text)
      return {ok:true,id:current.id,engine:current.engine}
    }
    const domain = body.domain === undefined || body.domain === 'auto' ? undefined : oneOf(body.domain, listBusinessDomains(store.baseDir))
    const engine = current?.engine ?? oneOf(body.engine,ENGINES)
    check(engine === 'default' || !/^\/schedule(?:\s|$)/i.test(text),'请在定时任务页创建，或新建一个本机 Codex 会话')
    const conversation = current || ctx.extensions.catalog.createConversation(owner,engine,text)
    const reply = desk(conversation).handleWebBossMessage(text,domain)
    return {ok:true, id:conversation.id, engine, ...reply}
  }
  switch (route) {
    case 'POST /api/chat': {
      check(!('engine' in body) && !(typeof body.text === 'string' && /^\s*\/(agy|workbuddy|dsh|deepseek|codex|wsl)(?:\s|$)/i.test(body.text)), '请在新建会话时选择助手')
      const domain = body.domain === undefined || body.domain === 'auto' ? undefined : oneOf(body.domain, listBusinessDomains(store.baseDir))
      return { ok: true, ...app.handleWebBossMessage(nonempty(body.text), domain) }
    }
  }
  throw new HttpError(404, '接口不存在')
}
