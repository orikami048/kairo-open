import { ExtensionCatalog } from './extensions/catalog.ts'
import { loadBossSkills } from './extensions/boss-skills.ts'
import { loadFeishuMcpPlugin } from './extensions/feishu-mcp-loader.ts'
import { ExtensionHost } from './extensions/host.ts'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ENGINES, resolveTimeoutPolicy } from './codex.ts'
import type { AgentRunner, AgentTurnRequest, Engine } from './codex.ts'
import { HealthRegistry, SleepWakeWatcher } from './health.ts'
import { readFeishuApprovalCapability, writeFeishuApprovalCapability } from './feishu-approval.ts'
import { ExternalHeartbeat, maskHeartbeatUrl } from './heartbeat.ts'
import { ISSUE_TYPES, InvalidKnowledgePath, PROTECTED_KNOWLEDGE_SCOPES, knowledgeIndex, listBusinessDomains } from './knowledge.ts'
import { BossAgentApp } from './main.ts'
import type { OfflineRecoveryReport } from './recovery.ts'
import { RunnerPool } from './runner-pool.ts'
import { DEFAULT_STAFF_SECRETARY_YAML, ensureDefaultStaffSecretaryYaml, loadStaffSecretaryPrompt } from './staff-secretary-prompt.ts'
import { staffMediaDir } from './staff-media.ts'
import { isPlaceholderStaffName, LOCAL_BOSS_ID, Store } from './store.ts'
import { ScheduleError, Schedules } from './schedules.ts'
import { manageSchedule, runSchedule } from './schedule-agent.ts'
import { WORKSPACE_MCP_READONLY_TOOLS, WORKSPACE_MCP_READONLY_TOOL_NAMES, WORKSPACE_MCP_TOOLS, WORKSPACE_MCP_TOOL_NAMES, parseWorkspaceMcpCall } from './workspace-mcp.ts'
import { privateTurn } from './memory.ts'
import { McpAuthManager } from './mcp/auth.ts'
import { handleKairoMcpHttp } from './mcp/server.ts'
import type { KairoMcpDeps } from './mcp/server.ts'
import { acquireInstanceLock, appendCrashLog, InstanceAlreadyRunningError, matchesShutdownToken, RESTART_EXIT_CODE } from './supervisor.ts'
import type { InstanceLock } from './supervisor.ts'
import { WeixinChannel, WeixinError } from './weixin.ts'
import { WeComChannel } from './wecom.ts'
import type { Conversation } from './store.ts'
import { HttpError, check, bodyOf, servePublic } from './web/http.ts'
import type { Transport, Body } from './web/http.ts'
import type { RouteContext, WebOptions } from './web/route-context.ts'
import { readEnv, settings, updateSettings } from './web/env-settings.ts'
import { buildFinanceCsv } from './web/finance-csv.ts'
import { createCodeVersionMonitor } from './web/code-version.ts'
import { createModelCache } from './web/model-cache.ts'
import { createFeishuLifecycle } from './web/feishu-lifecycle.ts'
import { inspectFeishuPermissions } from './web/feishu-permissions.ts'
import { FeishuQuickSetup } from './web/feishu-setup.ts'
import { createChannelTransport } from './web/channel-transport.ts'
import { dispatch } from './web/router.ts'
import { extensionRoutes } from './web/routes/extensions.ts'
import { OfficialCatalog } from './official-catalog.ts'
import { LicenseManager, resolveLicenseConfigFromEnv } from './license.ts'
import { resolveAppDir, resolveAppRoot, resolveDataDir } from './paths.ts'
import { AutoUpdater } from './updater.ts'
import { SpecialistRegistry, resolveSpecialistsDir } from './specialists/registry.ts'
import { SpecialistDeskManager } from './specialists/desk.ts'
import { SpecialistOnboardingManager } from './specialists/onboarding.ts'
import { verifySpecialistOfficialSources } from './specialists/cn-law-sources.ts'
import { OFFICE_MCP_META, createOfficeMcpServer, resolveOfficeCliStatus } from './specialists/office-bridge.ts'

export type { WebOptions } from './web/route-context.ts'

const BAD_BROWSER_PORTS = new Set([1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080])

