import { updateSettings } from '../env-settings.ts'
import { HttpError, check } from '../http.ts'
import { listBusinessDomains } from '../../knowledge.ts'
import type { ApiRequest, RouteContext } from '../route-context.ts'

export async function wecomRoutes(ctx: RouteContext, req: ApiRequest) {
  const { route, body } = req
  const { store, config, wecom, envPath, apply, update } = ctx

  switch (route) {
    case 'GET /api/wecom/status':
      return {
        ...wecom.snapshot(),
        feishuGroupMode: config.feishuGroupMode ?? 'smart',
        hasSecret: Boolean(config.wecomBotSecret),
      }
    case 'POST /api/wecom/config': {
      const patch: Record<string, unknown> = {}
      if ('botId' in body) patch.wecomBotId = body.botId
      if ('botSecret' in body) patch.wecomBotSecret = body.botSecret
      if ('engine' in body) patch.wecomEngine = body.engine
      if ('groupMode' in body) patch.wecomGroupMode = body.groupMode
      if ('enabled' in body) patch.wecomEnabled = body.enabled
      if ('feishuGroupMode' in body) patch.feishuGroupMode = body.feishuGroupMode
      check(Object.keys(patch).length > 0, '未提供要更新的企业微信配置')
      const next = updateSettings(envPath, config, patch, listBusinessDomains(store.baseDir))
      apply(next)
      wecom.configure({
        botId: next.wecomBotId,
        secret: next.wecomBotSecret,
        engine: next.wecomEngine,
        groupMode: next.wecomGroupMode,
      })
      update('wecom')
      return {
        ok: true,
        ...wecom.snapshot(),
        feishuGroupMode: next.feishuGroupMode,
        hasSecret: Boolean(next.wecomBotSecret),
      }
    }
    case 'POST /api/wecom/start': {
      try {
        await wecom.start()
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : '企业微信连接失败')
      }
      const next = updateSettings(envPath, config, { wecomEnabled: true }, listBusinessDomains(store.baseDir))
      apply(next)
      update('wecom')
      return { ok: true, ...wecom.snapshot() }
    }
    case 'POST /api/wecom/stop': {
      wecom.stop()
      const next = updateSettings(envPath, config, { wecomEnabled: false }, listBusinessDomains(store.baseDir))
      apply(next)
      update('wecom')
      return { ok: true, ...wecom.snapshot() }
    }
  }
  throw new HttpError(404, '接口不存在')
}
