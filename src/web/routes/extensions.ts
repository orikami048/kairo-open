import { check, HttpError, nonempty } from '../http.ts'
import type { ApiRequest, RouteContext } from '../route-context.ts'
import { YamlPromptError } from '../../yaml-prompt.ts'
import { FEISHU_MCP_PLUGIN_ID } from '../../extensions/feishu-mcp-loader.ts'

function mapSkillError(err: unknown): never {
  if (err instanceof HttpError) throw err
  if (err instanceof YamlPromptError) throw new HttpError(400, err.message)
  const status = (err as { status?: number })?.status
  if (status === 409) throw new HttpError(409, err instanceof Error ? err.message : '技能状态已更新，请刷新后重试')
  throw new HttpError(400, err instanceof Error ? err.message : '技能操作失败')
}

export async function extensionRoutes({ owner, extensions, officialCatalog, bossSkills, update }: RouteContext, { method, path, query, route, body }: ApiRequest) {
  const catalog = extensions.catalog
  const snapshot = () => ({ bossSkills: bossSkills.list(), ...catalog.view(owner) })
  const guardOpts = () => ({
    expectedOwner: typeof body.expectedOwner === 'string' && body.expectedOwner.trim() ? body.expectedOwner.trim() : undefined,
    expectedRevision: typeof body.expectedRevision === 'string' && body.expectedRevision.trim() ? body.expectedRevision.trim() : undefined,
  })

  if (route === 'GET /api/catalog') return officialCatalog.list(query.get('refresh') === '1')
  if (route === 'POST /api/catalog/install' || route === 'POST /api/catalog/uninstall') {
    const id = nonempty(body.id)
    try {
      if (route === 'POST /api/catalog/install') {
        const item = await officialCatalog.install(owner, id)
        update('extensions')
        return { ok: true, item, ...snapshot() }
      }
      officialCatalog.uninstall(owner, id)
      update('extensions')
      return { ok: true, id, ...snapshot() }
    } catch (err) {
      if (err instanceof YamlPromptError) throw new HttpError(400, err.message)
      throw err
    }
  }
  if (route === 'POST /api/extensions/mcp-plugin/inspect') {
    check(body.id === undefined || body.id === FEISHU_MCP_PLUGIN_ID, '该插件不支持权限检测')
    check(!body.expectedOwner || body.expectedOwner === owner, '老板账号已切换，请刷新后重试')
    const report = await extensions.inspectFeishuMcp(owner)
    check(report, '插件不可用或检测已取消，请刷新后重试')
    return { report }
  }
  if (route === 'POST /api/extensions/boss-skill') {
    check(typeof body.enabled === 'boolean' && bossSkills.setEnabled(nonempty(body.id), body.enabled), '该技能不可用')
    update('extensions')
    return { ok: true, ...snapshot() }
  }
  if (route === 'POST /api/extensions/boss-skill/inspect') {
    const result = bossSkills.inspect(nonempty(body.id))
    check(result, '请先启用技能')
    return { report: await result }
  }
  if (route === 'GET /api/extensions/boss-collaboration') {
    return catalog.getBossCollaboration(owner)
  }
  if (route === 'POST /api/extensions/boss-collaboration/toggle') {
    check(typeof body.enabled === 'boolean', '请指定启用状态')
    try {
      const bossCollaboration = catalog.toggleBossCollaboration(owner, body.enabled, guardOpts())
      update('extensions')
      return { ok: true, bossCollaboration }
    } catch (err) { mapSkillError(err) }
  }
  if (route === 'PATCH /api/extensions/boss-collaboration') {
    try {
      const bossCollaboration = catalog.updateBossCollaboration(owner, body.yaml, guardOpts())
      update('extensions')
      return { ok: true, bossCollaboration }
    } catch (err) { mapSkillError(err) }
  }
  if (route === 'POST /api/extensions/boss-collaboration/reset') {
    try {
      const bossCollaboration = catalog.resetBossCollaboration(owner, guardOpts())
      update('extensions')
      return { ok: true, bossCollaboration }
    } catch (err) { mapSkillError(err) }
  }
  if (route === 'POST /api/extensions/answer') {
    check(typeof body.allow === 'boolean')
    check(extensions.answer(owner, nonempty(body.id), body.allow), '该请求已结束或不属于当前账号')
    return { ok: true }
  }
  const skillMatch = path.match(/^\/api\/extensions\/skill\/([a-f0-9]{32})$/)
  if (skillMatch) {
    const id = skillMatch[1]
    if (method === 'GET') return catalog.getMySkill(owner, id)
    if (method === 'PATCH') {
      catalog.updateMySkill(owner, id, body)
      update('extensions')
      return snapshot()
    }
    throw new HttpError(405, '不支持的方法')
  }
  switch (route) {
    case 'GET /api/extensions':
      return snapshot()
    case 'POST /api/extensions': {
      catalog.save(owner, body.selected)
      update('extensions')
      return snapshot()
    }
    case 'POST /api/extensions/toggle': {
      check(typeof body.enabled === 'boolean', '请指定启用状态')
      check(!body.expectedOwner || body.expectedOwner === owner, '老板账号已切换，请刷新后重试')
      // 与整表保存共用目录的 onDisable，写入选择时同步撤销审批和在途请求。
      catalog.toggle(owner, nonempty(body.id), body.enabled)
      update('extensions')
      return snapshot()
    }
    case 'POST /api/extensions/import': {
      const enable = body.kind === 'mcp' ? body.enable === true : body.enable !== false
      const id = catalog.add(owner, body.kind, body.name, body.value, { enable, origin: 'import' })
      update('extensions')
      return { ...snapshot(), added: id }
    }
    case 'POST /api/extensions/remove': {
      catalog.remove(owner, nonempty(body.id))
      update('extensions')
      return snapshot()
    }
    default:
      throw new HttpError(404, '接口不存在')
  }
}
