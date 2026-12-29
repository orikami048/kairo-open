export const KAIRO_EXTERNAL_APPROVAL_CODE = 'KAIRO_BOSS_APPROVAL_V1'

export interface FeishuExternalApprovalInput {
  instanceId: string
  approvalNo: string
  title: string
  domain: string
  scenario: string
  applicantOpenId: string
  applicantName: string
  approverOpenId: string
  ccOpenIds?: string[]
  amountCny?: number | null
  summary: string
  bossDecision: string
  financeStatusText?: string
  status: 'APPROVED' | 'REJECTED' | 'CANCELED'
  startTimeMs: number
  approvedTimeMs: number
  updateTimeMs: number
  linkUrl: string
}

export interface FeishuApprovalSyncResult {
  status: 'accepted' | 'retryable' | 'rejected' | 'unknown'
  reason?: string
  permissionDenied?: boolean
  remoteId?: string
  approvalCode?: string
  instanceId?: string
}

export type FeishuApprovalCapabilityState = 'unknown' | 'available' | 'permission_missing' | 'degraded'

export interface FeishuApprovalCapability {
  state: FeishuApprovalCapabilityState
  checkedAt: number
  errorCode?: number
  reason?: string
  applyUrl?: string
}

export const FEISHU_APPROVAL_CAP_META_PREFIX = 'feishu_approval_cap:'

export function feishuApprovalApplyUrl(appId: string, domain: 'feishu' | 'lark' = 'feishu'): string {
  const clean = appId.trim()
  if (!/^cli_[\w-]+$/.test(clean)) return ''
  const base = domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn'
  return `${base}/app/${encodeURIComponent(clean)}/auth?q=${encodeURIComponent('approval:approval')}&op_from=openapi&token_type=tenant`
}

export function readFeishuApprovalCapability(
  getMeta: (key: string) => string | undefined,
  accountId: string,
  domain: 'feishu' | 'lark' = 'feishu',
): FeishuApprovalCapability {
  const applyUrl = feishuApprovalApplyUrl(accountId, domain)
  try {
    const raw = getMeta(FEISHU_APPROVAL_CAP_META_PREFIX + (accountId || 'feishu'))
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<FeishuApprovalCapability>
      if (parsed.state === 'unknown' || parsed.state === 'available' || parsed.state === 'permission_missing' || parsed.state === 'degraded') {
        return {
          state: parsed.state,
          checkedAt: typeof parsed.checkedAt === 'number' ? parsed.checkedAt : 0,
          ...(typeof parsed.errorCode === 'number' ? { errorCode: parsed.errorCode } : {}),
          ...(typeof parsed.reason === 'string' && parsed.reason ? { reason: parsed.reason } : {}),
          ...(applyUrl ? { applyUrl } : {}),
        }
      }
    }
  } catch {}
  return { state: 'unknown', checkedAt: 0, ...(applyUrl ? { applyUrl } : {}) }
}

export function writeFeishuApprovalCapability(
  setMeta: (key: string, value: string, now?: number) => void,
  accountId: string,
  cap: Omit<FeishuApprovalCapability, 'applyUrl'>,
) {
  try {
    setMeta(
      FEISHU_APPROVAL_CAP_META_PREFIX + (accountId || 'feishu'),
      JSON.stringify({
        state: cap.state,
        checkedAt: cap.checkedAt,
        ...(cap.errorCode !== undefined ? { errorCode: cap.errorCode } : {}),
        ...(cap.reason ? { reason: cap.reason.slice(0, 300) } : {}),
      }),
      cap.checkedAt,
    )
  } catch {}
}

export function isFeishuApprovalPermissionError(code?: number, msg?: string): boolean {
  if (code && [99991672, 99991663, 99991668, 99991401, 1390002].includes(code)) return true
  if (msg && /99991672|99991663|99991668|approval:approval|permission|scope|access denied|权限不足|没有权限|缺少.{0,12}权限|未开通/i.test(msg)) return true
  return false
}

export function isFeishuApprovalCodeMissingError(code?: number, msg?: string): boolean {
  if (code && [1390001, 1390003, 1390005].includes(code)) return true
  if (msg && /approval_code.*not exist|approval not found|审批定义不存在/i.test(msg)) return true
  return false
}

