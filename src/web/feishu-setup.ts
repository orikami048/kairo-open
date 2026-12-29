import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import qr from 'qrcode-generator'
import type { FeishuPermissionReport } from './feishu-permissions.ts'

export type FeishuDomain = 'feishu' | 'lark'
export type FeishuQuickSetupStatus =
  | 'idle'
  | 'loading'
  | 'waiting'
  | 'pending_confirmation'
  | 'configuring'
  | 'awaiting_boss'
  | 'connected'
  | 'expired'
  | 'error'

export interface FeishuQuickSetupResult {
  appId: string
  appSecret: string
  bossOpenId: string
  domain: FeishuDomain
}

export interface FeishuQuickSetupSnapshot {
  status: FeishuQuickSetupStatus
  sessionId?: string
  qr?: string
  verificationUrl?: string
  userCode?: string
  expiresAt?: number
  appId?: string
  bossOpenId?: string
  domain?: FeishuDomain
  replacesExistingBot?: boolean
  detail?: string
  error?: string
  permissions?: FeishuPermissionReport
  completedAt?: number
}

export interface FeishuQuickSetupOptions {
  fetchImpl?: typeof fetch
  minPollIntervalMs?: number
  slowDownStepMs?: number
  maxSessionMs?: number
  getConfigRevision?: () => number
  hasExistingBot?: () => boolean
  onUpdate: () => void
  onCommit: (
    result: FeishuQuickSetupResult,
    ctx: { sessionId: string, expectedConfigRevision: number, signal: AbortSignal },
  ) => Promise<{
    status: 'connected' | 'awaiting_boss'
    detail: string
    permissions?: FeishuPermissionReport
  }>
}

const ENDPOINTS: Record<FeishuDomain, string> = {
  feishu: 'https://accounts.feishu.cn/oauth/v1/app/registration',
  lark: 'https://accounts.larksuite.com/oauth/v1/app/registration',
}

const ALLOWED_VERIFICATION_HOSTS = new Set([
  'open.feishu.cn',
  'open.larksuite.com',
  'accounts.feishu.cn',
  'accounts.larksuite.com',
])

const ALLOWED_VERIFICATION_PATH_PREFIXES = ['/page/', '/oauth/', '/open-apis/authen/', '/app/']

export const FEISHU_APP_ID_RE = /^cli_[A-Za-z0-9_-]{4,64}$/

export const FEISHU_PERMISSION_TEMPLATES = {
  core: {
    label: '基础通信（必选）',
    description: '收发消息、卡片、图片附件与自动识别员工姓名',
    json: JSON.stringify({
      scopes: {
        tenant: [
          'im:message',
          'im:message:send_as_bot',
          'im:message.p2p_msg:readonly',
          'im:resource',
          'contact:user.base:readonly',
        ],
        user: [],
      },
    }, null, 2),
  },
  docs: {
    label: '云文档、图片与知识库全套（推荐）',
    description: '在基础通信上增加飞书新版文档读写、图片素材上传下载、文件上传、导入导出、知识库与云空间分享',
    json: JSON.stringify({
      scopes: {
        tenant: [
          'im:message',
          'im:message:send_as_bot',
          'im:message.p2p_msg:readonly',
          'im:resource',
          'contact:user.base:readonly',
          'docx:document',
          'docs:document.media:upload',
          'docs:document.media:download',
          'docs:document:import',
          'docs:document:export',
          'docs:document:copy',
          'docs:permission.member',
          'wiki:wiki',
          'drive:drive',
          'drive:file',
          'drive:file:upload',
        ],
        user: [],
      },
    }, null, 2),
  },
  approval: {
    label: '全能办公全套（含图片/表格/评论/日历任务/审批）',
    description: '一步到位开通所有常用办公权限：消息与群聊、通讯录部门、云文档与图片素材、导入导出、多维表格、电子表格、评论、审批、日历与任务',
    json: JSON.stringify({
      scopes: {
        tenant: [
          'im:message',
          'im:message:send_as_bot',
          'im:message.p2p_msg:readonly',
          'im:message.group_at_msg:readonly',
          'im:chat:readonly',
          'im:resource',
          'contact:user.base:readonly',
          'contact:department.base:readonly',
          'docx:document',
          'docs:document.media:upload',
          'docs:document.media:download',
          'docs:document:import',
          'docs:document:export',
          'docs:document:copy',
          'docs:document.comment:read',
          'docs:document.comment:create',
          'docs:document.comment:write_only',
          'docs:permission.member',
          'drive:drive',
          'drive:file',
          'drive:file:upload',
          'wiki:wiki',
          'bitable:app',
          'sheets:spreadsheet',
          'approval:approval',
          'calendar:calendar',
          'task:task:read',
          'task:task:write',
        ],
        user: [],
      },
    }, null, 2),
  },
} as const

