import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { CodexRunner, EFFORT_MODES, ENGINES } from '../codex.ts'
import type { CodexAccess, CodexEffort, DshAuthMode, Engine, WorkbuddyAuthMode, WorkbuddyRegion } from '../codex.ts'
import { validateHeartbeatUrl } from '../heartbeat.ts'
import { configFromEnv, parseWhitelist } from '../main.ts'
import { HttpError, check, oneOf } from './http.ts'
import type { Body } from './http.ts'

export function readEnv(path: string) {
  if (!existsSync(path)) return { ...process.env }
  return { ...process.env, ...parseEnv(readFileSync(path, 'utf8')) }
}

function formatEnvValue(val: string) {
  if (!val) return ''
  if (val.includes('#') || /^\s|\s$/.test(val) || /^['"`]/.test(val)) {
    // 单引号与反引号在 Node util.parseEnv 中均按字面量解析，不会把 Windows 路径里的 \n 转成换行
    if (!val.includes("'")) return `'${val}'`
    if (!val.includes('`')) return `\`${val}\``
    if (!val.includes('"') && !val.includes('\\')) return `"${val}"`
    throw new HttpError(400, '配置值含冲突引号与反斜杠组合，无法安全写入 .env')
  }
  return val
}

function renameWithRetry(from: string, to: string) {
  const waitBuf = new Int32Array(new SharedArrayBuffer(4))
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      renameSync(from, to)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (attempt === 4 || (code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES')) throw err
      Atomics.wait(waitBuf, 0, 0, 25 * (attempt + 1))
    }
  }
}

function saveEnv(path: string, updates: Record<string, string>) {
  const source = existsSync(path) ? readFileSync(path, 'utf8') : ''
  const newline = source.includes('\r\n') ? '\r\n' : '\n'
  const pending = new Map(Object.entries(updates))
  const lines = source.split(/\r?\n/).flatMap(line => {
    const key = line.match(/^\s*(?:export\s+)?(\w+)\s*=/)?.[1]
    if (!key || !Object.hasOwn(updates, key)) return [line]
    if (!pending.delete(key)) return []
    return [key + '=' + formatEnvValue(updates[key])]
  })
  for (const [key, value] of pending) lines.push(key + '=' + formatEnvValue(value))
  const temp = path + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temp, lines.join(newline).trimEnd() + newline, { flag: 'wx', mode: 0o600 })
    renameWithRetry(temp, path)
  } finally {
    try { rmSync(temp, { force: true, maxRetries: 3, retryDelay: 30 }) } catch {}
  }
}