export function buildExternalApprovalDefinition(linkUrl: string) {
  const safeLink = /^https?:\/\//i.test(linkUrl) ? linkUrl : 'http://127.0.0.1:3188/#decisions'
  return {
    approval_name: '@i18n@approval_name',
    approval_code: KAIRO_EXTERNAL_APPROVAL_CODE,
    group_code: 'KAIRO_APPROVAL_GROUP',
    group_name: '@i18n@group_name',
    description: '@i18n@desc',
    external: {
      biz_name: '@i18n@biz_name',
      biz_type: 'kairo_approval',
      create_link_pc: safeLink,
      create_link_mobile: safeLink,
      support_pc: true,
      support_mobile: true,
      support_batch_read: true,
      enable_mark_readed: true,
      enable_quick_operate: false,
      allow_batch_operate: false,
    },
    viewers: [{ viewer_type: 'TENANT' as const }],
    i18n_resources: [
      {
        locale: 'zh-CN' as const,
        is_default: true,
        texts: [
          { key: '@i18n@approval_name', value: 'Kairo 老板审批留痕' },
          { key: '@i18n@group_name', value: 'Kairo 审批留痕' },
          { key: '@i18n@desc', value: '老板在 Kairo / 微信拍板后自动同步的正式审批记录' },
          { key: '@i18n@biz_name', value: 'Kairo 审批' },
        ],
      },
    ],
  }
}

export function buildExternalInstancePayload(approvalCode: string, input: FeishuExternalApprovalInput) {
  const safeLink = /^https?:\/\//i.test(input.linkUrl) ? input.linkUrl : 'http://127.0.0.1:3188/#decisions'
  const links = { pc_link: safeLink, mobile_link: safeLink }
  const startMs = String(Math.max(1, Math.floor(input.startTimeMs)))
  const endMs = String(Math.max(Number(startMs), Math.floor(input.approvedTimeMs)))
  const updateMs = String(Math.max(Number(endMs), Math.floor(input.updateTimeMs)))

  const texts: Array<{ key: string, value: string }> = [
    { key: '@i18n@title', value: input.title.slice(0, 120) },
    { key: '@i18n@applicant', value: (input.applicantName || input.applicantOpenId).slice(0, 60) },
    { key: '@i18n@task_title', value: `老板拍板 · ${input.scenario}`.slice(0, 100) },
    { key: '@i18n@node_boss', value: '老板拍板' },
    { key: '@i18n@cc_title', value: `审批抄送 · ${input.scenario}`.slice(0, 100) },
  ]

  const formRows: Array<[string, string]> = [
    ['留痕单号', input.approvalNo],
    ['业务线', `${input.domain} · ${input.scenario}`],
    ['申请人', input.applicantName || input.applicantOpenId],
  ]
  if (input.amountCny !== null && input.amountCny !== undefined && Number.isFinite(input.amountCny)) {
    formRows.push(['涉及金额', `¥${input.amountCny}`])
  }
  formRows.push(['申请摘要', input.summary.slice(0, 300)])
  formRows.push(['老板批示', input.bossDecision.slice(0, 400)])
  if (input.financeStatusText) {
    formRows.push(['财务状态', input.financeStatusText.slice(0, 200)])
  }

  const form = formRows.map(([k, v], idx) => {
    const kk = `@i18n@f${idx}_k`
    const vv = `@i18n@f${idx}_v`
    texts.push({ key: kk, value: k }, { key: vv, value: v })
    return { name: kk, value: vv }
  })

  const uniqueCc = Array.from(new Set((input.ccOpenIds ?? []).filter(id =>
    /^ou_[\w-]+$/.test(id) && id !== input.approverOpenId && id !== input.applicantOpenId,
  )))

  return {
    approval_code: approvalCode,
    status: input.status,
    instance_id: input.instanceId,
    links,
    title: '@i18n@title',
    form,
    open_id: input.applicantOpenId,
    user_name: '@i18n@applicant',
    start_time: startMs,
    end_time: endMs,
    update_time: updateMs,
    display_method: 'BROWSER' as const,
    update_mode: 'UPDATE' as const,
    task_list: [
      {
        task_id: `${input.instanceId}:boss`,
        open_id: input.approverOpenId,
        title: '@i18n@task_title',
        links,
        status: input.status === 'REJECTED' ? 'REJECTED' as const : 'APPROVED' as const,
        create_time: startMs,
        end_time: endMs,
        update_time: updateMs,
        display_method: 'BROWSER' as const,
        node_id: 'kairo_boss_decision',
        node_name: '@i18n@node_boss',
      },
    ],
    ...(uniqueCc.length
      ? {
          cc_list: uniqueCc.map((openId, idx) => ({
            cc_id: `${input.instanceId}:cc:${idx}`,
            open_id: openId,
            links,
            read_status: 'UNREAD' as const,
            title: '@i18n@cc_title',
            create_time: endMs,
            update_time: updateMs,
            display_method: 'BROWSER' as const,
          })),
        }
      : {}),
    i18n_resources: [
      {
        locale: 'zh-CN' as const,
        is_default: true,
        texts,
      },
    ],
  }
}