export const FEISHU_PERMISSION_JSON_TEMPLATE = FEISHU_PERMISSION_TEMPLATES.docs.json

export function validateFeishuVerificationUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'https:') return null
    if (parsed.username || parsed.password) return null
    if (parsed.port && parsed.port !== '443') return null
    if (!ALLOWED_VERIFICATION_HOSTS.has(parsed.hostname.toLowerCase())) return null
    if (!ALLOWED_VERIFICATION_PATH_PREFIXES.some(prefix => parsed.pathname.startsWith(prefix))) return null
    for (const [k] of parsed.searchParams) {
      if (/secret|token|device_code|password/i.test(k)) return null
    }
    return parsed.toString()
  } catch {
    return null
  }
}

function renderQrDataUrl(content: string): string {
  const code = qr(0, 'M')
  code.addData(content)
  code.make()
  return code.createDataURL(6, 16)
}

function mapRegistrationError(code: string): string {
  switch (code) {
    case 'access_denied':
      return '你在手机端取消了授权，如需接入可重新生成二维码。'
    case 'expired_token':
      return '二维码已过期，点击按钮即可重新生成。'
    case 'invalid_request':
    case 'invalid_grant':
      return '当前扫码会话已失效，请重新生成二维码。'
    case 'temporarily_unavailable':
    case 'server_error':
      return '飞书授权服务暂时繁忙，请稍后重试或改用手动填写。'
    default:
      return '飞书扫码配置未完成，请重新生成二维码或展开下方手动填写。'
  }
}

function redactSecrets(text: string, secrets: string[]): string {
  let out = text
  for (const s of secrets) {
    if (s && s.length >= 4) out = out.replaceAll(s, '***')
  }
  return out
}

interface PendingCandidate {
  sessionId: string
  configRevision: number
  expiresAt: number
  result: FeishuQuickSetupResult
}

export class FeishuQuickSetup {
  private readonly fetchImpl: typeof fetch
  private readonly minPollIntervalMs: number
  private readonly slowDownStepMs: number
  private readonly maxSessionMs: number
  private readonly getConfigRevision: () => number
  private readonly hasExistingBot: () => boolean
  private readonly onUpdate: () => void
  private readonly onCommit: FeishuQuickSetupOptions['onCommit']
  private snapshot: FeishuQuickSetupSnapshot = { status: 'idle' }
  private session: AbortController | undefined
  private pending: PendingCandidate | undefined
  private commitInFlight = false
  private generation = 0
  private disposed = false

  constructor(options: FeishuQuickSetupOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch
    this.minPollIntervalMs = options.minPollIntervalMs ?? 2000
    this.slowDownStepMs = options.slowDownStepMs ?? 5000
    this.maxSessionMs = options.maxSessionMs ?? 15 * 60_000
    this.getConfigRevision = options.getConfigRevision ?? (() => 0)
    this.hasExistingBot = options.hasExistingBot ?? (() => false)
    this.onUpdate = options.onUpdate
    this.onCommit = options.onCommit
  }

  view(): FeishuQuickSetupSnapshot {
    if (this.pending && Date.now() > this.pending.expiresAt && this.snapshot.status === 'pending_confirmation') {
      this.pending = undefined
      this.snapshot = { status: 'expired', detail: '待确认的扫码凭证已超时销毁，请重新扫码。' }
    }
    return { ...this.snapshot }
  }

