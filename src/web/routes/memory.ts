import {
  DOMAINS,
  PROTECTED_KNOWLEDGE_SCOPES,
  createBusinessDomain,
  createKnowledgeFile,
  deleteBusinessDomain,
  deleteKnowledgeFile,
  knowledgeIndex,
  listBusinessDomains,
  readKnowledgeFile,
  renameBusinessDomain,
  renameKnowledgeFile,
  writeKnowledgeFile,
} from '../../knowledge.ts'
import { INPUT_LIMIT, TURN_LIMIT } from '../../memory.ts'
import { HttpError, check, oneOf, nonempty, tagPatch } from '../http.ts'
import type { RouteContext, ApiRequest } from '../route-context.ts'

export async function memoryRoutes(ctx: RouteContext, req: ApiRequest) {
  const { route, path, method, query, body } = req
  const { store, owner, update } = ctx
  const AUTO_STATUSES = ['auto', 'paused', 'declined'] as const
  const activeDomains = () => listBusinessDomains(store.baseDir)
  const readableScopes = () => [...new Set([...activeDomains(), ...Object.keys(knowledgeIndex(store.baseDir)), 'memory'])]
  switch (route) {
    case 'GET /api/memory': {
      const view = oneOf(query.get('view'), ['sessions', 'history', 'subjects'] as const)
      const offset = Number(query.get('offset') || 0)
      const q = query.get('q')?.trim() || ''
      const subject = query.get('subject') || ''
      const domain = subject ? oneOf(query.get('domain'), [...new Set([...activeDomains(), ...DOMAINS])]) : ''
      check(Number.isSafeInteger(offset) && offset >= 0 && q.length <= 200 && subject.length <= 200)
      return { ...store.memory.browse(owner, view, q, offset, subject, domain),
        turnLimit: TURN_LIMIT, inputLimit: INPUT_LIMIT }
    }
    case 'GET /api/tags': return { tags: store.listTagsWithAging() }
    case 'POST /api/tags': {
      const patch = tagPatch(body, activeDomains())
      const { domain, issueType, content } = patch
      check(domain && issueType && content)
      const tag = store.addTag({ ...patch, domain, issueType, content })
      update('tags')
      return { ok: true, tag }
    }
    case 'GET /api/knowledge/domains': {
      return {
        domains: activeDomains(),
        protected: PROTECTED_KNOWLEDGE_SCOPES,
        knowledge: knowledgeIndex(store.baseDir),
      }
    }
    case 'POST /api/knowledge/domains': {
      const name = nonempty(body.name)
      const res = createBusinessDomain(store.baseDir, name)
      update('knowledge')
      return { ok: true, ...res }
    }
    case 'PATCH /api/knowledge/domains': {
      const from = nonempty(body.from)
      const to = nonempty(body.to)
      const res = renameBusinessDomain(store.baseDir, from, to)
      const tagsMigrated = res.from !== res.to ? store.renameTagDomain(res.from, res.to) : 0
      update('knowledge')
      if (tagsMigrated > 0) update('tags')
      return { ok: true, ...res, tagsMigrated }
    }
    case 'DELETE /api/knowledge/domains': {
      const rawName = body.name ?? query.get('name')
      const name = nonempty(rawName)
      const res = deleteBusinessDomain(store.baseDir, name)
      update('knowledge')
      return { ok: true, ...res }
    }
    case 'POST /api/knowledge/doc': {
      const name = nonempty(body.scope)
      const title = nonempty(body.title)
      check(title.length <= 60, '文档标题最多 60 个字符')
      const scope = Object.keys(knowledgeIndex(store.baseDir)).find(d => d.toLowerCase() === name.toLowerCase()) ?? name
      const doc = createKnowledgeFile(store.baseDir, scope, title)
      update('knowledge')
      return doc
    }
    case 'GET /api/knowledge/doc': {
      const scope = oneOf(query.get('scope'), readableScopes())
      const file = query.get('file')
      check(file)
      return { scope, file, content: readKnowledgeFile(store.baseDir, scope, file) }
    }
    case 'PUT /api/knowledge/doc': {
      const scope = oneOf(body.scope, readableScopes())
      const { file, content } = body
      check(typeof file === 'string' && typeof content === 'string')
      writeKnowledgeFile(store.baseDir, scope, file, content)
      update('knowledge')
      return { ok: true, file }
    }
    case 'PATCH /api/knowledge/doc': {
      const scope = oneOf(body.scope, readableScopes())
      const file = nonempty(body.file)
      const title = nonempty(body.title)
      check(title.length <= 80, '文档名称最多 80 个字符')
      const renamed = renameKnowledgeFile(store.baseDir, scope, file, title)
      update('knowledge')
      return { ok: true, scope: renamed.scope, from: file, file: renamed.file }
    }
    case 'DELETE /api/knowledge/doc': {
      const rawScope = body.scope ?? query.get('scope')
      const rawFile = body.file ?? query.get('file')
      const scope = oneOf(rawScope, readableScopes())
      const file = nonempty(rawFile)
      deleteKnowledgeFile(store.baseDir, scope, file)
      update('knowledge')
      return { ok: true, scope, file }
    }
  }
  const tag = path.match(/^\/api\/tags\/([^/]+)$/)
  if (tag && (method === 'PATCH' || method === 'DELETE')) {
    const ok = method === 'PATCH' ? store.updateTag(tag[1], tagPatch(body, activeDomains())) : store.deleteTag(tag[1])
    if (!ok) throw new HttpError(404, '标签不存在')
    update('tags')
    return { ok: true }
  }
  const auto = path.match(/^\/api\/automations\/([^/]+)$/)
  if (auto && (method === 'PATCH' || method === 'DELETE')) {
    if (method === 'DELETE') {
      if (!store.deleteStaffPreference(owner, auto[1])) throw new HttpError(404, '自动规则不存在')
      update('automation')
      return { ok: true }
    }
    const nextStatus = oneOf(body.status, AUTO_STATUSES)
    const template = body.replyTemplate === undefined ? undefined : nonempty(body.replyTemplate)
    const updated = store.setStaffPreferenceStatus(owner, auto[1], nextStatus, template)
    if (!updated) throw new HttpError(404, '自动规则不存在')
    update('automation')
    return { ok: true, automation: updated }
  }
  throw new HttpError(404, '接口不存在')
}