function readAppVersion(appDir: string): string {
  for (const candidate of [join(appDir, 'package.json'), new URL('../package.json', import.meta.url)]) {
    try {
      const pkg = JSON.parse(readFileSync(candidate, 'utf8')) as { version?: unknown }
      if (typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim()
    } catch {}
  }
  return '0.1.0'
}

export async function createWebServer(options: WebOptions = {}) {
  const base = resolveDataDir(options.baseDir ?? options.store?.baseDir)
  const appDir = resolveAppDir(options.appDir ?? (process.env.KAIRO_APP_DIR?.trim() ? undefined : (options.baseDir ?? options.store?.baseDir)))
  const appRoot = resolveAppRoot(options.appRoot)
  const envPath = join(base, '.env')
  const env = readEnv(envPath)
  const serverMeta: RouteContext['serverMeta'] = {
    version: readAppVersion(appDir),
    bootId: randomUUID().slice(0, 12),
    startedAt: Date.now(),
    supervised: process.env.KAIRO_SUPERVISED === '1',
    hostMode: process.env.KAIRO_HOST_MODE === 'tray' ? 'tray' : 'console',
  }
  let config = settings(env, listBusinessDomains(base))
  const host = options.host ?? '127.0.0.1'
  let port = options.port ?? Number(process.env.PORT || env.PORT || 3188)
  check(host === '127.0.0.1' || host === 'localhost', '仅支持本机监听')
  check(Number.isInteger(port) && port >= 0 && port <= 65535, '端口无效')
  const dbPath = join(base, 'data', 'boss-agent.db')
  const store = options.store ?? new Store(dbPath, base)
  const mcpAuth = new McpAuthManager(store.db)
  ensureDefaultStaffSecretaryYaml(base)
  const bossSkills = await loadBossSkills(store, config, options.skillFetch)
  const plugin = await loadFeishuMcpPlugin(appDir)
  const connection = {
    http: options.skillFetch,
    getAccount: () => {
      const { appId, appSecret, bossOpenId, feishuDomain } = config
      return { appId, appSecret, bossOpenId, feishuDomain }
    },
  }
  const extensions = new ExtensionHost(
    new ExtensionCatalog(store, options.extensionPaths, { defaultBossCollaboration: !options.extensionPaths }),
    update,
    () => config.bossOpenId || LOCAL_BOSS_ID,
    plugin ? { plugin, ...connection } : undefined,
  )
  extensions.registerScopedBuiltinMcp({
    id: OFFICE_MCP_META.id,
    name: OFFICE_MCP_META.name,
    source: OFFICE_MCP_META.source,
    detail: OFFICE_MCP_META.detail,
    version: OFFICE_MCP_META.version,
    readOnlyTools: OFFICE_MCP_META.readOnlyTools,
    createServer: ({ signal }) => createOfficeMcpServer({
      appDir,
      baseDir: base,
      explicitBin: options.officeCliBin,
      signal,
    }),
  })
  const specialists = new SpecialistRegistry(base, resolveSpecialistsDir(appDir))
  const models = createModelCache(store, () => config)
  const codeVersion = createCodeVersionMonitor(appDir)
  const shutdownToken = options.shutdownToken ?? process.env.KAIRO_SHUTDOWN_TOKEN ?? ''
  let shutdownRequested = false
  let restarting = false
  const pendingUpgrade = options.pendingUpgrade ?? (process.env.KAIRO_PENDING_UPGRADE === '1')
  const readyNonce = (options.readyNonce ?? process.env.KAIRO_READY_NONCE ?? '').trim()
  const promoteSecret = (options.promoteSecret ?? process.env.KAIRO_PROMOTE_SECRET ?? '').trim()
  let promoted = !pendingUpgrade
  let sideEffectsStarted = false
  let autoConnectRequested = false
  let lifecycleGen = 0
  let configRevision = 1
  let lifecycleChain: Promise<void> = Promise.resolve()
  let promoteInFlight: Promise<{ ok: boolean, promoted: boolean }> | undefined
  let closing: Promise<void> | undefined
  let ticking = false
  let stopPrewarm: () => void = () => {}
  const health = new HealthRegistry()
  const externalHeartbeat = new ExternalHeartbeat({
    store,
    fetchImpl: options.heartbeatFetch,
  })
  const license = new LicenseManager({
    dataDir: base,
    config: options.licenseConfig ?? resolveLicenseConfigFromEnv(env),
    fetchImpl: options.licenseFetch,
    machineHash: options.machineHash,
    deviceName: options.deviceName,
    metaGet: key => store.getMeta(key),
    metaSet: (key, val) => store.setMeta(key, val),
    onChange: () => update('license'),
    onRevoked: () => {
      void suspendSideEffects()
      update('license')
    },
  })
  const officialCatalog = new OfficialCatalog({
    store, host: extensions, connection, bundled: plugin, currentVersion: serverMeta.version,
    serverUrl: (options.catalogServerUrl?.trim() || license.getServerUrl() || env.KAIRO_CATALOG_URL?.trim() ||
      'https://kairo.orikami.win').replace(/\/+$/, ''),
    publicKeys: options.catalogPublicKeys ?? license.getReleasePublicKeys(),
    fetchImpl: options.catalogFetch,
  })
  await officialCatalog.restoreFeishuMcp()
  const updater = new AutoUpdater({
    appRoot,
    appDir,
    dataDir: base,
    currentVersion: serverMeta.version,
    license,
    fetchImpl: options.licenseFetch,
    onStateChange: () => update('app-update'),
  })
  // 全局有界 AI 调度池（并发上限 2、同会话/同目录写锁互斥、按引擎独立熔断，读写分级超时，跨配置热更新仍共享全局预算）
  const runnerPool = new RunnerPool({
    getRunner: () => options.runner ?? config.runner,
    maxGlobal: 2,
    maxWrite: 1,
    maxSchedule: 1,
    maxUrgent: 1,
    defaultTimeoutPolicy: access => resolveTimeoutPolicy({
      access,
      runnerTimeoutMs: config.codexTimeoutMs,
      timeoutFromEnv: config.codexTimeoutFromEnv,
    }),
  })
  const specialistDesk = new SpecialistDeskManager({
    store,
    registry: specialists,
    extensions,
    runner: { run: req => runnerPool.run(req) },
    getOwner: () => config.bossOpenId || LOCAL_BOSS_ID,
    getAccountId: () => config.appId || 'local',
    getEngineConfig: engine => ({
      model: engine === 'default' ? config.codexModel : engine === 'agy' ? config.agyModel : engine === 'workbuddy' ? config.workbuddyModel : config.dshModel,
      effort: engine === 'default' ? config.codexEffort : undefined,
      cwd: engine === 'default' ? (config.codexCwd || undefined) : undefined,
      timeoutMs: engine === 'default' ? config.codexTimeoutMs : 120_000,
    }),
    update,
    onProgress: (conversationId, thinking) => {
      broadcast('event: specialist-thinking\ndata: ' + JSON.stringify({ conversationId, thinking, ts: Date.now() }) + '\n\n')
    },
  })
  const specialistOnboarding = new SpecialistOnboardingManager({
    registry: specialists,
    runner: { run: req => runnerPool.run(req) },
    baseDir: base,
    getOwner: () => config.bossOpenId || LOCAL_BOSS_ID,
    getAccountId: () => config.appId || 'local',
    getEngineConfig: engine => ({
      effort: engine === 'default' ? config.codexEffort : undefined,
      cwd: engine === 'default' ? (config.codexCwd || undefined) : undefined,
      timeoutMs: engine === 'default' ? config.codexTimeoutMs : 120_000,
    }),
    verifyOfficialSources: options.verifyOfficialSources ?? verifySpecialistOfficialSources,
    update,
  })
  const getOfficeCliStatus = () => resolveOfficeCliStatus({
    appDir,
    baseDir: base,
    explicitBin: options.officeCliBin,
  })
  const schedules = new Schedules(store.db, Date.now, {
    onceMaxLateMs: 30 * 60_000,
    recurringMaxLateMs: 2 * 60 * 60_000,
  })
  const scheduleTurns = new Map<string, NonNullable<AgentTurnRequest['scheduleRpc']>>()
  const scheduleRunner: AgentRunner = {
    async run(req) {
      if (!req.scheduleRpc) return runnerPool.run(req)
      const token = randomUUID()
      const url = 'http://' + host + ':' + address.port + '/mcp/turn'
      scheduleTurns.set(token, req.scheduleRpc)
      try { return await runnerPool.run({...req, scheduleMcp: {url, token}}) }
      finally { scheduleTurns.delete(token) }
    },
  }
  const schedulesChanged = () => update('schedules')
  const clients = new Set<ServerResponse>()
  function broadcast(data: string) {
    for (const res of clients) {
      if (!res.write(data)) res.destroy() // 慢客户端交给 EventSource 自动重连
    }
  }
  function getActiveSecrets() {
    return [...new Set([
      config.appSecret,
      config.heartbeatUrl,
      config.workbuddyKey,
      config.dshKey,
      config.mcpSecret,
      config.wecomBotSecret,
      process.env.KAIRO_MCP_SECRET?.trim() || '',
      shutdownToken.trim(),
    ].filter((s): s is string => typeof s === 'string' && s.length > 0))].sort((a, b) => b.length - a.length)
  }
  function stringifyRedacted(value: unknown, shouldRedact: boolean, activeSecrets = shouldRedact ? getActiveSecrets() : []) {
    return JSON.stringify(value, shouldRedact && activeSecrets.length > 0
      ? (_, v) => {
          if (typeof v !== 'string') return v
          let out = v
          for (const secret of activeSecrets) out = out.replaceAll(secret, '***')
          return out
        }
      : undefined)
  }
  function update(reason: string) {
    broadcast('event: update\ndata: ' + JSON.stringify({ reason, ts: Date.now() }) + '\n\n')
  }

  // 在切换老板身份时隔离尚未结束的旧会话，避免把回复发给新账号。
  const running = new Set<Promise<void>>()
  function track(job: Promise<void>) {
    running.add(job)
    return job.finally(() => running.delete(job))
  }
  let weixin!: WeixinChannel

  const link = createFeishuLifecycle({
    store, health, options, update, broadcast, deliveryError, track, forCard,
    get config() { return config }, get app() { return runtime.app }, get closing() { return !!closing },
  })
  const feishuSetup = new FeishuQuickSetup({
    fetchImpl: options.feishuSetupFetch ?? options.feishuFetch,
    minPollIntervalMs: options.feishuSetupPollMs,
    slowDownStepMs: options.feishuSetupPollMs !== undefined ? Math.min(5000, options.feishuSetupPollMs * 2) : undefined,
    getConfigRevision: () => configRevision,
    hasExistingBot: () => Boolean(config.appId && config.appSecret),
    onUpdate: () => update('feishu'),
    onCommit: async ({ appId, appSecret, bossOpenId, domain }, { expectedConfigRevision, signal }) => {
      if (closing || !license.isLicensed()) {
        throw new Error('当前服务不可用或授权已失效，已取消绑定')
      }
      if (expectedConfigRevision !== configRevision) {
        throw new Error('扫码期间本机飞书配置已变化，为避免覆盖已取消本次绑定')
      }
      const switchingApp = Boolean(config.appId && config.appId !== appId)
      const patch: Body = {
        appId,
        appSecret,
        feishuDomain: domain,
      }
      if (bossOpenId) {
        patch.bossOpenId = bossOpenId
      } else if (switchingApp) {
        // 更换为全新应用但未返回 open_id 时，禁止继承旧应用的 bossOpenId（不同应用 open_id 不互通）
        patch.bossOpenId = ''
      }
      if (switchingApp) {
        // 更换应用后，旧应用的财务 open_id 也不再适用于新应用
        patch.financeOpenId = ''
      }
      const next = updateSettings(envPath, config, patch, listBusinessDomains(base))
      link.clearPendingBoss()
      apply(next)
      const effectiveBossId = next.bossOpenId
      const needWhoami = !effectiveBossId
      let connected = false
      let connectErr = ''
      try {
        await link.start(needWhoami)
        connected = true
      } catch (err) {
        connectErr = err instanceof Error ? err.message : '自动建立飞书长连接失败'
      }
      const permissions = await inspectFeishuPermissions(
        { appId, appSecret, domain },
        options.feishuFetch ?? options.skillFetch,
        signal,
      ).catch(() => undefined)
      if (permissions?.ok) {
        const approvalItem = permissions.items.find(i => i.id === 'approval')
        if (approvalItem) {
          writeFeishuApprovalCapability((k, v, ts) => store.setMeta(k, v, ts), appId || 'feishu', {
            state: approvalItem.granted ? 'available' : 'permission_missing',
            checkedAt: permissions.checkedAt,
            ...(approvalItem.granted ? {} : { errorCode: 99991672, reason: '飞书应用未开通「审批」权限（approval:approval）' }),
          })
        }
      }
      update('feishu')
      if (!connected) {
        throw new Error(`已自动保存应用凭证（${appId}），但连接飞书长连接失败：${connectErr}`)
      }
      if (needWhoami) {
        return {
          status: 'awaiting_boss',
          detail: '机器人已创建并进入身份确认模式！请立刻用飞书私聊该机器人发任意一句话，系统会自动填入你的老板 Open ID，确认后保存即可连接。',
          permissions,
        }
      }
      return {
        status: 'connected',
        detail: '飞书机器人已绑定并连接成功！现在就能在飞书里和机器人对话。如需让员工也汇报，请在飞书开放平台把「可用范围」设为全员。',
        permissions,
      }
    },
  })
  function makeApp(conversation?: Conversation) {
    const owner = config.bossOpenId || LOCAL_BOSS_ID
    const identity = {
      bossOpenId: owner,
      feishuGroupMode: config.feishuGroupMode,
      bossSkills,
      saveSkill: (input: { name: string, trigger: string, body: string }) => {
        const saved = extensions.catalog.upsertMySkill(owner, { ...input, origin: 'chat' })
        update('extensions')
        return saved
      },
      conversation,
      matchesSchedule: (text: string) => schedules.list(owner).some(job => text.includes(job.title)),
      manageSchedules: (text: string) => manageSchedule(text, schedules, owner, scheduleRunner, base, schedulesChanged),
      workspaceMcp: true,
      getKnownSecrets: () => [
        config.appSecret,
        config.heartbeatUrl,
        config.workbuddyKey,
        config.dshKey,
        config.mcpSecret,
        process.env.KAIRO_MCP_SECRET?.trim() || '',
        shutdownToken.trim(),
      ].filter((s): s is string => typeof s === 'string' && s.length > 0),
      whitelist: config.whitelist,
      codexAccess: config.codexAccess,
      codexEffort: config.codexEffort,
      codexCwd: config.codexCwd,
      feishuEngine: config.feishuEngine,
      staffEngine: config.staffEngine,
      staffEffort: config.staffEffort,
      staffTimeoutMs: config.staffTimeoutMs,
      financeOpenId: config.financeOpenId,
      financeName: config.financeName,
      appAccountId: config.appId || 'feishu',
      get approvalLinkBase() { return `http://${host}:${port}/#decisions` },
    }
    const transport = createChannelTransport({
      identity, store, health, link, options, deliveryError,
      get config() { return config },
    })
    const workspaceRunner: AgentRunner = {
      async run(req) {
        if (!req.workspaceRpc || req.skipExtensions) return runnerPool.run(req)
        const engine = req.engine ?? 'default'
        if (engine === 'default') {
          const token = randomUUID()
          const url = 'http://' + host + ':' + address.port + '/mcp/turn'
          scheduleTurns.set(token, req.workspaceRpc)
          try {
            return await runnerPool.run({
              ...req,
              scheduleMcp: { url, token, enabledTools: WORKSPACE_MCP_TOOL_NAMES, required: false },
            })
          } finally {
            scheduleTurns.delete(token)
          }
        }
        const rpc = req.workspaceRpc
        const readOnlyEngine = engine === 'workbuddy' || engine === 'dsh'
        const allowedTools = readOnlyEngine ? WORKSPACE_MCP_READONLY_TOOLS : WORKSPACE_MCP_TOOLS
        const manifest = allowedTools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))
        const bridgeGuide = [
          '如需调用上述 Kairo 工作区 MCP 工具，请只输出一行 JSON：{"kairoWorkspaceMcp":{"name":"工具名","arguments":{}}}，每次只调用一个。',
          'Kairo 会执行工具并将结果放入 contextData.kairoWorkspaceResults；拿到结果后再继续或给老板最终回复。无需操作业务线/知识库时直接正常回复即可。',
        ].join('\n')
        const exchanges: unknown[] = []
        const baseCtx = typeof req.contextData === 'object' && req.contextData !== null
          ? req.contextData as Record<string, unknown> : {}
        const stepPolicy = resolveTimeoutPolicy({
          access: 'read',
          explicitRequestTimeoutMs: req.timeoutMs,
          explicitMaxWallMs: req.maxWallMs,
          runnerTimeoutMs: config.codexTimeoutMs,
          timeoutFromEnv: config.codexTimeoutFromEnv,
        })
        const turnDeadline = Date.now() + stepPolicy.maxWallMs
        for (let step = 0; step < 5; step++) {
          const remainingWall = turnDeadline - Date.now()
          if (remainingWall <= 500) {
            return { ok: false, text: '', error: '执行超时', failureKind: 'wall_timeout' }
          }
          const result = await runnerPool.run({
            ...req,
            maxWallMs: Math.min(stepPolicy.maxWallMs, remainingWall),
            prompt: req.prompt + '\n' + bridgeGuide,
            contextData: { ...baseCtx, kairoWorkspaceTools: manifest, kairoWorkspaceResults: [...exchanges] },
          })
          if (!result.ok) {
            return exchanges.length
              ? { ok: false, text: '', error: '工作区 MCP 操作后模型未完成最终回复，请查看知识库或业务线列表核对结果。' }
              : result
          }
          const call = parseWorkspaceMcpCall(result.text)
          if (!call) return result
          if (exchanges.length >= 4) {
            return { ok: false, text: '', error: '本轮工作区 MCP 工具调用次数已达上限，请分步操作。' }
          }
          if (readOnlyEngine && !WORKSPACE_MCP_READONLY_TOOL_NAMES.has(call.name)) {
            exchanges.push({
              name: call.name,
              arguments: call.arguments,
              isError: true,
              result: JSON.stringify({ error: '当前助手为只读模式，已拦截修改或删除工作区操作。' }),
            })
            continue
          }
          const reply = rpc({
            jsonrpc: '2.0',
            id: step + 1,
            method: 'tools/call',
            params: { name: call.name, arguments: call.arguments },
          })
          const payload = reply && typeof reply.result === 'object' && reply.result !== null
            ? reply.result as { isError?: boolean, content?: Array<{ text?: string }> }
            : { isError: true, content: [{ text: JSON.stringify(reply?.error ?? { error: 'MCP 调用失败' }) }] }
          const text = payload.content?.map(c => c.text ?? '').join('\n') ?? ''
          exchanges.push({ name: call.name, arguments: call.arguments, isError: !!payload.isError, result: text.slice(0, 12000) })
        }
        return { ok: false, text: '', error: '本轮工作区 MCP 工具调用次数已达上限。' }
      },
    }
    const runner: AgentRunner = {
      run: req => extensions.run(owner, conversation, req, workspaceRunner),
    }
    let createdApp: BossAgentApp
    const onAppChange = (reason: string) => {
      // 高频思考/进度帧走轻量定向 SSE 事件，避免前端每秒触发全量 /api/state 重刷
      if (reason === 'thinking') {
        broadcast('event: thinking\ndata: ' + JSON.stringify({
          conversationId: conversation?.id ?? '',
          thinking: createdApp.getThinkingState(),
          ts: Date.now(),
        }) + '\n\n')
        return
      }
      update(reason)
    }
    createdApp = new BossAgentApp(store, runner, transport, identity, onAppChange)
    return { identity, app: createdApp }
  }
  function deliveryError(detail?: string) {
    const text = detail || '飞书同步失败，请查看本地记录。'
    store.addChatMessage({ channel: 'feishu', sender: 'system', text }, config.bossOpenId || LOCAL_BOSS_ID)
    update('delivery-error')
  }
  let runtime = makeApp()
  function makeWeixin() {
    return new WeixinChannel({
      store,
      owner: runtime.identity.bossOpenId,
      api: options.weixinApi,
      runner: { run: req => runnerPool.run(req) },
      config: engine => ({
        model: engine === 'default' ? config.codexModel : engine === 'agy' ? config.agyModel : engine === 'workbuddy' ? config.workbuddyModel : config.dshModel,
        effort: engine === 'default' ? config.codexEffort : undefined,
        timeoutMs: engine === 'default' ? config.codexTimeoutMs : 120_000,
      }),
      update: () => update('weixin'),
    })
  }
  weixin = makeWeixin()
  const wecom = new WeComChannel({
    baseDir: base,
    runner: { run: req => runnerPool.run(req) },
    getEngineConfig: engine => ({
      model: engine === 'default' ? config.codexModel : engine === 'agy' ? config.agyModel : engine === 'workbuddy' ? config.workbuddyModel : config.dshModel,
      effort: engine === 'default'
        ? (config.codexEffort === 'low' || config.codexEffort === 'medium' || config.codexEffort === 'high' ? config.codexEffort : 'high')
        : undefined,
      cwd: engine === 'default' ? (config.codexCwd || undefined) : undefined,
      timeoutMs: engine === 'default' ? config.codexTimeoutMs : 120_000,
    }),
    update: () => { if (!closing) update('wecom') },
  })
  wecom.configure({
    botId: config.wecomBotId,
    secret: config.wecomBotSecret,
    engine: config.wecomEngine,
    groupMode: config.wecomGroupMode,
  })
  const conversations = new Map<string,ReturnType<typeof makeApp>>()
  function desk(c: Conversation) {
    const item = conversations.get(c.id) ?? makeApp(c)
    conversations.set(c.id,item)
    return item.app
  }
  function forCard(id: string) {
    const c = store.cardConversation(runtime.identity.bossOpenId,id)
    return c ? desk(c) : runtime.app
  }
  function syncWhitelistNames(list: typeof config.whitelist) {
    for (const staff of list) {
      if (staff.openId && staff.name && staff.name.trim() && staff.name.trim() !== staff.openId) {
        const src = isPlaceholderStaffName(staff.name, staff.openId) ? 'placeholder' : 'alias'
        try { store.setPersonName(staff.openId, staff.name, src) } catch {}
      }
    }
  }
  syncWhitelistNames(config.whitelist)
  function apply(next: typeof config) {
    configRevision++
    const ownerChanged = next.bossOpenId !== config.bossOpenId
    const appChanged = (next.appId || 'feishu') !== (config.appId || 'feishu')
    const domainChanged = next.feishuDomain !== config.feishuDomain
    const changed = ownerChanged || appChanged
    const hbChanged = next.heartbeatUrl !== config.heartbeatUrl || next.heartbeatIntervalSec !== config.heartbeatIntervalSec
    if (changed || domainChanged || next.appSecret !== config.appSecret) {
      extensions.revoke()
      link.stop()
      bossSkills.reset(next)
    }
    config = next
    syncWhitelistNames(next.whitelist)
    if (hbChanged) externalHeartbeat.configure(next.heartbeatUrl, next.heartbeatIntervalSec)
    if (changed) {
      extensions.cancel()
      specialistDesk.cancelAll()
      specialistOnboarding.cancelAll()
      for (const item of conversations.values()) {
        item.identity.financeOpenId = ''
        item.app.dispose()
        void track(item.app.waitForIdle()).catch(()=>{})
      }
      conversations.clear()
      runtime.identity.financeOpenId = ''
      runtime.app.dispose()
      void track(runtime.app.waitForIdle()).catch(() => console.error('旧会话处理失败'))
      runtime = makeApp()
      if (ownerChanged) {
        void track(weixin.close()).catch(() => {})
        weixin = makeWeixin()
        weixin.restore()
      }
    }
    for (const {identity} of [runtime, ...conversations.values()]) {
      identity.whitelist = next.whitelist
      identity.feishuGroupMode = next.feishuGroupMode
      identity.codexAccess = next.codexAccess
      identity.codexEffort = next.codexEffort
      identity.codexCwd = next.codexCwd
      identity.feishuEngine = next.feishuEngine
      identity.staffEngine = next.staffEngine
      identity.staffEffort = next.staffEffort
      identity.staffTimeoutMs = next.staffTimeoutMs
      identity.financeOpenId = next.financeOpenId
      identity.financeName = next.financeName
    }
    update('config')
  }

  const recovery: { report: OfflineRecoveryReport | null } = { report: null }
  function currentHealth() {
    health.updateWeixin(weixin.healthSnapshot())
    return {
      ...health.snapshot(store.db, options.store ? undefined : dbPath),
      aiPool: runnerPool.snapshot(),
      externalHeartbeat: externalHeartbeat.status(),
    }
  }
  function state() {
    if (license.isEnforced() && !license.isLicensed()) {
      return {
        locked: true,
        server: {
          ...serverMeta,
          canRestart: Boolean(serverMeta.supervised || options.onRestart),
          ...codeVersion.snapshot(),
        },
        license: license.publicStatus(),
        update: updater.snapshot(),
      }
    }
    const { appId, appSecret, feishuDomain, bossOpenId, whitelist, codexAccess, codexEffort, codexCwd, codexUseUserConfig, feishuEngine, staffEngine, staffEffort, staffTimeoutMs, financeOpenId, financeName, heartbeatUrl, heartbeatIntervalSec } = config
    const secretary = loadStaffSecretaryPrompt(store.baseDir)
    const stateWarnings: string[] = []
    const safeSection = <T>(label: string, fn: () => T, fallback: T): T => {
      try { return fn() } catch {
        stateWarnings.push(`${label}读取异常，已自动降级显示`)
        return fallback
      }
    }
    return {
      locked: false,
      license: license.publicStatus(),
      update: updater.snapshot(),
      configRevision,
      ...(stateWarnings.length ? { stateWarnings } : {}),
      server: {
        ...serverMeta,
        canRestart: Boolean(serverMeta.supervised || options.onRestart),
        ...codeVersion.snapshot(),
      },
      agentsSummary: models.getAgentsSummary(config),
      feishu: link.feishu, feishuSetup: feishuSetup.view(), financeBind: link.activeFinanceBind(), weixin: { status: weixin.statusName() },
      health: currentHealth(),
      mcpApprovals: extensions.approvals(runtime.identity.bossOpenId),
      bossSkills: bossSkills.list(),
      bossCollaboration: safeSection('老板基础协同技能', () => extensions.catalog.getBossCollaboration(runtime.identity.bossOpenId), null),
      specialists: safeSection('专业助手列表', () => specialists.list(runtime.identity.bossOpenId, config.appId || 'local', id => store.countSpecialistConversations(runtime.identity.bossOpenId, id, config.appId || 'local')), []),
      thinking: runtime.app.getThinkingState(), memoryVersion: 1, scheduleVersion: 1, conversationVersion: 1,
      grill: safeSection('深度访谈状态', () => runtime.app.getInterviewState(), null),
      config: {
        appId, hasAppSecret: !!appSecret, feishuDomain,
        bossOpenId: link.pendingBossId ?? bossOpenId,
        confirmedBossOpenId: bossOpenId,
        pendingBossOpenId: link.pendingBossId ?? '',
        whitelist, codexAccess, codexEffort, codexCwd, codexUseUserConfig, feishuEngine, staffEngine, staffEffort, staffTimeoutMs,
        financeOpenId, financeName,
        hasHeartbeatUrl: !!heartbeatUrl, heartbeatTarget: maskHeartbeatUrl(heartbeatUrl), heartbeatIntervalSec,
        workbuddyAuthMode: config.workbuddyAuthMode,
        hasWorkbuddyKey: !!config.workbuddyKey,
        dshAuthMode: config.dshAuthMode,
        hasDshKey: !!config.dshKey,
      },
      staffSecretaryPrompt: {
        prompt: secretary.prompt,
        isCustom: secretary.isCustom,
        format: secretary.format,
        revision: secretary.revision,
        ...(secretary.warning ? { warning: secretary.warning } : {}),
        defaultPrompt: DEFAULT_STAFF_SECRETARY_YAML.trim(),
      },
      counts: store.briefingCounts(), tasks: store.listTasks(), cards: store.listCards(50, runtime.identity.bossOpenId),
      dispatches: safeSection('协同进度', () => runtime.app.dispatch.listActive(20), []),
      dispatchSummary: safeSection('协同汇总', () => runtime.app.dispatch.activeSummary(), { activeCount: 0, blockedCount: 0, byEmployee: {}, signature: '' }),
      staffMessageSeq: store.staffMessageSeq(),
      staffProcessing: runtime.app.getProcessingStaffIds(),
      financeApprovals: store.listFinanceApprovals(runtime.identity.bossOpenId),
      financeSummary: store.financeSummary(runtime.identity.bossOpenId),
      feishuApprovalCapability: readFeishuApprovalCapability(k => store.getMeta(k), config.appId || 'feishu', feishuDomain),
      outboxSummary: runtime.app.outbox.summary(runtime.identity.bossOpenId),
      inboxSummary: runtime.app.inbox.summary(runtime.identity.bossOpenId),
      recoveryReport: recovery.report,
      messages: store.listChatMessages(80, runtime.identity.bossOpenId), tags: store.listTagsWithAging(),
      automations: store.listStaffPreferences(runtime.identity.bossOpenId),
      knowledge: safeSection('知识库目录', () => knowledgeIndex(store.baseDir), {}),
      domains: safeSection('业务线列表', () => listBusinessDomains(store.baseDir), []),
      protectedKnowledgeScopes: PROTECTED_KNOWLEDGE_SCOPES,
      issueTypes: ISSUE_TYPES,
    }
  }

  function close() {
    return closing ??= shutdown()
  }

  async function finishShutdown() {
    await close().catch(err => appendCrashLog(base, '服务停机失败', err))
    if (options.onShutdown) return options.onShutdown()
    // 两个入口都在进程的 exit 事件中释放数据库锁，嵌入使用时不退出调用方进程。
    if (import.meta.main || BUNDLED_ENTRY === 'commercial' ||
        process.argv[1] === fileURLToPath(new URL('./commercial-entry.ts', import.meta.url))) process.exit(0)
  }

  function requestShutdown(token: unknown) {
    if (!shutdownToken.trim()) throw new HttpError(403, '未启用受控停机')
    if (!matchesShutdownToken(shutdownToken, token)) throw new HttpError(403, '停机凭证无效')
    if (!shutdownRequested) {
      shutdownRequested = true
      // 先发回确认，再开始关闭 HTTP 和数据库。
      setTimeout(() => {
        void finishShutdown().catch(err => appendCrashLog(base, '停机回调失败', err))
      }, 80)
    }
    return { ok: true, shuttingDown: true } as const
  }

  async function restart() {
    if (shutdownRequested) throw new HttpError(409, '服务正在关闭')
    if (restarting) {
      return { ok: true, restarting: true, mode: 'supervisor' as const, detail: '正在重启 Kairo 服务，请稍候几秒自动重连…' }
    }
    if (runnerPool.snapshot().activeGlobal > 0) {
      return {
        ok: false,
        restarting: false,
        mode: (serverMeta.supervised || options.onRestart ? 'supervisor' : 'manual') as 'supervisor' | 'manual',
        detail: '当前有 AI 任务正在执行，为避免中断结果请等待几秒完成后再重启。',
      }
    }
    if (options.onRestart) {
      restarting = true
      setImmediate(() => { void Promise.resolve(options.onRestart?.()).catch(() => {}).finally(() => { restarting = false }) })
      return { ok: true, restarting: true, mode: 'supervisor' as const, detail: '正在重启 Kairo 服务，几秒后自动恢复连接…' }
    }
    if (!serverMeta.supervised) {
      return {
        ok: false,
        restarting: false,
        mode: 'manual' as const,
        detail: '当前不是守护模式启动，请在终端按 Ctrl+C 后重新运行 npm run ui，或双击「启动 Kairo.cmd」以启用一键重启。',
      }
    }
    restarting = true
    setImmediate(() => {
      void close().finally(() => { if (!shutdownRequested) process.exit(RESTART_EXIT_CODE) })
    })
    return { ok: true, restarting: true, mode: 'supervisor' as const, detail: '正在重启 Kairo 服务，几秒后自动重连并刷新…' }
  }

  function checkSchedules() {
    if (ticking || !sideEffectsStarted || closing || !promoted || !license.isLicensed()) return
    ticking = true
    const owner = runtime.identity.bossOpenId
    let started = false
    void track(schedules.tick(owner, async job => {
      started = true
      schedulesChanged()
      return runSchedule(job, store, owner, runnerPool)
    })).catch(() => console.error('定时任务调度失败')).finally(() => {
      ticking = false
      if (started) schedulesChanged()
    })
  }

  function runLifecycleSerialized(fn: () => Promise<void>): Promise<void> {
    const next = lifecycleChain.then(fn, fn)
    lifecycleChain = next.catch(() => {})
    return next
  }

  function startSideEffects(): Promise<void> {
    return runLifecycleSerialized(async () => {
      if (sideEffectsStarted || !promoted || !license.isLicensed() || closing) return
      const gen = ++lifecycleGen
      sideEffectsStarted = true
      externalHeartbeat.configure(config.heartbeatUrl, config.heartbeatIntervalSec)
      weixin.restore()
      recovery.report = await runtime.app.recoverOnStartup({
        replayWeixinInbox: item => Promise.resolve(weixin.replayInboxItem(item)),
      }).catch(() => null)
      if (gen !== lifecycleGen || !promoted || !license.isLicensed() || closing) return
      await runtime.app.runDispatchDue().catch(() => {})
      if (gen !== lifecycleGen || !promoted || !license.isLicensed() || closing) return
      checkSchedules()
      stopPrewarm = models.startPrewarm(() => options.runner ?? config.runner, () => update('agents'))
      if (autoConnectRequested && link.hasReadyFeishuConfig() && store.getMeta('feishu_desired') !== '0') {
        void link.start(false, { autoRetry: true }).catch(() => {})
      }
      if (config.wecomEnabled && config.wecomBotId && config.wecomBotSecret) {
        void wecom.start().catch(() => {})
      }
    })
  }

  function suspendSideEffects(): Promise<void> {
    lifecycleGen++
    return runLifecycleSerialized(async () => {
      if (!sideEffectsStarted) return
      sideEffectsStarted = false
      stopPrewarm()
      stopPrewarm = () => {}
      feishuSetup.invalidate()
      link.clearReconnectTimer()
      link.stop()
      externalHeartbeat.stop()
      await weixin.close().catch(() => {})
    })
  }

  async function promote(secret: string) {
    if (!pendingUpgrade) return { ok: true, promoted: true }
    const expected = Buffer.from(promoteSecret, 'utf8')
    const actual = Buffer.from(secret, 'utf8')
    if (!promoteSecret || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      throw new HttpError(403, '晋升凭证无效')
    }
    if (promoted && !promoteInFlight) return { ok: true, promoted: true }
    if (!promoteInFlight) {
      promoteInFlight = (async () => {
        promoted = true
        await startSideEffects()
        update('promoted')
        return { ok: true, promoted: true }
      })().finally(() => {
        promoteInFlight = undefined
      })
    }
    return await promoteInFlight
  }

  function api(method: string, path: string, query: URLSearchParams, body: Body) {
    if (!promoted) {
      const allowedBeforePromote =
        path === '/api/health' ||
        path === '/api/health/ready' ||
        path === '/api/health/live' ||
        path === '/api/system/promote' ||
        path === '/api/system/shutdown' ||
        path === '/api/system/restart'
      if (!allowedBeforePromote) {
        throw new HttpError(503, '正在核验新版本启动状态，请稍候…')
      }
    }
    if (license.isEnforced() && !license.isLicensed()) {
      const allowedWhileLocked =
        path === '/api/state' ||
        path === '/api/health' ||
        path === '/api/health/ready' ||
        path === '/api/health/live' ||
        path.startsWith('/api/license/') ||
        path === '/api/updates/status' ||
        path === '/api/system/restart' ||
        path === '/api/system/shutdown' ||
        path === '/api/system/promote'
      if (!allowedWhileLocked) {
        throw new HttpError(403, '请先激活 Kairo 授权后再使用')
      }
    }
    const ctx: RouteContext = {
      store, config, extensions, bossSkills, specialists, specialistDesk, specialistOnboarding, getOfficeCliStatus,
      mcpAuth, getMcpEndpoint: () => `http://${host}:${address.port}/mcp`,
      wecom,
      app: runtime.app, owner: runtime.identity.bossOpenId, weixin, link, feishuSetup, getConfigRevision: () => configRevision, options, models,
      schedules, schedulesChanged, externalHeartbeat, envPath, desk, forCard, state, currentHealth, apply, update, restart, serverMeta, recovery,
      license, updater, officialCatalog, requestShutdown,
      onLicenseUnlocked: async () => { await startSideEffects() },
      promote,
      getPromotionState: () => ({ promoted, ...(readyNonce ? { readyNonce } : {}) }),
    }
    if (path === '/api/catalog' || path.startsWith('/api/catalog/')) {
      return extensionRoutes(ctx, { method, path, query, body, route: method + ' ' + path })
    }
    return dispatch(ctx, method, path, query, body)
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const { host, origin } = req.headers
    const method = req.method ?? ''
    if (!host || !/^(127\.0\.0\.1|localhost)(:\d{1,5})?$/i.test(host) ||
        (origin !== undefined && origin !== 'http://' + host) || req.headers['sec-fetch-site'] === 'cross-site') {
      throw new HttpError(403, '仅允许本机同源访问')
    }
    const raw = req.url ?? ''
    check(raw.startsWith('/') && !raw.startsWith('//'))
    const split = raw.indexOf('?')
    let path: string
    try { path = decodeURIComponent(split < 0 ? raw : raw.slice(0, split)) }
    catch { throw new HttpError(400, '路径编码错误') }
    if (path === '/mcp' || path === '/mcp/turn') {
      if (!promoted) {
        throw new HttpError(503, '正在核验新版本启动状态，请稍候…')
      }
      if (license.isEnforced() && !license.isLicensed()) {
        throw new HttpError(403, '请先激活 Kairo 授权后再使用 MCP')
      }
      if (method !== 'POST') {
        res.setHeader('Allow','POST')
        throw new HttpError(405, 'MCP 仅接受 POST')
      }
      const token = req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1]
      const isTurnPath = path === '/mcp/turn'
      if (isTurnPath) {
        // 先鉴权再读 body：回合限定令牌仅允许访问 /mcp/turn，严禁跨入口复用绕过 /mcp 鉴权
        const turn = token ? scheduleTurns.get(token) : undefined
        if (!turn) throw new HttpError(403, '任务会话无效或已结束')
        const message = await bodyOf(req)
        const response = turn(message)
        if (!response) { res.writeHead(202); res.end(); return }
        res.end(stringifyRedacted(response, true))
        return
      }
      if (!mcpAuth.isEnabled(k => store.getMeta(k))) {
        throw new HttpError(403, '外部 MCP 接入已关闭，可在「设置 → 远程连接」开启')
      }
      const isLocalSameOrigin = Boolean(host && /^(127\.0\.0\.1|localhost)(:\d{1,5})?$/i.test(host) &&
        (origin === undefined || origin === 'http://' + host) && req.headers['sec-fetch-site'] !== 'cross-site')
      const legacySecret = process.env.KAIRO_MCP_SECRET?.trim() || config.mcpSecret?.trim() || ''
      const auth = mcpAuth.authenticate({ bearerToken: token, legacySecret, isLocalSameOrigin })
      if (!auth.ok) throw new HttpError(auth.status, auth.error)
      const message = await bodyOf(req)
      const redactValue = (value: unknown): unknown => {
        const activeSecrets = getActiveSecrets()
        if (!activeSecrets.length) return value
        return JSON.parse(stringifyRedacted(value, true, activeSecrets))
      }
      const sendMcpChat: KairoMcpDeps['sendChat'] = async ({ conversationId, text, domain, engine }) => {
        const owner = runtime.identity.bossOpenId
        const existing = conversationId ? store.conversation(owner, conversationId) : undefined
        if (conversationId && (!existing || existing.specialistId)) {
          throw new Error('会话不存在或不可通过外部 MCP 访问')
        }
        const resolvedEngine: Engine = existing?.engine
          ?? ((engine && (ENGINES as readonly string[]).includes(engine)) ? engine as Engine : 'default')
        const conv = existing ?? extensions.catalog.createConversation(owner, resolvedEngine, text)
        const resolvedDomain = domain && listBusinessDomains(base).includes(domain) ? domain : undefined
        const safeHistory: Array<{ sender: string, text: string }> = []
        const rawHistory = store.listChatMessages(16, owner, conv.id)
        let skipNextAssistant = false
        for (const msg of rawHistory) {
          if (msg.sender === 'boss' && privateTurn(msg.text)) {
            skipNextAssistant = true
            continue
          }
          if (skipNextAssistant && msg.sender === 'assistant') {
            skipNextAssistant = false
            continue
          }
          skipNextAssistant = false
          if (msg.sender === 'boss' || msg.sender === 'assistant') {
            safeHistory.push({ sender: msg.sender, text: msg.text })
          }
        }
        store.addChatMessage({ channel: 'web', sender: 'boss', text, ...(resolvedDomain ? { domain: resolvedDomain } : {}) }, owner, conv.id)
        update('conversations')
        const result = await runnerPool.run({
          prompt: '你是 Kairo。当前请求来自受限的外部 MCP 通道，仅直接回答问题，不得尝试调用管理权限、派发任务给员工、修改审批或读写敏感配置。',
          contextData: {
            question: text,
            domain: resolvedDomain ?? '综合',
            recentMessages: safeHistory.slice(-10),
          },
          engine: resolvedEngine,
          access: 'read',
          chatOnly: true,
          skipExtensions: true,
          cwd: config.codexCwd || base,
          effort: resolvedEngine === 'default' ? (config.codexEffort ?? 'low') : undefined,
          timeoutMs: resolvedEngine === 'default' ? config.codexTimeoutMs : 120_000,
        })
        if (!result.ok) {
          return { ok: false, conversationId: conv.id, engine: resolvedEngine, status: 'failed', answer: result.error || '执行失败' }
        }
        const answer = result.text.trim()
        store.addChatMessage({ channel: 'web', sender: 'assistant', text: answer, ...(resolvedDomain ? { domain: resolvedDomain } : {}) }, owner, conv.id)
        update('conversations')
        return { ok: true, conversationId: conv.id, engine: resolvedEngine, status: 'completed', answer }
      }
      await handleKairoMcpHttp(req, res, message, auth, {
        auth: mcpAuth,
        store,
        schedules,
        getOwner: () => runtime.identity.bossOpenId,
        getHealth: () => currentHealth(),
        listDispatches: ({ activeOnly, limit }) => activeOnly
          ? runtime.app.dispatch.listActive(limit ?? 50)
          : runtime.app.dispatch.listAll(limit ?? 50),
        getDispatch: id => runtime.app.dispatch.getSnapshot(id, true),
        sendChat: sendMcpChat,
        onScheduleChange: schedulesChanged,
        onWorkspaceChange: update,
        redact: redactValue,
      })
      return
    }
    if (method === 'GET' && !path.startsWith('/api/')) return servePublic(join(appDir, 'public'), path, res)
    const staffMediaMatch = method === 'GET' ? path.match(/^\/api\/staff\/media\/([a-f0-9]{16,64}\.(?:jpg|png|gif|webp|bmp))$/i) : null
    if (staffMediaMatch) {
      if (!promoted) throw new HttpError(503, '正在核验新版本启动状态，请稍候…')
      if (license.isEnforced() && !license.isLicensed()) throw new HttpError(403, '请先激活 Kairo 授权')
      const file = join(staffMediaDir(store.baseDir), staffMediaMatch[1])
      if (!existsSync(file)) throw new HttpError(404, '图片不存在或已过期')
      const ext = staffMediaMatch[1].split('.').pop()?.toLowerCase()
      const mime = ext === 'png' ? 'image/png' : ext === 'gif' ? 'image/gif' : ext === 'webp' ? 'image/webp' : ext === 'bmp' ? 'image/bmp' : 'image/jpeg'
      res.writeHead(200, { 'Content-Type': mime })
      res.end(readFileSync(file))
      return
    }
    if (method === 'GET' && path === '/api/finance/approvals.csv') {
      if (!promoted) throw new HttpError(503, '正在核验新版本启动状态，请稍候…')
      if (license.isEnforced() && !license.isLicensed()) throw new HttpError(403, '请先激活 Kairo 授权')
      const csv = buildFinanceCsv(store.listFinanceApprovals(runtime.identity.bossOpenId, 1000))
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="kairo-finance-approvals.csv"',
      })
      res.end(csv)
      return
    }
    if (method === 'GET' && path === '/api/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Connection': 'keep-alive' })
      res.flushHeaders()
      clients.add(res)
      res.once('close', () => clients.delete(res))
      return
    }
    // 浏览器的无正文控制请求没有 Content-Type，仅接受已验证的同源请求。
    const emptyCommand = (origin || req.headers['sec-fetch-site'] === 'same-origin') &&
      !req.headers['content-type'] && !req.headers['transfer-encoding'] && !Number(req.headers['content-length']) &&
      ((method === 'POST' && /^\/api\/(system\/restart|license\/check|updates\/check|feishu\/(start|stop|whoami|permissions|setup\/(start|cancel)|bind-finance(?:\/cancel)?)|extensions\/(boss-collaboration\/reset|mcp-plugin\/inspect)|connection\/test|cards\/notify\/test|heartbeat\/test|approvals\/feishu\/(?:check|[^/]+\/sync)|finance\/approvals\/[^/]+\/dispatch|outbox\/[^/]+\/(?:retry|resolve)|dispatches\/[^/]+\/(?:cancel|remind)|people\/[^/]+\/refresh-name|recovery\/run|specialists\/[^/]+\/knowledge\/reset)$/.test(path)) ||
       (method === 'DELETE' && (/^\/api\/(tags|schedules)\/[^/]+$/.test(path) || /^\/api\/knowledge\/(?:doc|domains)$/.test(path) || path === '/api/dispatches/aliases' || /^\/api\/mcp\/tokens\/[^/]+$/.test(path) || /^\/api\/specialists\/[^/]+\/(?:knowledge|conversations)\/[^/]+$/.test(path))))
    const isSpecialistUpload = method === 'POST' && (
      /^\/api\/specialists\/[^/]+\/knowledge\/upload$/.test(path) ||
      /^\/api\/specialists\/[^/]+\/conversations(?:\/[^/]+\/chat)?$/.test(path)
    )
    const body = method === 'GET' || emptyCommand ? {} : await bodyOf(req, isSpecialistUpload ? 12 * 1024 * 1024 : 1024 * 1024)
    const query = new URLSearchParams(split < 0 ? '' : raw.slice(split + 1))
    const result = await api(method, path, query, body)
    const activeSecrets = getActiveSecrets()
    const shouldRedact = (path === '/api/state' || path === '/api/memory' || path === '/api/health' || path === '/api/health/ready' || path.startsWith('/api/feishu/setup') || path.startsWith('/api/schedules') || path.startsWith('/api/conversations') || path.startsWith('/api/agents') || path.startsWith('/api/specialists')) && activeSecrets.length > 0
    res.end(stringifyRedacted(result, shouldRedact, activeSecrets))
  }

  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    void handle(req, res).catch(error => {
      req.resume()
      if (res.headersSent || res.destroyed) return res.destroy()
      const problem = error instanceof HttpError ? error
        : error instanceof WeixinError ? new HttpError(400,error.message)
        : error instanceof ScheduleError ? new HttpError(error.message === '任务不存在' ? 404 : 400, error.message)
        : error instanceof InvalidKnowledgePath ? new HttpError(400, error.message)
        : error?.code === 'ENOENT' ? new HttpError(404, '文档不存在') : new HttpError(500, '本地服务处理失败')
      res.statusCode = problem.status
      res.end(JSON.stringify({ ok: false, error: problem.message }))
    })
  })
  try {
    // 直接尝试绑定，不提前探测再释放端口。最后让系统分配一个可用端口（避开浏览器拦截端口）。
    const candidates = options.allowPortFallback ? [...new Set([port, 13188, 0])] : [port]
    for (const candidate of candidates) {
      try {
        for (let tries = 0; tries < 16; tries++) {
          await once(server.listen(candidate, host), 'listening')
          const addr = server.address()
          if (candidate !== 0 || !addr || typeof addr === 'string' || !BAD_BROWSER_PORTS.has(addr.port) || tries === 15) break
          await new Promise<void>(r => server.close(() => r()))
        }
        break
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (!options.allowPortFallback || !candidate || (code !== 'EACCES' && code !== 'EADDRINUSE')) throw error
        console.warn(`端口 ${candidate} ${code === 'EACCES' ? '无权监听' : '已被占用'}，正在尝试其他本机端口。`)
      }
    }
  } catch (error) {
    if (!options.store) store.close()
    throw error
  }
  const bound = server.address()
  if (!bound || typeof bound === 'string') throw new Error('监听地址无效')
  const address = bound
  port = address.port
  // 每 15 秒发送应用层 heartbeat 事件（浏览器 JS 可监听并做 45 秒失活检测，解决合盖唤醒后页面假在线）
  const heartbeat = setInterval(() => {
    broadcast('event: heartbeat\ndata: ' + JSON.stringify({ ts: Date.now() }) + '\n\n')
  }, 15000)
  heartbeat.unref()
  const sleepWatcher = new SleepWakeWatcher({
    intervalMs: 10_000,
    jumpThresholdMs: 30_000,
    onWake(gapMs) {
      health.recordWake()
      broadcast('event: wakeup\ndata: ' + JSON.stringify({ ts: Date.now(), gapMs }) + '\n\n')
      if (license.isEnforced() && license.isLicensed()) {
        void license.checkOnline().catch(() => {})
      }
      if (sideEffectsStarted && link.feishuDesired && link.hasReadyFeishuConfig()) {
        const conn = link.connection as (Transport & { getConnectionStatus?: () => { connected: boolean } }) | undefined
        const wsAlive = conn?.getConnectionStatus ? conn.getConnectionStatus().connected : link.feishu.status === 'connected'
        if (!wsAlive) {
          void link.start(false, { autoRetry: true }).catch(() => {})
        } else {
          void track(runtime.app.drainOutbox({ ignoreSchedule: true }).then(() => {})).catch(() => {})
        }
      }
    },
  })
  sleepWatcher.start()
  const aliveTimer = setInterval(() => {
    try { store.setMeta('last_alive_at', String(Date.now())) } catch {}
  }, 30000)
  aliveTimer.unref()
  const outboxTimer = setInterval(() => {
    if (sideEffectsStarted && link.feishu.status === 'connected') {
      void track(runtime.app.drainOutbox().then(() => {})).catch(() => {})
    }
  }, 10000)
  outboxTimer.unref()
  const dispatchTimer = setInterval(() => {
    if (sideEffectsStarted && link.feishu.status === 'connected') {
      void track(runtime.app.runDispatchDue().then(() => {})).catch(() => {})
    }
  }, 60_000)
  dispatchTimer.unref()
  const scheduleTimer = setInterval(checkSchedules, 5000)
  scheduleTimer.unref()
  const codeVersionTimer = setInterval(() => {
    if (clients.size > 0 && codeVersion.pollChanged()) update('code-change')
  }, 10_000)
  codeVersionTimer.unref()
  // 商业版静默后台授权核验（fail-open，仅认合法签名吊销回执）与自动更新检查
  const initialLicenseCheckTimer = license.isEnforced() && license.getConfig().serverUrl
    ? setTimeout(() => { if (license.isLicensed() && promoted) void license.checkOnline().catch(() => {}) }, 12_000)
    : undefined
  initialLicenseCheckTimer?.unref()
  const initialUpdateCheckTimer = appRoot && license.getConfig().serverUrl
    ? setTimeout(() => { if (license.isLicensed() && promoted) void updater.checkAndStage().catch(() => {}) }, 25_000)
    : undefined
  initialUpdateCheckTimer?.unref()
  const periodicLicenseTimer = license.isEnforced() && license.getConfig().serverUrl
    ? setInterval(() => { if (license.isLicensed() && promoted) void license.checkOnline().catch(() => {}) }, 6 * 60 * 60_000)
    : undefined
  periodicLicenseTimer?.unref()
  const periodicUpdateTimer = appRoot && license.getConfig().serverUrl
    ? setInterval(() => { if (license.isLicensed() && promoted) void updater.checkAndStage().catch(() => {}) }, 6 * 60 * 60_000)
    : undefined
  periodicUpdateTimer?.unref()

  async function shutdown() {
    lifecycleGen++
    if (initialLicenseCheckTimer) clearTimeout(initialLicenseCheckTimer)
    if (initialUpdateCheckTimer) clearTimeout(initialUpdateCheckTimer)
    if (periodicLicenseTimer) clearInterval(periodicLicenseTimer)
    if (periodicUpdateTimer) clearInterval(periodicUpdateTimer)
    stopPrewarm()
    feishuSetup.dispose()
    bossSkills.dispose()
    extensions.cancel(true)
    specialistDesk.cancelAll(true)
    specialistOnboarding.cancelAll(true)
    link.clearReconnectTimer()
    sleepWatcher.stop()
    externalHeartbeat.stop()
    clearInterval(scheduleTimer)
    clearInterval(codeVersionTimer)
    clearInterval(heartbeat)
    clearInterval(aliveTimer)
    clearInterval(outboxTimer)
    clearInterval(dispatchTimer)
    await weixin.close().catch(err => appendCrashLog(base, '停止微信连接失败', err))
    try { wecom.stop() } catch {}
    try { store.setMeta('last_alive_at', String(Date.now())) } catch {}
    const closed = new Promise<void>(done => server.close(() => done()))
    // server.close() 时 SSE 仍是活跃连接，发完最后一帧后立即回收，避免再等一轮 keep-alive。
    for (const client of clients) client.end(() => server.closeIdleConnections())
    await closed
    link.stop()
    await Promise.allSettled([lifecycleChain, ...running, runtime.app.waitForIdle(), specialistDesk.waitForIdle(), specialistOnboarding.waitForIdle(), ...Array.from(conversations.values(),v=>v.app.waitForIdle())])
    if (!options.store) store.close()
  }

  // 启动恢复任务可能耗时，先确保 HTTP 已能安全执行完整的停机流程。
  await startSideEffects()
  return {
    server, store, health, license, updater, get app() { return runtime.app }, port: address.port, url: `http://${host}:${address.port}`,
    autoConnectFeishu: () => {
      autoConnectRequested = true
      if (!sideEffectsStarted) return Promise.resolve()
      if (!link.hasReadyFeishuConfig() || store.getMeta('feishu_desired') === '0') return Promise.resolve()
      return link.start(false, { autoRetry: true }).catch(() => {})
    },
    close,
  }
}