  private set(next: FeishuQuickSetupSnapshot) {
    this.snapshot = next
    if (!this.disposed) this.onUpdate()
  }

  invalidate(reason?: string) {
    if (this.commitInFlight) return
    if (this.snapshot.status === 'idle') return
    this.generation++
    this.session?.abort()
    this.session = undefined
    this.pending = undefined
    this.set({ status: 'idle', ...(reason ? { detail: reason } : {}) })
  }

  cancel(nextStatus: 'idle' | 'expired' = 'idle', detail?: string): FeishuQuickSetupSnapshot {
    if (this.commitInFlight) {
      throw new Error('正在写入飞书配置并建立连接，请稍候片刻再操作')
    }
    this.generation++
    this.session?.abort()
    this.session = undefined
    this.pending = undefined
    this.set({ status: nextStatus, ...(detail ? { detail } : {}) })
    return this.view()
  }

  dispose() {
    this.disposed = true
    this.generation++
    this.session?.abort()
    this.session = undefined
    this.pending = undefined
  }

  async start(preferredDomain: FeishuDomain = 'feishu'): Promise<FeishuQuickSetupSnapshot> {
    if (this.disposed) throw new Error('服务正在关闭')
    if (this.commitInFlight) throw new Error('正在提交上次飞书配置，请稍候')
    this.generation++
    const gen = this.generation
    const sessionId = randomUUID()
    const configRevision = this.getConfigRevision()
    this.session?.abort()
    this.pending = undefined
    const controller = new AbortController()
    this.session = controller
    const isCurrent = () => !this.disposed && gen === this.generation && !controller.signal.aborted

    this.set({ status: 'loading', sessionId, detail: '正在向飞书申请扫码配置二维码…' })

    const domain: FeishuDomain = preferredDomain === 'lark' ? 'lark' : 'feishu'
    try {
      const beginRes = await this.postRegistration(domain, {
        action: 'begin',
        archetype: 'PersonalAgent',
        auth_method: 'client_secret',
        request_user_info: 'open_id',
      }, controller.signal)

      if (!isCurrent()) return this.view()

      const deviceCode = typeof beginRes.device_code === 'string' ? beginRes.device_code.trim() : ''
      const rawVerificationUrl = typeof beginRes.verification_uri_complete === 'string' && beginRes.verification_uri_complete.trim()
        ? beginRes.verification_uri_complete.trim()
        : typeof beginRes.verification_uri === 'string' ? beginRes.verification_uri.trim() : ''
      const verificationUrl = rawVerificationUrl ? validateFeishuVerificationUrl(rawVerificationUrl) : null
      const userCode = typeof beginRes.user_code === 'string' ? beginRes.user_code.trim().slice(0, 32) : ''
      const rawExpireSec = Number(beginRes.expires_in ?? beginRes.expire_in ?? 600)
      const sessionMs = Math.min(
        this.maxSessionMs,
        Math.max(60_000, Number.isFinite(rawExpireSec) && rawExpireSec > 0 ? rawExpireSec * 1000 : 600_000),
      )
      const rawIntervalSec = Number(beginRes.interval ?? 5)
      const baseIntervalMs = Math.max(
        this.minPollIntervalMs,
        Number.isFinite(rawIntervalSec) && rawIntervalSec > 0 ? rawIntervalSec * 1000 : 5000,
      )

      if (!deviceCode || !verificationUrl) {
        this.set({
          status: 'error',
          error: rawVerificationUrl && !verificationUrl
            ? '飞书返回的授权链接未通过安全域名校验，已拒绝展示，请改用手动配置。'
            : '飞书暂未返回扫码二维码，请改用下方手动配置或稍后重试。',
        })
        return this.view()
      }

      const expiresAt = Date.now() + sessionMs
      const qrImage = renderQrDataUrl(verificationUrl)
      this.set({
        status: 'waiting',
        sessionId,
        qr: qrImage,
        verificationUrl,
        userCode,
        expiresAt,
        domain,
        detail: '请由老板本人用手机飞书扫码（或在电脑浏览器确认），扫码后仍需在本机二次确认才会绑定生效。',
      })

      void this.pollLoop(gen, sessionId, configRevision, controller.signal, deviceCode, domain, baseIntervalMs, expiresAt)
      return this.view()
    } catch {
      if (!isCurrent()) return this.view()
      this.set({ status: 'error', error: '连接飞书开放平台失败，请检查网络或展开下方手动配置。' })
      return this.view()
    }
  }

