import { createHash } from 'node:crypto'
import { CodexRunner, discoverModels, ENGINES } from '../codex.ts'
import type { AgentCheckResult, AgentRunner, Engine } from '../codex.ts'
import { Store } from '../store.ts'
import type { Settings } from './env-settings.ts'

export type DiscoveredModels = Awaited<ReturnType<typeof discoverModels>>
export type { AgentCheckResult }

export interface CachedModelsEntry {
  models: DiscoveredModels
  cachedAt: number
  stale: boolean
}

export interface CachedCheckEntry {
  result: AgentCheckResult
  cachedAt: number
  stale: boolean
}

export interface AgentSummaryItem {
  status: 'ok' | 'fail' | 'unknown'
  account?: string
  detail: string
  checkedAt?: number
  stale: boolean
  modelCount: number
  selectedModel: string
  source?: string
  cliPath?: string
  cliVersion?: string
  authMode?: string
  effectiveAuthMode?: string
  region?: string
  canInteractiveLogin?: boolean
  hasApiKey?: boolean
  nodeCompatible?: boolean
  nodeVersion?: string
  requiredNode?: string
}

export function createModelCache(store: Store, readConfig: () => Settings) {
  const modelIds = {
    workbuddyModel: new Set<string>(),
    dshModel: new Set<string>(),
    codexModel: new Set<string>(),
    agyModel: new Set<string>(),
  }
  const MODELS_CACHE_TTL_MS = 24 * 60 * 60_000
  const AGENT_CHECK_CACHE_TTL_MS = 30 * 60_000
  const AGENT_CHECK_FAIL_TTL_MS = 60_000
  const modelsInFlight = new Map<Engine, Promise<DiscoveredModels>>()
  const checksInFlight = new Map<Engine, Promise<AgentCheckResult>>()
  const engineEpochs: Record<Engine, number> = { default: 0, agy: 0, workbuddy: 0, dsh: 0 }
  const modelKeyFor = (engine: Engine) =>
    engine === 'workbuddy' ? 'workbuddyModel' as const
      : engine === 'dsh' ? 'dshModel' as const
        : engine === 'agy' ? 'agyModel' as const
          : 'codexModel' as const
  const keyHash = (value?: string) =>
    value ? createHash('sha256').update(value).digest('hex').slice(0, 12) : '0'
  // 模型发现缓存指纹不含所选模型（切换模型不影响模型列表），且不做同步注册表/磁盘探测避免阻塞 /api/state。
  const engineModelsFingerprint = (engine: Engine) => {
    const cfg = readConfig()
    if (engine === 'default') return `${process.env.CODEX_HOME || ''}|${cfg.codexBin || ''}`
    if (engine === 'agy') return `${cfg.agyBin || ''}`
    if (engine === 'workbuddy') {
      return `${cfg.workbuddyBin || ''}|${cfg.workbuddyAuthMode}|${cfg.workbuddyRegion}|${cfg.workbuddyKey ? '1' : '0'}`
    }
    return `${cfg.dshBin || ''}|${cfg.dshAuthMode}|${cfg.dshKey ? '1' : '0'}`
  }
  // 检测与真实验证缓存指纹包含所选模型与密钥哈希前缀，确保改模型或换密钥后旧验证立即失效。
  const engineBinFingerprint = (engine: Engine) => {
    const cfg = readConfig()
    if (engine === 'default') return `${process.env.CODEX_HOME || ''}|${cfg.codexBin || ''}`
    if (engine === 'agy') return `${cfg.agyBin || ''}`
    if (engine === 'workbuddy') {
      return `${cfg.workbuddyBin || ''}|${cfg.workbuddyAuthMode}|${cfg.workbuddyRegion}|${cfg.workbuddyModel || ''}|${keyHash(cfg.workbuddyKey)}`
    }
    return `${cfg.dshBin || ''}|${cfg.dshAuthMode}|${cfg.dshModel || ''}|${keyHash(cfg.dshKey)}`
  }

  function getEngineEpoch(engine: Engine) {
    return engineEpochs[engine]
  }

  function invalidateEngine(engine: Engine, opts?: { clearModels?: boolean }) {
    engineEpochs[engine] += 1
    checksInFlight.delete(engine)
    if (opts?.clearModels) modelsInFlight.delete(engine)
    try {
      store.setMeta('agent_check_cache:' + engine, '')
      store.setMeta('agent_verify_cache:' + engine, '')
      if (opts?.clearModels) store.setMeta('models_cache:' + engine, '')
    } catch {}
  }

  function getCachedModels(engine: Engine): CachedModelsEntry | undefined {
    try {
      const raw = store.getMeta('models_cache:' + engine)
      if (!raw) return undefined
      const parsed = JSON.parse(raw) as { bin?: string, models?: DiscoveredModels, cachedAt?: number }
      if (parsed.bin !== engineModelsFingerprint(engine) || !Array.isArray(parsed.models) || !parsed.models.length || typeof parsed.cachedAt !== 'number') {
        return undefined
      }
      modelIds[modelKeyFor(engine)] = new Set(parsed.models.map(item => item.id))
      return {
        models: parsed.models,
        cachedAt: parsed.cachedAt,
        stale: Date.now() - parsed.cachedAt >= MODELS_CACHE_TTL_MS,
      }
    } catch {
      return undefined
    }
  }

  type StoredCheck = { bin?: string, result?: AgentCheckResult, cachedAt?: number, startedAt?: number }
  type StoredVerify = { bin?: string, cliPath?: string, result?: AgentCheckResult, cachedAt?: number }

  function readPassiveCheck(engine: Engine, fp: string): (StoredCheck & { result: AgentCheckResult, cachedAt: number }) | undefined {
    try {
      const raw = store.getMeta('agent_check_cache:' + engine)
      if (!raw) return undefined
      const parsed = JSON.parse(raw) as StoredCheck
      if (parsed.bin !== fp || !parsed.result || typeof parsed.cachedAt !== 'number') return undefined
      return { ...parsed, result: parsed.result, cachedAt: parsed.cachedAt }
    } catch {
      return undefined
    }
  }

  function readVerifyCheck(engine: Engine, fp: string): (StoredVerify & { result: AgentCheckResult, cachedAt: number }) | undefined {
    try {
      const raw = store.getMeta('agent_verify_cache:' + engine)
      if (!raw) return undefined
      const parsed = JSON.parse(raw) as StoredVerify
      if (parsed.bin !== fp || !parsed.result || typeof parsed.cachedAt !== 'number') return undefined
      return { ...parsed, result: parsed.result, cachedAt: parsed.cachedAt }
    } catch {
      return undefined
    }
  }

  function getVerifiedCheck(engine: Engine): CachedCheckEntry | undefined {
    const fp = engineBinFingerprint(engine)
    const verified = readVerifyCheck(engine, fp)
    if (!verified) return undefined
    const passive = readPassiveCheck(engine, fp)
    const passiveStarted = passive?.startedAt ?? passive?.cachedAt ?? 0
    if (passive && passiveStarted > verified.cachedAt && (passive.result.cliPath || '') !== (verified.cliPath || '')) {
      return undefined
    }
    const ttl = verified.result.ok ? AGENT_CHECK_CACHE_TTL_MS : AGENT_CHECK_FAIL_TTL_MS
    return {
      result: verified.result,
      cachedAt: verified.cachedAt,
      stale: Date.now() - verified.cachedAt >= ttl,
    }
  }

  function recordVerify(engine: Engine, expectedFp: string, expectedEpoch: number, result: AgentCheckResult): boolean {
    if (engineBinFingerprint(engine) !== expectedFp || engineEpochs[engine] !== expectedEpoch) {
      return false
    }
    const now = Date.now()
    try {
      store.setMeta('agent_verify_cache:' + engine, JSON.stringify({
        bin: expectedFp,
        cliPath: result.cliPath || '',
        result,
        cachedAt: now,
      }))
    } catch {}
    return true
  }

  function getCachedCheck(engine: Engine): CachedCheckEntry | undefined {
    const fp = engineBinFingerprint(engine)
    const passive = readPassiveCheck(engine, fp)
    const verified = readVerifyCheck(engine, fp)
    if (verified) {
      const passiveStarted = passive?.startedAt ?? passive?.cachedAt ?? 0
      const cliChanged = Boolean(passive && passiveStarted > verified.cachedAt && (passive.result.cliPath || '') !== (verified.cliPath || ''))
      if (!cliChanged) {
        const merged: AgentCheckResult = passive && passiveStarted > verified.cachedAt
          ? {
              ...verified.result,
              source: passive.result.source ?? verified.result.source,
              cliPath: passive.result.cliPath ?? verified.result.cliPath,
              cliVersion: passive.result.cliVersion ?? verified.result.cliVersion,
              canInteractiveLogin: passive.result.canInteractiveLogin ?? verified.result.canInteractiveLogin,
              nodeCompatible: passive.result.nodeCompatible ?? verified.result.nodeCompatible,
              nodeVersion: passive.result.nodeVersion ?? verified.result.nodeVersion,
              requiredNode: passive.result.requiredNode ?? verified.result.requiredNode,
            }
          : verified.result
        const ttl = merged.ok ? AGENT_CHECK_CACHE_TTL_MS : AGENT_CHECK_FAIL_TTL_MS
        return {
          result: merged,
          cachedAt: verified.cachedAt,
          stale: Date.now() - verified.cachedAt >= ttl,
        }
      }
    }
    if (!passive) return undefined
    const ttl = passive.result.ok ? AGENT_CHECK_CACHE_TTL_MS : AGENT_CHECK_FAIL_TTL_MS
    return {
      result: passive.result,
      cachedAt: passive.cachedAt,
      stale: Date.now() - passive.cachedAt >= ttl,
    }
  }

  function refreshModels(engine: Engine, onUpdated?: () => void): Promise<DiscoveredModels> {
    let job = modelsInFlight.get(engine)
    if (!job) {
      const cfg = readConfig()
      const fp = engineModelsFingerprint(engine)
      const epoch = engineEpochs[engine]
      job = discoverModels(engine, cfg.agyBin, cfg.workbuddyBin, cfg.dshBin, {
        workbuddyKey: cfg.workbuddyKey,
        workbuddyAuthMode: cfg.workbuddyAuthMode,
        dshKey: cfg.dshKey,
        dshAuthMode: cfg.dshAuthMode,
      })
        .catch(() => [])
        .then(models => {
          if (engineEpochs[engine] !== epoch || engineModelsFingerprint(engine) !== fp) return models
          modelIds[modelKeyFor(engine)] = new Set(models.map(item => item.id))
          if (models.length > 0) {
            try { store.setMeta('models_cache:' + engine, JSON.stringify({ bin: fp, models, cachedAt: Date.now() })) } catch {}
            onUpdated?.()
          }
          return models
        })
        .finally(() => { if (modelsInFlight.get(engine) === job) modelsInFlight.delete(engine) })
      modelsInFlight.set(engine, job)
    }
    return job
  }

  function refreshCheck(engine: Engine, runner: CodexRunner, onUpdated?: () => void): Promise<AgentCheckResult> {
    let job = checksInFlight.get(engine)
    if (!job) {
      const fp = engineBinFingerprint(engine)
      const epoch = engineEpochs[engine]
      const startedAt = Date.now()
      job = runner.check(engine)
        .catch((): AgentCheckResult => ({ ok: false, detail: '本机 CLI 检测失败' }))
        .then(result => {
          if (engineEpochs[engine] !== epoch || engineBinFingerprint(engine) !== fp) return result
          const verified = readVerifyCheck(engine, fp)
          if (verified && startedAt > verified.cachedAt && (result.cliPath || '') !== (verified.cliPath || '')) {
            try { store.setMeta('agent_verify_cache:' + engine, '') } catch {}
          }
          try {
            store.setMeta('agent_check_cache:' + engine, JSON.stringify({ bin: fp, result, cachedAt: Date.now(), startedAt }))
          } catch {}
          onUpdated?.()
          return getCachedCheck(engine)?.result ?? result
        })
        .finally(() => { if (checksInFlight.get(engine) === job) checksInFlight.delete(engine) })
      checksInFlight.set(engine, job)
    }
    return job
  }

  function getAgentsSummary(cfg: Settings): Record<Engine, AgentSummaryItem> {
    const out = {} as Record<Engine, AgentSummaryItem>
    for (const eng of ENGINES) {
      const cachedCheck = getCachedCheck(eng)
      const cachedModels = getCachedModels(eng)
      const key = modelKeyFor(eng)
      const res = cachedCheck?.result
      const status: 'ok' | 'fail' | 'unknown' = !res
        ? 'unknown'
        : res.account === 'unknown'
          ? 'unknown'
          : res.ok
            ? 'ok'
            : 'fail'
      out[eng] = {
        status,
        ...(res?.account ? { account: res.account } : {}),
        detail: res?.detail || '',
        ...(cachedCheck?.cachedAt ? { checkedAt: cachedCheck.cachedAt } : {}),
        stale: cachedCheck ? cachedCheck.stale : true,
        modelCount: cachedModels?.models.length ?? 0,
        selectedModel: cfg[key] || '',
        ...(res?.source ? { source: res.source } : {}),
        ...(res?.cliPath ? { cliPath: res.cliPath } : {}),
        ...(res?.cliVersion ? { cliVersion: res.cliVersion } : {}),
        ...(res?.authMode ? { authMode: res.authMode } : {}),
        ...(res?.effectiveAuthMode ? { effectiveAuthMode: res.effectiveAuthMode } : {}),
        ...(res?.region ? { region: res.region } : {}),
        ...(res?.canInteractiveLogin !== undefined ? { canInteractiveLogin: res.canInteractiveLogin } : {}),
        ...(res?.hasApiKey !== undefined ? { hasApiKey: res.hasApiKey } : {}),
        ...(res?.nodeCompatible !== undefined ? { nodeCompatible: res.nodeCompatible } : {}),
        ...(res?.nodeVersion ? { nodeVersion: res.nodeVersion } : {}),
        ...(res?.requiredNode ? { requiredNode: res.requiredNode } : {}),
      }
    }
    return out
  }

  // 启动后延迟 3 秒在后台串行低优先级预热（绝不弹登录框，且仅在真实 CodexRunner 下运行，避免测试拉起外部 CLI）
  function startPrewarm(getRunner: () => AgentRunner, onUpdated?: () => void, delayMs = 3_000): () => void {
    let cancelled = false
    const timer = setTimeout(() => {
      if (cancelled) return
      const runner = getRunner()
      if (!(runner instanceof CodexRunner)) return
      void (async () => {
        for (const eng of ENGINES) {
          if (cancelled) return
          const curCheck = getCachedCheck(eng)
          let checkOk = Boolean(curCheck?.result.ok)
          if (!curCheck || curCheck.stale) {
            const res = await refreshCheck(eng, runner, onUpdated).catch(() => ({ ok: false, detail: '' }))
            checkOk = res.ok
          }
          if (cancelled) return
          const curModels = getCachedModels(eng)
          if ((!curModels || curModels.stale) && (eng === 'default' || checkOk)) {
            await refreshModels(eng, onUpdated).catch(() => [])
          }
        }
      })()
    }, delayMs)
    timer.unref()
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }

  // 启动时从 SQLite runtime_meta 预热已缓存模型 ID，保证重启后无需等待 CLI 即可秒选已缓存模型
  for (const eng of ENGINES) {
    getCachedModels(eng)
  }

  return {
    modelIds,
    MODELS_CACHE_TTL_MS,
    AGENT_CHECK_CACHE_TTL_MS,
    AGENT_CHECK_FAIL_TTL_MS,
    modelsInFlight,
    checksInFlight,
    modelKeyFor,
    engineModelsFingerprint,
    engineBinFingerprint,
    getEngineEpoch,
    invalidateEngine,
    getCachedModels,
    getCachedCheck,
    getVerifiedCheck,
    recordVerify,
    refreshModels,
    refreshCheck,
    getAgentsSummary,
    startPrewarm,
    agySigningIn: false,
  }
}
