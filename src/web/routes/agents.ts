import { CodexRunner, ENGINES } from '../../codex.ts'
import type { AgentCheckResult } from '../../codex.ts'
import { resolveDshAuthMode } from '../../adapters/dsh.ts'
import { listBusinessDomains } from '../../knowledge.ts'
import { HttpError, check, oneOf } from '../http.ts'
import { updateSettings } from '../env-settings.ts'
import type { RouteContext, ApiRequest } from '../route-context.ts'

export async function agentsRoutes(ctx: RouteContext, req: ApiRequest) {
  const { route, query, body } = req
  const { store, config, link, options, envPath, apply, models, update } = ctx
  const { modelIds, modelKeyFor, engineBinFingerprint, getCachedModels, getCachedCheck, refreshModels, refreshCheck } = models
  switch (route) {
    case 'GET /api/models': {
      const engine = oneOf(query.get('engine'), ENGINES)
      const key = modelKeyFor(engine)
      const force = query.get('refresh') === '1' || query.get('refresh') === 'true'
      if (!force) {
        const cached = getCachedModels(engine)
        if (cached) {
          if (cached.stale) {
            // SWR：先秒返旧缓存，同时后台合并刷新并推送 SSE 更新
            void refreshModels(engine, () => update('agents'))
          }
          return {
            models: cached.models,
            selected: config[key] || '',
            cached: true,
            stale: cached.stale,
            refreshing: cached.stale,
            cachedAt: cached.cachedAt,
            ...(engine === 'default' ? { effort: config.codexEffort } : {}),
          }
        }
      }
      const list = await refreshModels(engine, () => update('agents'))
      return {
        models: list,
        selected: config[key] || '',
        cached: false,
        stale: false,
        refreshing: false,
        cachedAt: Date.now(),
        ...(engine === 'default' ? { effort: config.codexEffort } : {}),
      }
    }
    case 'POST /api/config': {
      for (const key of ['codexModel','agyModel','workbuddyModel','dshModel'] as const) {
        const id = body[key]
        if (key in body) check(typeof id === 'string' && (!id || modelIds[key].has(id)), '请刷新模型列表后重新选择')
      }
      if (typeof body.expectedConfigRevision === 'number' && body.expectedConfigRevision !== ctx.getConfigRevision()) {
        throw new HttpError(409, '配置已被其他操作更新（如扫码绑定），请刷新后再保存')
      }
      const prevWb = [config.workbuddyKey, config.workbuddyBin, config.workbuddyAuthMode, config.workbuddyRegion, config.workbuddyModel]
      const prevDsh = [config.dshKey, config.dshBin, config.dshAuthMode, config.dshModel]
      const feishuCredsChanged = 'appId' in body || 'appSecret' in body || 'bossOpenId' in body || 'feishuDomain' in body
      const nextBody = { ...body }
      if (!('dshModel' in nextBody) && config.dshModel) {
        const candidateAuth = typeof nextBody.dshAuthMode === 'string'
          ? (nextBody.dshAuthMode as typeof config.dshAuthMode)
          : config.dshAuthMode
        const candidateKey = typeof nextBody.dshKey === 'string' ? nextBody.dshKey.trim() : config.dshKey
        const nextEffective = resolveDshAuthMode({ dshAuthMode: candidateAuth, dshKey: candidateKey }).effective
        const expectedPrefix = nextEffective === 'account' ? 'deepseek-account:' : 'deepseek-official:'
        if ((config.dshModel.startsWith('deepseek-account:') || config.dshModel.startsWith('deepseek-official:'))
          && !config.dshModel.startsWith(expectedPrefix)) {
          nextBody.dshModel = ''
        }
      }
      const next = updateSettings(envPath, config, nextBody, listBusinessDomains(store.baseDir))
      const wbNonModelChanged = next.workbuddyKey !== prevWb[0] || next.workbuddyBin !== prevWb[1] || next.workbuddyAuthMode !== prevWb[2] || next.workbuddyRegion !== prevWb[3]
      const wbModelChanged = next.workbuddyModel !== prevWb[4]
      const dshNonModelChanged = next.dshKey !== prevDsh[0] || next.dshBin !== prevDsh[1] || next.dshAuthMode !== prevDsh[2]
      const dshModelChanged = next.dshModel !== prevDsh[3]
      if (wbNonModelChanged || wbModelChanged) {
        models.invalidateEngine('workbuddy', { clearModels: wbNonModelChanged })
      }
      if (dshNonModelChanged || dshModelChanged) {
        models.invalidateEngine('dsh', { clearModels: dshNonModelChanged })
      }
      if ('bossOpenId' in body || next.appId !== config.appId) link.clearPendingBoss()
      if (feishuCredsChanged) ctx.feishuSetup.invalidate()
      apply(next)
      return { ok: true, configRevision: ctx.getConfigRevision() }
    }
    case 'POST /api/agents/agy/login': {
      check(body.confirm === true && !models.agySigningIn, '请勿重复启动登录')
      const runner = options.runner ?? config.runner
      check(runner instanceof CodexRunner, '当前执行器不支持登录')
      models.agySigningIn = true
      try {
        const res = await runner.loginAgy()
        if (res.ok) {
          try {
            store.setMeta('models_cache:agy', '')
            store.setMeta('agent_check_cache:agy', JSON.stringify({ bin: engineBinFingerprint('agy'), result: res, cachedAt: Date.now() }))
          } catch {}
        }
        return res
      }
      finally { models.agySigningIn = false }
    }
    case 'POST /api/agents/workbuddy/login': {
      check(body.confirm === true, '请先确认启动登录或安装流程')
      const mode = oneOf(body.mode ?? 'login', ['login', 'install_and_login'] as const)
      const runner = options.runner ?? config.runner
      check(runner instanceof CodexRunner, '当前执行器不支持登录')
      const res = await runner.loginWorkbuddy(mode)
      if (res.launched) {
        models.invalidateEngine('workbuddy', { clearModels: true })
        update('agents')
      }
      return res
    }
    case 'POST /api/agents/dsh/login': {
      check(body.confirm === true, '请先确认启动登录或安装流程')
      const mode = oneOf(body.mode ?? 'web_login', ['web_login', 'install_and_login'] as const)
      const runner = options.runner ?? config.runner
      check(runner instanceof CodexRunner, '当前执行器不支持登录')
      const res = await runner.loginDsh(mode)
      if (res.launched) {
        models.invalidateEngine('dsh', { clearModels: true })
        update('agents')
      }
      return res
    }
    case 'POST /api/agents/test': {
      const engine = oneOf(body.engine, ENGINES)
      const runner = options.runner ?? config.runner
      const force = body.force === true || body.verify === true
      const fp = engineBinFingerprint(engine)
      const epoch = models.getEngineEpoch(engine)
      if (runner instanceof CodexRunner && (engine === 'workbuddy' || engine === 'dsh') && body.verify === true) {
        const probe: AgentCheckResult = await runner.check(engine).catch((): AgentCheckResult => ({ ok: false, detail: '' }))
        const label = engine === 'workbuddy' ? 'WorkBuddy' : 'DeepSeek Harness'
        const result = await runner.run({ engine, access: 'read', cwd: store.baseDir, prompt: '请只回复 OK', contextData: {}, timeoutMs: 45000 })
        const isAuthFail = result.failureKind === 'auth' || /需要登录|未登录|unauthorized|401|authentication required|please use \/login|api key|not signed in/i.test(result.error || '')
        const modeLabel = probe.effectiveAuthMode === 'apikey' ? 'API Key 模式' : engine === 'workbuddy' ? 'CLI 账号模式' : 'Harness 账号模式'
        const out: AgentCheckResult = result.ok
          ? { ...probe, ok: true, account: 'verified', detail: `${label} 已验证（${modeLabel}），可正常回复` }
          : {
              ...probe,
              ok: false,
              account: isAuthFail ? 'signedOut' : 'failed',
              detail: isAuthFail
                ? (probe.effectiveAuthMode === 'apikey'
                    ? `认证失败，请检查 ${label} API Key。`
                    : `${label} CLI 尚未登录或登录已过期，请点击登录账号后重试。`)
                : (result.error || '验证失败，请检查账号、所选模型和网络。'),
            }
        const saved = models.recordVerify(engine, fp, epoch, out)
        if (saved) update('agents')
        return { ...out, cached: false, stale: !saved, refreshing: false, cachedAt: Date.now() }
      }
      if (runner instanceof CodexRunner) {
        if (!force) {
          const cached = getCachedCheck(engine)
          if (cached && (!cached.stale || cached.result.ok)) {
            if (cached.stale) {
              // SWR：已有可用旧缓存时先秒返，后台静默复核并推送 SSE
              void refreshCheck(engine, runner, () => update('agents'))
            }
            return {
              ...cached.result,
              cached: true,
              stale: cached.stale,
              refreshing: cached.stale,
              cachedAt: cached.cachedAt,
            }
          }
        }
        const result = await refreshCheck(engine, runner, () => update('agents'))
        return { ...result, cached: false, stale: false, refreshing: false, cachedAt: Date.now() }
      }
      return { ok: false, detail: '当前执行器不支持 CLI 检测' }
    }
  }
  throw new HttpError(404, '接口不存在')
}