  async confirm(sessionId: string): Promise<FeishuQuickSetupSnapshot> {
    if (this.disposed) throw new Error('服务正在关闭')
    if (this.commitInFlight) throw new Error('正在写入飞书配置，请稍候')
    const candidate = this.pending
    if (!candidate || candidate.sessionId !== sessionId) {
      throw new Error('没有待确认的飞书扫码结果，或该会话已失效，请重新扫码')
    }
    if (Date.now() > candidate.expiresAt) {
      this.pending = undefined
      this.set({ status: 'expired', detail: '待确认的扫码凭证已超时销毁，请重新扫码。' })
      throw new Error('待确认的扫码凭证已超时，请重新扫码')
    }
    if (this.getConfigRevision() !== candidate.configRevision) {
      this.pending = undefined
      this.set({ status: 'error', error: '扫码期间本机飞书配置已被手动修改，为避免覆盖已取消本次扫码绑定，请重新扫码。' })
      throw new Error('扫码期间配置已变化，请重新扫码')
    }

    const controller = new AbortController()
    this.session = controller
    const gen = ++this.generation
    this.commitInFlight = true
    this.pending = undefined
    const { appId, appSecret, bossOpenId, domain } = candidate.result

    this.set({
      status: 'configuring',
      sessionId,
      appId,
      bossOpenId,
      domain,
      detail: '已确认绑定！正在写入本机配置并建立飞书长连接…',
    })

    try {
      const outcome = await this.onCommit(candidate.result, {
        sessionId,
        expectedConfigRevision: candidate.configRevision,
        signal: controller.signal,
      })
      if (this.disposed || gen !== this.generation) return this.view()
      this.set({
        status: outcome.status,
        sessionId,
        appId,
        bossOpenId,
        domain,
        detail: outcome.detail,
        permissions: outcome.permissions,
        completedAt: Date.now(),
      })
      return this.view()
    } catch (err) {
      if (this.disposed || gen !== this.generation) return this.view()
      const rawMsg = err instanceof Error ? err.message : '自动写入配置或连接飞书失败，请检查下方配置后重试。'
      this.set({
        status: 'error',
        sessionId,
        appId,
        bossOpenId,
        domain,
        error: redactSecrets(rawMsg, [appSecret]),
      })
      return this.view()
    } finally {
      this.commitInFlight = false
      if (this.session === controller) this.session = undefined
    }
  }

  private async postRegistration(
    domain: FeishuDomain,
    params: Record<string, string>,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const res = await this.fetchImpl(ENDPOINTS[domain], {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
    })
    const text = await res.text()
    let data: Record<string, unknown>
    try {
      data = text ? JSON.parse(text) as Record<string, unknown> : {}
    } catch {
      throw new Error(`飞书服务返回异常响应（HTTP ${res.status}）`)
    }
    if (!res.ok && !data.error) {
      throw new Error(`飞书扫码服务暂不可用（HTTP ${res.status}）`)
    }
    return data
  }

