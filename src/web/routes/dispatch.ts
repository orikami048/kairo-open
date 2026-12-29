import { normalizeAlias } from '../../policy/dispatch.ts'
import { HttpError, check, nonempty } from '../http.ts'
import type { RouteContext, ApiRequest } from '../route-context.ts'

export async function dispatchRoutes(ctx: RouteContext, req: ApiRequest) {
  const { route, path, method, query, body } = req
  const { store, config, app, owner, update } = ctx
  const scope = { ownerOpenId: owner, accountId: config.appId || 'feishu' }

  if (route === 'GET /api/dispatches') {
    const activeOnly = query.get('active') === '1' || query.get('active') === 'true'
    const employeeOpenId = (query.get('employeeOpenId') || '').trim()
    check(!employeeOpenId || /^ou_[\w-]+$/.test(employeeOpenId), '员工飞书 ID 无效')
    const limit = Number(query.get('limit') || 50)
    check(Number.isSafeInteger(limit) && limit >= 1 && limit <= 200, '分页参数无效')
    const dispatches = employeeOpenId
      ? app.dispatch.listByEmployee(employeeOpenId, activeOnly, limit)
      : (activeOnly ? app.dispatch.listActive(limit) : app.dispatch.listAll(limit))
    return { dispatches }
  }

  if (route === 'GET /api/dispatches/aliases') {
    return { aliases: store.dispatch.listAliases(scope) }
  }

  if (route === 'POST /api/dispatches/aliases') {
    const alias = nonempty(body.alias)
    check(alias.length <= 40 && !/[\r\n\x00-\x1f]/.test(alias), '别名格式无效')
    const employeeOpenId = nonempty(body.employeeOpenId)
    check(/^ou_[\w-]+$/.test(employeeOpenId) && employeeOpenId !== owner, '员工飞书 ID 无效')
    const normalizedAlias = normalizeAlias(alias)
    check(normalizedAlias.length > 0, '别名格式无效')
    const saved = store.dispatch.upsertAlias({
      ...scope,
      employeeOpenId,
      alias,
      normalizedAlias,
      source: 'manual',
      confirmedAt: new Date().toISOString(),
    })
    store.setPersonName(employeeOpenId, alias, 'alias')
    update('dispatch')
    return { ok: true, alias: saved }
  }

  if (route === 'DELETE /api/dispatches/aliases') {
    const raw = typeof body.alias === 'string' && body.alias.trim()
      ? body.alias.trim()
      : (query.get('alias') || '').trim()
    check(raw.length > 0 && raw.length <= 40, '请指定要删除的别名')
    const deleted = store.dispatch.deleteAlias(scope, normalizeAlias(raw))
    if (deleted) update('dispatch')
    return { ok: true, deleted }
  }

  const cancelMatch = path.match(/^\/api\/dispatches\/([^/]+)\/cancel$/)
  if (cancelMatch && method === 'POST') {
    const id = cancelMatch[1]
    const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 120) : '老板取消'
    const cancelled = await app.dispatch.cancel(id, reason)
    if (!cancelled) throw new HttpError(404, '协同单不存在或已结束')
    update('dispatch')
    return { ok: true, dispatch: cancelled }
  }

  const remindMatch = path.match(/^\/api\/dispatches\/([^/]+)\/remind$/)
  if (remindMatch && method === 'POST') {
    const id = remindMatch[1]
    const snap = app.dispatch.getSnapshot(id)
    if (!snap) throw new HttpError(404, '协同单不存在')
    const res = await app.handleDispatchCardAction({
      kind: 'boss_remind',
      dispatchId: id,
      operatorOpenId: owner,
    })
    update('dispatch')
    return {
      ok: res.toast.type === 'success',
      message: res.toast.content,
      dispatch: app.dispatch.getSnapshot(id, true),
    }
  }

  const detailMatch = path.match(/^\/api\/dispatches\/([^/]+)$/)
  if (detailMatch && method === 'GET') {
    const snap = app.dispatch.getSnapshot(detailMatch[1], true)
    if (!snap) throw new HttpError(404, '协同单不存在')
    return { dispatch: snap }
  }

  throw new HttpError(404, '接口不存在')
}