function credentials(value: unknown) {
  check(typeof value === 'string' && !/[\s#'"`\x00-\x1f]/.test(value.trim()) && !/[\r\n]/.test(value), '配置含非法字符')
  return value.trim()
}

const ACCESS_MODES = ['read', 'edit', 'full'] as const
const WB_AUTH_MODES = ['auto', 'cli', 'apikey'] as const
const WB_REGIONS = ['cn', 'global'] as const
const DSH_AUTH_MODES = ['auto', 'account', 'apikey'] as const
const GROUP_LISTEN_MODES = ['smart', 'mention_only'] as const

export function settings(env: NodeJS.ProcessEnv, allowedDomains?: readonly string[]) {
  const { runner, whitelist } = configFromEnv(env, allowedDomains)
  const rawAccess = env.CODEX_SANDBOX
  const codexAccess: CodexAccess = rawAccess === 'edit' || rawAccess === 'full' ? rawAccess : 'read'
  const rawEffort = env.CODEX_EFFORT
  const codexEffort: CodexEffort = EFFORT_MODES.find(mode => mode === rawEffort) ?? 'low'
  const codexCwd = (env.CODEX_CWD || '').trim()
  const codexUseUserConfig = env.CODEX_USE_USER_CONFIG === '1' || env.CODEX_USE_USER_CONFIG === 'true'
  const feishuEngine: Engine = ENGINES.find(e => e === env.FEISHU_ENGINE) ?? 'default'
  const staffEngine = ENGINES.find(e => e === env.STAFF_ENGINE)
  const staffEffort: CodexEffort = EFFORT_MODES.find(mode => mode === env.STAFF_EFFORT) ?? 'medium'
  const rawStaffTimeout = Number(env.STAFF_TIMEOUT_MS || 90000)
  const staffTimeoutMs = Number.isInteger(rawStaffTimeout) && rawStaffTimeout >= 15000 && rawStaffTimeout <= 300000
    ? rawStaffTimeout : 90000
  const financeOpenId = (env.FINANCE_OPEN_ID || '').trim()
  const financeName = (env.FINANCE_NAME || '').trim()
  let heartbeatUrl = ''
  try { heartbeatUrl = validateHeartbeatUrl(env.HEARTBEAT_URL || '') } catch { heartbeatUrl = '' }
  const rawHbInterval = Number(env.HEARTBEAT_INTERVAL_SEC || 60)
  const heartbeatIntervalSec = Number.isInteger(rawHbInterval) && rawHbInterval >= 30 && rawHbInterval <= 600
    ? rawHbInterval : 60
  const feishuDomain: 'feishu' | 'lark' = env.FEISHU_DOMAIN === 'lark' ? 'lark' : 'feishu'
  const workbuddyAuthMode: WorkbuddyAuthMode = WB_AUTH_MODES.find(m => m === env.KAIRO_WORKBUDDY_AUTH_MODE) ?? 'auto'
  const workbuddyRegion: WorkbuddyRegion = WB_REGIONS.find(r => r === env.KAIRO_WORKBUDDY_REGION) ?? 'cn'
  const dshAuthMode: DshAuthMode = DSH_AUTH_MODES.find(m => m === env.KAIRO_DSH_AUTH_MODE) ?? 'auto'
  const feishuGroupMode: 'smart' | 'mention_only' = env.FEISHU_GROUP_MODE === 'mention_only' ? 'mention_only' : 'smart'
  const wecomBotId = (env.WECOM_BOT_ID || '').trim()
  const wecomBotSecret = (env.WECOM_BOT_SECRET || '').trim()
  const wecomEngine: Engine = ENGINES.find(e => e === env.WECOM_ENGINE) ?? 'default'
  const wecomGroupMode: 'smart' | 'mention_only' = env.WECOM_GROUP_MODE === 'mention_only' ? 'mention_only' : 'smart'
  const wecomEnabled = env.WECOM_ENABLED === '1' || env.WECOM_ENABLED === 'true'
  return {
    appId: env.FEISHU_APP_ID || '', appSecret: env.FEISHU_APP_SECRET || '', feishuDomain,
    bossOpenId: env.BOSS_OPEN_ID || '', whitelist, runner,
    codexAccess, codexEffort, codexCwd, codexUseUserConfig, feishuEngine, staffEngine, staffEffort, staffTimeoutMs,
    financeOpenId, financeName, heartbeatUrl, heartbeatIntervalSec,
    workbuddyKey: env.KAIRO_WORKBUDDY_API_KEY || env.CODEBUDDY_API_KEY,
    workbuddyModel: env.KAIRO_WORKBUDDY_MODEL, workbuddyBin: env.KAIRO_WORKBUDDY_BIN,
    workbuddyAuthMode, workbuddyRegion,
    dshKey: env.KAIRO_DSH_API_KEY || env.DEEPSEEK_API_KEY,
    dshModel: env.KAIRO_DSH_MODEL, dshBin: env.KAIRO_DSH_BIN, dshAuthMode,
    codexBin: env.CODEX_BIN, codexModel: env.CODEX_MODEL, agyModel: env.KAIRO_AGY_MODEL, agyBin: env.KAIRO_AGY_BIN,
    codexTimeoutMs: Number(env.CODEX_TIMEOUT_MS || 120000),
    codexTimeoutFromEnv: true,
    mcpSecret: (env.KAIRO_MCP_SECRET || '').trim(),
    feishuGroupMode,
    wecomBotId, wecomBotSecret, wecomEngine, wecomGroupMode, wecomEnabled,
  }
}

export function updateSettings(path: string, current: ReturnType<typeof settings>, body: Body, allowedDomains?: readonly string[]) {
  const next = { ...current }
  const updates: Record<string, string> = {}
  if ('appId' in body) updates.FEISHU_APP_ID = next.appId = credentials(body.appId)
  if ('feishuDomain' in body) {
    next.feishuDomain = oneOf(body.feishuDomain, ['feishu', 'lark'] as const)
    updates.FEISHU_DOMAIN = next.feishuDomain
  }
  if ('bossOpenId' in body) updates.BOSS_OPEN_ID = next.bossOpenId = credentials(body.bossOpenId)
  if ('appSecret' in body) {
    const secret = credentials(body.appSecret)
    if (secret) updates.FEISHU_APP_SECRET = next.appSecret = secret
  }
  if ('codexAccess' in body) {
    next.codexAccess = oneOf(body.codexAccess, ACCESS_MODES)
    updates.CODEX_SANDBOX = next.codexAccess
  }
  if ('codexEffort' in body) {
    next.codexEffort = oneOf(body.codexEffort, EFFORT_MODES)
    updates.CODEX_EFFORT = next.codexEffort
  }
  if ('codexCwd' in body) {
    check(typeof body.codexCwd === 'string' && !/[\r\n\x00-\x1f]/.test(body.codexCwd), '工作目录路径无效')
    const dir = body.codexCwd.trim()
    if (dir) check(existsSync(dir) && lstatSync(dir).isDirectory(), '工作目录不存在，请填写有效的本机文件夹路径')
    next.codexCwd = dir
    updates.CODEX_CWD = dir
  }
  if ('codexUseUserConfig' in body) {
    check(typeof body.codexUseUserConfig === 'boolean', '配置开关应为布尔值')
    next.codexUseUserConfig = body.codexUseUserConfig
    updates.CODEX_USE_USER_CONFIG = body.codexUseUserConfig ? '1' : '0'
  }
  if ('staffEngine' in body) {
    next.staffEngine = body.staffEngine === '' ? undefined : oneOf(body.staffEngine, ENGINES)
    updates.STAFF_ENGINE = next.staffEngine ?? ''
  }
  if ('staffEffort' in body) {
    next.staffEffort = oneOf(body.staffEffort, EFFORT_MODES)
    updates.STAFF_EFFORT = next.staffEffort
  }
  if ('staffTimeoutMs' in body) {
    check(
      typeof body.staffTimeoutMs === 'number' &&
      Number.isInteger(body.staffTimeoutMs) &&
      body.staffTimeoutMs >= 15000 &&
      body.staffTimeoutMs <= 300000,
      '员工秘书超时需为 15000 至 300000 毫秒的整数',
    )
    next.staffTimeoutMs = body.staffTimeoutMs
    updates.STAFF_TIMEOUT_MS = String(body.staffTimeoutMs)
  }
  if ('feishuEngine' in body) {
    next.feishuEngine = oneOf(body.feishuEngine, ENGINES)
    updates.FEISHU_ENGINE = next.feishuEngine
  }
  if ('feishuGroupMode' in body) {
    next.feishuGroupMode = oneOf(body.feishuGroupMode, GROUP_LISTEN_MODES)
    updates.FEISHU_GROUP_MODE = next.feishuGroupMode
  }
  if ('wecomBotId' in body) {
    next.wecomBotId = credentials(body.wecomBotId)
    updates.WECOM_BOT_ID = next.wecomBotId
  }
  if ('wecomBotSecret' in body) {
    const secret = credentials(body.wecomBotSecret)
    if (secret) updates.WECOM_BOT_SECRET = next.wecomBotSecret = secret
  }
  if ('wecomEngine' in body) {
    next.wecomEngine = oneOf(body.wecomEngine, ENGINES)
    updates.WECOM_ENGINE = next.wecomEngine
  }
  if ('wecomGroupMode' in body) {
    next.wecomGroupMode = oneOf(body.wecomGroupMode, GROUP_LISTEN_MODES)
    updates.WECOM_GROUP_MODE = next.wecomGroupMode
  }
  if ('wecomEnabled' in body) {
    check(typeof body.wecomEnabled === 'boolean', '企业微信开关应为布尔值')
    next.wecomEnabled = body.wecomEnabled
    updates.WECOM_ENABLED = body.wecomEnabled ? '1' : '0'
  }
  if ('cardNotifyChannel' in body && body.cardNotifyChannel !== 'feishu') {
    throw new HttpError(400, '微信仅用于私聊对话，审批与决策卡仅通过飞书通知')
  }
  if ('financeOpenId' in body) {
    const id = credentials(body.financeOpenId)
    check(!id || /^ou_[\w-]+$/.test(id), '财务飞书 Open ID 需以 ou_ 开头（或留空）')
    updates.FINANCE_OPEN_ID = next.financeOpenId = id
  }
  if ('financeName' in body) {
    check(typeof body.financeName === 'string' && !/[\r\n\x00-\x1f]/.test(body.financeName), '财务称呼无效')
    const name = body.financeName.trim().slice(0, 40)
    updates.FINANCE_NAME = next.financeName = name
  }
  if ('heartbeatUrl' in body) {
    check(typeof body.heartbeatUrl === 'string', '外部心跳地址必须为字符串')
    let validated: string
    try { validated = validateHeartbeatUrl(body.heartbeatUrl) }
    catch (err) { throw new HttpError(400, err instanceof Error ? err.message : '外部心跳地址无效') }
    updates.HEARTBEAT_URL = next.heartbeatUrl = validated
  }
  if ('heartbeatIntervalSec' in body) {
    check(
      typeof body.heartbeatIntervalSec === 'number' &&
      Number.isInteger(body.heartbeatIntervalSec) &&
      body.heartbeatIntervalSec >= 30 &&
      body.heartbeatIntervalSec <= 600,
      '心跳间隔需为 30 至 600 秒的整数',
    )
    next.heartbeatIntervalSec = body.heartbeatIntervalSec
    updates.HEARTBEAT_INTERVAL_SEC = String(body.heartbeatIntervalSec)
  }
  const cleanModel = (v: string) => {
    check(!/[\r\n\x00-\x1f]/.test(v) && v.length <= 120, '模型名称含非法字符')
    return v.trim()
  }
  if (typeof body.codexModel === 'string') updates.CODEX_MODEL = next.codexModel = cleanModel(body.codexModel)
  if (typeof body.agyModel === 'string') updates.KAIRO_AGY_MODEL = next.agyModel = cleanModel(body.agyModel)
  if (typeof body.workbuddyModel === 'string') updates.KAIRO_WORKBUDDY_MODEL = next.workbuddyModel = cleanModel(body.workbuddyModel)
  if (typeof body.dshModel === 'string') updates.KAIRO_DSH_MODEL = next.dshModel = cleanModel(body.dshModel)
  if ('workbuddyKey' in body) {
    const key = credentials(body.workbuddyKey)
    check(key.length <= 4096, '密钥过长')
    updates.KAIRO_WORKBUDDY_API_KEY = key
    next.workbuddyKey = key || readEnv(path).CODEBUDDY_API_KEY
  }
  if ('workbuddyAuthMode' in body) {
    next.workbuddyAuthMode = oneOf(body.workbuddyAuthMode, WB_AUTH_MODES)
    updates.KAIRO_WORKBUDDY_AUTH_MODE = next.workbuddyAuthMode
  }
  if ('dshKey' in body) {
    const key = credentials(body.dshKey)
    check(key.length <= 4096, '密钥过长')
    updates.KAIRO_DSH_API_KEY = key
    next.dshKey = key || readEnv(path).DEEPSEEK_API_KEY
  }
  if ('dshAuthMode' in body) {
    next.dshAuthMode = oneOf(body.dshAuthMode, DSH_AUTH_MODES)
    updates.KAIRO_DSH_AUTH_MODE = next.dshAuthMode
  }
  if (
    'workbuddyKey' in body || 'workbuddyModel' in body || 'workbuddyAuthMode' in body ||
    'dshKey' in body || 'dshModel' in body || 'dshAuthMode' in body ||
    'codexUseUserConfig' in body || 'codexModel' in body || 'agyModel' in body
  ) {
    next.runner = new CodexRunner({
      workbuddyKey: next.workbuddyKey, workbuddyModel: next.workbuddyModel, workbuddyBin: next.workbuddyBin,
      workbuddyAuthMode: next.workbuddyAuthMode, workbuddyRegion: next.workbuddyRegion,
      dshKey: next.dshKey, dshModel: next.dshModel, dshBin: next.dshBin, dshAuthMode: next.dshAuthMode,
      bin: next.codexBin, model: next.codexModel, agyModel: next.agyModel, agyBin: next.agyBin,
      timeoutMs: next.codexTimeoutMs, timeoutFromEnv: next.codexTimeoutFromEnv,
      useUserConfig: next.codexUseUserConfig,
    })
  }
  if ('whitelist' in body) {
    check(Array.isArray(body.whitelist), '白名单应为数组')
    const json = JSON.stringify(body.whitelist).replaceAll('#', '\\u0023')
    try { next.whitelist = parseWhitelist(json, allowedDomains) }
    catch { throw new HttpError(400, '请检查白名单中的 openId 和 allowedDomains') }
    updates.STAFF_WHITELIST_JSON = json
  }
  if (Object.keys(updates).length) saveEnv(path, updates)
  return next
}


export type Settings = ReturnType<typeof settings>