  private async pollLoop(
    gen: number,
    sessionId: string,
    configRevision: number,
    signal: AbortSignal,
    deviceCode: string,
    initialDomain: FeishuDomain,
    initialIntervalMs: number,
    expiresAt: number,
  ) {
    const isCurrent = () => !this.disposed && gen === this.generation && !signal.aborted
    let domain = initialDomain
    let domainSwitched = false
    let intervalMs = initialIntervalMs
    let consecutiveNetErrors = 0

    while (isCurrent() && Date.now() < expiresAt) {
      try {
        await delay(intervalMs, undefined, { signal })
      } catch {
        return
      }
      if (!isCurrent()) return
      if (Date.now() >= expiresAt) break
      if (this.getConfigRevision() !== configRevision) {
        this.set({ status: 'idle', detail: '检测到已手动修改配置，已自动停止本次扫码。' })
        return
      }

      let pollRes: Record<string, unknown>
      try {
        pollRes = await this.postRegistration(domain, { action: 'poll', device_code: deviceCode }, signal)
        consecutiveNetErrors = 0
      } catch {
        if (!isCurrent()) return
        consecutiveNetErrors++
        if (consecutiveNetErrors >= 4) {
          this.set({
            status: 'error',
            error: '轮询飞书授权状态多次超时，请检查网络后重新生成二维码。',
          })
          return
        }
        continue
      }
      if (!isCurrent()) return
      if (Date.now() >= expiresAt) break
      if (this.getConfigRevision() !== configRevision) {
        this.set({ status: 'idle', detail: '检测到已手动修改配置，已自动停止本次扫码。' })
        return
      }

      const userInfo = typeof pollRes.user_info === 'object' && pollRes.user_info !== null
        ? pollRes.user_info as Record<string, unknown>
        : undefined
      const tenantBrand = typeof userInfo?.tenant_brand === 'string' ? userInfo.tenant_brand.trim().toLowerCase() : ''
      if (!domainSwitched && tenantBrand === 'lark' && domain !== 'lark') {
        domain = 'lark'
        domainSwitched = true
        this.set({ ...this.snapshot, domain: 'lark', detail: '检测到国际版 Lark 账号，正在自动切换通道完成授权…' })
        continue
      }

      const clientId = typeof pollRes.client_id === 'string' ? pollRes.client_id.trim() : ''
      const clientSecret = typeof pollRes.client_secret === 'string' ? pollRes.client_secret.trim() : ''
      const bossOpenId = typeof userInfo?.open_id === 'string'
        ? userInfo.open_id.trim()
        : typeof pollRes.open_id === 'string' ? pollRes.open_id.trim() : ''

      if (clientId && clientSecret) {
        if (!FEISHU_APP_ID_RE.test(clientId)) {
          this.set({ status: 'error', error: '飞书返回的应用 App ID 格式异常，请重试或改用手动配置。' })
          return
        }
        const confirmExpiresAt = Date.now() + 5 * 60_000
        const replacesExistingBot = this.hasExistingBot()
        this.pending = {
          sessionId,
          configRevision,
          expiresAt: confirmExpiresAt,
          result: { appId: clientId, appSecret: clientSecret, bossOpenId, domain },
        }
        const domainLabel = domain === 'lark' ? '国际版 Lark' : '国内版飞书'
        const replaceTip = replacesExistingBot
          ? ' 注意：确认后将切换为新机器人，原应用的财务绑定和历史会话将按新机器人隔离。'
          : ''
        const whoTip = bossOpenId
          ? `扫码账号 Open ID：${bossOpenId}（将获得本机最高老板权限）。`
          : '飞书未返回扫码人 Open ID，确认后需在飞书私聊该机器人一次完成老板身份确认。'
        this.set({
          status: 'pending_confirmation',
          sessionId,
          appId: clientId,
          bossOpenId,
          domain,
          replacesExistingBot,
          expiresAt: confirmExpiresAt,
          detail: `已收到 ${domainLabel} 扫码授权（应用 ${clientId}）。${whoTip}${replaceTip} 请确认系老板本人操作后再点击下方按钮绑定生效。`,
        })
        return
      }

      const errCode = typeof pollRes.error === 'string' ? pollRes.error : ''
      if (!errCode || errCode === 'authorization_pending') {
        continue
      }
      if (errCode === 'slow_down') {
        intervalMs = Math.min(30_000, intervalMs + this.slowDownStepMs)
        continue
      }
      if (errCode === 'expired_token') {
        this.set({ status: 'expired', detail: mapRegistrationError(errCode) })
        return
      }
      this.set({ status: 'error', error: mapRegistrationError(errCode) })
      return
    }

    if (isCurrent()) {
      this.set({ status: 'expired', detail: '二维码已超时过期，请重新点击生成。' })
    }
  }
}
