import type { UserNameLookupResult } from '../../feishu.ts'
import { listBusinessDomains } from '../../knowledge.ts'
import {
  DEFAULT_STAFF_SECRETARY_YAML,
  loadStaffSecretaryPrompt,
  MAX_SECRETARY_PROMPT_BYTES,
  resetStaffSecretaryPrompt,
  saveStaffSecretaryPrompt,
} from '../../staff-secretary-prompt.ts'
import { YamlPromptError } from '../../yaml-prompt.ts'
import { HttpError, check, nonempty } from '../http.ts'
import { updateSettings } from '../env-settings.ts'
import type { RouteContext, ApiRequest } from '../route-context.ts'

export async function staffRoutes(ctx: RouteContext, req: ApiRequest) {
  const { route, path, method, query, body } = req
  const { store, config, app, owner, link, envPath, apply, update } = ctx
  switch (route) {
    case 'GET /api/staff/secretary-prompt': {
      const info = loadStaffSecretaryPrompt(store.baseDir)
      return {
        prompt: info.prompt,
        isCustom: info.isCustom,
        format: info.format,
        revision: info.revision,
        ...(info.warning ? { warning: info.warning } : {}),
        defaultPrompt: DEFAULT_STAFF_SECRETARY_YAML.trim(),
      }
    }
    case 'PUT /api/staff/secretary-prompt': {
      const reset = body.reset === true
      try {
        let saved
        if (reset) {
          saved = resetStaffSecretaryPrompt(store.baseDir)
        } else {
          check(typeof body.prompt === 'string', '提示词内容必须为字符串')
          check(Buffer.byteLength(body.prompt, 'utf8') <= MAX_SECRETARY_PROMPT_BYTES, 'YAML 文件体积不能超过 32 KiB')
          const expectedRevision = typeof body.expectedRevision === 'string' && body.expectedRevision.trim()
            ? body.expectedRevision.trim() : undefined
          saved = saveStaffSecretaryPrompt(store.baseDir, body.prompt, { expectedRevision })
        }
        update('config')
        return {
          ok: true,
          prompt: saved.prompt,
          isCustom: saved.isCustom,
          format: saved.format,
          revision: saved.revision,
          defaultPrompt: DEFAULT_STAFF_SECRETARY_YAML.trim(),
        }
      } catch (err) {
        if (err instanceof HttpError) throw err
        if (err instanceof YamlPromptError) throw new HttpError(400, err.message)
        const status = (err as { status?: number })?.status
        if (status === 409) throw new HttpError(409, err instanceof Error ? err.message : '配置已变化，请刷新后再保存')
        throw new HttpError(400, err instanceof Error ? err.message : '保存私人秘书 YAML 失败')
      }
    }
    case 'GET /api/staff/threads': {
      const statusFilter = query.get('status') || ''
      const q = (query.get('q') || '').trim()
      check(q.length <= 200, '搜索词过长')
      const limit = Number(query.get('limit') || 100)
      check(Number.isSafeInteger(limit) && limit >= 1 && limit <= 200, '分页参数无效')
      return {
        threads: store.listStaffThreads({ ownerOpenId: owner, status: statusFilter, query: q, limit }),
        counts: store.briefingCounts(),
        processing: app.getProcessingStaffIds(),
      }
    }
  }
  const staffSend = path.match(/^\/api\/staff\/threads\/([^/]+)\/send$/)
  if (staffSend && method === 'POST') {
    const empOpenId = staffSend[1]
    check(empOpenId.length > 0 && empOpenId.length <= 128 && !/[\r\n\x00-\x1f]/.test(empOpenId), '员工 ID 无效')
    check(empOpenId !== owner, '不能在员工汇报页给自己发消息')
    const text = nonempty(body.text)
    check(text.length <= 2000, '单条消息不能超过 2000 字')
    if (body.tracking !== undefined) {
      check(body.tracking && typeof body.tracking === 'object' && !Array.isArray(body.tracking), '跟踪配置格式无效')
      const tr = body.tracking as Record<string, unknown>
      const mode = tr.mode === 'ack' || tr.mode === 'task' || tr.mode === 'collect' ? tr.mode : ''
      check(!!mode, '跟踪模式无效，仅支持 ack / task / collect')
      const title = typeof tr.title === 'string' && tr.title.trim() ? tr.title.trim().slice(0, 40) : undefined
      let ackTimeoutMinutes: number | undefined
      if (tr.ackTimeoutMinutes !== undefined) {
        const mins = Number(tr.ackTimeoutMinutes)
        check(Number.isSafeInteger(mins) && mins >= 1 && mins <= 1440, '提醒时长无效')
        ackTimeoutMinutes = mins
      }
      const dueAt = typeof tr.dueAt === 'string' && tr.dueAt.trim() ? tr.dueAt.trim().slice(0, 64) : undefined
      const notifyPolicy = tr.notifyPolicy === 'immediate' ? 'immediate' as const : 'smart' as const
      const displayName = store.getPersonName(empOpenId) || empOpenId
      const snapshot = await app.dispatch.createDirectTracked({
        employeeOpenId: empOpenId,
        displayName,
        text,
        mode,
        title,
        ackTimeoutMinutes,
        dueAt,
        notifyPolicy,
      })
      const target = snapshot.targets[0]
      if (target?.deliveryStatus === 'failed') {
        return { ok: false, error: '飞书未连接或交互回执卡未发出，请检查飞书连接状态', dispatch: snapshot }
      }
      return { ok: true, queued: target?.deliveryStatus === 'queued', dispatch: snapshot }
    }
    const res = await app.sendDirectStaffMessage(empOpenId, text)
    if (!res.ok) {
      const reason = 'reason' in res.delivery ? res.delivery.reason : ''
      return { ok: false, error: reason || '飞书未连接或消息未发出，请检查飞书连接状态', delivery: res.delivery }
    }
    return { ok: true, delivery: res.delivery }
  }
  const staffThread = path.match(/^\/api\/staff\/threads\/([^/]+)$/)
  if (staffThread && method === 'GET') {
    const empOpenId = staffThread[1]
    check(empOpenId.length > 0 && empOpenId.length <= 128, '员工 ID 无效')
    const beforeRaw = query.get('before')
    let beforeRowId: number | undefined
    if (beforeRaw !== null && beforeRaw !== '') {
      beforeRowId = Number(beforeRaw)
      check(Number.isSafeInteger(beforeRowId) && beforeRowId > 0, '游标参数无效')
    }
    const limit = Number(query.get('limit') || 40)
    check(Number.isSafeInteger(limit) && limit >= 1 && limit <= 100, '分页参数无效')
    const statusFilter = query.get('status') || ''
    const q = (query.get('q') || '').trim()
    check(q.length <= 200, '搜索词过长')
    const data = store.listStaffMessages(empOpenId, { beforeRowId, limit, status: statusFilter, query: q })
    const profile = store.getPersonProfile(empOpenId)
    const openCards = store.listOpenCards(owner).filter(c => c.payload.staffRequest?.employeeOpenId === empOpenId)
    return {
      ...data,
      nameSource: profile?.nameSource || '',
      nameLookupStatus: profile?.nameLookupStatus || '',
      nameLookupError: profile?.nameLookupError || '',
      processing: app.getProcessingStaffIds().includes(empOpenId),
      openCardsCount: openCards.length,
      openCards: openCards.slice(0, 5).map(c => ({ cardId: c.cardId, title: c.title, domain: c.domain, kind: c.kind })),
    }
  }
  const personRefresh = path.match(/^\/api\/people\/([^/]+)\/refresh-name$/)
  if (personRefresh && method === 'POST') {
    const openId = personRefresh[1]
    check(/^ou_[\w-]+$/.test(openId), '员工飞书 ID 无效')
    const conn = link.connection
    if (!conn || (!conn.lookupUserName && !conn.getUserName)) {
      return { ok: false, openId, status: 'transient', reason: '飞书当前未连接，请先连接飞书后再重试获取姓名。' }
    }
    const res: UserNameLookupResult = conn.lookupUserName
      ? await conn.lookupUserName(openId, true)
      : await conn.getUserName!(openId)
          .then(name => (name ? { name, status: 'ok' as const, retryable: false } : { status: 'not_found' as const, reason: '飞书未返回该员工姓名', retryable: false }))
          .catch(() => ({ status: 'transient' as const, reason: '查询飞书通讯录失败', retryable: true }))
    if (res.status === 'ok' && res.name && res.name !== openId) {
      const upgraded = store.setPersonName(openId, res.name, 'feishu_contact')
      const currentName = store.getPersonName(openId) || res.name
      update('task')
      return {
        ok: true,
        openId,
        status: 'ok',
        name: currentName,
        feishuName: res.name,
        keptManual: !upgraded,
        detail: upgraded ? `已同步飞书姓名「${res.name}」` : `飞书通讯录姓名为「${res.name}」（保留了你的手动备注「${currentName}」）`,
      }
    }
    store.recordPersonLookupDiag(openId, res.status, res.reason || '')
    update('task')
    const appId = config.appId.trim()
    const contactScopeUrl = /^cli_[\w-]+$/.test(appId)
      ? `https://open.feishu.cn/app/${encodeURIComponent(appId)}/auth`
      : ''
    return {
      ok: false,
      openId,
      status: res.status,
      code: res.code,
      reason: res.reason || '暂未获取到员工飞书姓名，请检查通讯录权限范围或直接手动备注。',
      ...(contactScopeUrl ? { contactScopeUrl } : {}),
    }
  }
  const personRoute = path.match(/^\/api\/people\/([^/]+)$/)
  if (personRoute && method === 'PATCH') {
    const openId = personRoute[1]
    check(/^ou_[\w-]+$/.test(openId), '员工飞书 ID 无效')
    check(typeof body.name === 'string' && !/[\r\n\x00-\x1f]/.test(body.name), '姓名格式无效')
    const name = body.name.trim().slice(0, 40)
    check(name.length > 0 && name !== openId, '请输入有效的员工姓名')
    if (config.whitelist.some(s => s.openId === openId)) {
      const updatedList = config.whitelist.map(s => s.openId === openId ? { ...s, name } : s)
      const next = updateSettings(envPath, config, { whitelist: updatedList }, listBusinessDomains(store.baseDir))
      apply(next)
    }
    store.setPersonName(openId, name, 'manual')
    update('task')
    return { ok: true, openId, name }
  }
  throw new HttpError(404, '接口不存在')
}