const BUNDLED_ENTRY = (globalThis as Record<string, unknown>).__KAIRO_BUNDLED_ENTRY__
if (import.meta.main && !BUNDLED_ENTRY) {
  const baseDir = resolveDataDir()
  const env = readEnv(join(baseDir, '.env'))
  const configuredPort = Number(process.env.PORT || env.PORT || 3188)
  let lock: InstanceLock | undefined
  try {
    lock = acquireInstanceLock(join(baseDir, 'data', 'boss-agent.db.lock'), { mode: 'web', port: configuredPort })
  } catch (error) {
    console.error(error instanceof InstanceAlreadyRunningError ? error.message : '单实例锁获取失败')
    process.exitCode = 2
  }
  if (lock) {
    const activeLock = lock
    process.on('uncaughtException', err => {
      appendCrashLog(baseDir, 'uncaughtException', err)
      activeLock.release()
      process.exit(1)
    })
    process.on('unhandledRejection', err => {
      appendCrashLog(baseDir, 'unhandledRejection', err)
    })
    process.once('exit', () => activeLock.release())
    createWebServer({ allowPortFallback: true }).then(async web => {
      try { activeLock.setPort(web.port) } catch (error) {
        await web.close()
        throw error
      }
      console.log('Kairo 已启动', web.url)
      await web.autoConnectFeishu()
      const exitGracefully = () => void web.close().finally(() => activeLock.release())
      process.once('SIGINT', exitGracefully)
      process.once('SIGTERM', exitGracefully)
    }).catch(error => {
      activeLock.release()
      appendCrashLog(baseDir, 'createWebServer 启动失败', error)
      console.error(error?.code === 'EADDRINUSE' ? '端口已被占用，请检查现有服务或修改 PORT' : '启动失败，请检查本地配置和目录权限')
      process.exitCode = error?.code === 'EADDRINUSE' ? 2 : 1
    })
  }
}
