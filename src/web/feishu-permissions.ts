export interface FeishuPermissionItem {
  id: string
  label: string
  level: 'required' | 'recommended' | 'optional'
  detail: string
  scopes: string[]
  anyOfSets?: string[][]
  recommendedGrant?: string[]
  scopeHint?: string
  granted: boolean
  applyUrl?: string
}

export interface FeishuPermissionReport {
  ok: boolean
  checkedAt: number
  summary: { total: number, granted: number, missingRequired: number, missingTotal: number }
  items: FeishuPermissionItem[]
  batchApplyUrl?: string
  error?: string
}

const CHECKLIST: Array<Omit<FeishuPermissionItem, 'granted' | 'applyUrl'>> = [
  {
    id: 'im_send',
    label: '收发飞书消息与决策卡',
    level: 'required',
    detail: '给老板和员工回复消息、推送交互式拍板卡片与财务待付款通知',
    scopes: ['im:message:send_as_bot', 'im:message'],
  },
  {
    id: 'im_p2p',
    label: '接收员工与老板私聊',
    level: 'required',
    detail: '通过长连接实时接收私聊请示、日常汇报与老板回复',
    scopes: ['im:message.p2p_msg:readonly', 'im:message'],
  },
  {
    id: 'im_resource',
    label: '读取图片与报价附件',
    level: 'recommended',
    detail: '自动下载员工发送的截图、报价单、PDF/Word 等文件做初审',
    scopes: ['im:resource'],
  },
  {
    id: 'contact_name',
    label: '自动显示员工真实姓名',
    level: 'recommended',
    detail: '免手工备注，直接把飞书 open_id 显示为员工真实姓名',
    scopes: ['contact:user.base:readonly'],
  },
  {
    id: 'approval',
    label: '飞书三方审批留痕',
    level: 'optional',
    detail: '老板拍板后自动写入飞书审批记录并抄送财务，财务打款同步更新',
    scopes: ['approval:approval'],
  },
  {
    id: 'docx_read',
    label: '飞书云文档阅读',
    level: 'optional',
    detail: '供「飞书云文档 MCP」插件读取新版文档与知识库正文',
    scopes: ['docx:document:readonly', 'docx:document'],
  },
  {
    id: 'docx_write',
    label: '飞书云文档新建与写入',
    level: 'optional',
    detail: '供「飞书云文档 MCP」插件新建文档并写入 Markdown 富文本',
    scopes: ['docx:document'],
    anyOfSets: [['docx:document'], ['docx:document:create', 'docx:document:write_only']],
    scopeHint: 'docx:document 或 docx:document:create + docx:document:write_only',
  },
  {
    id: 'drive_share',
    label: '云空间管理与文档自动分享',
    level: 'optional',
    detail: '列出云空间文件夹并在新建文档后自动为老板开通完全访问权限',
    scopes: ['drive:drive', 'docs:permission.member:create', 'docs:permission.member'],
  },
  {
    id: 'wiki_rw',
    label: '飞书知识库读取与新建',
    level: 'optional',
    detail: '在知识空间中浏览节点或直接新建知识库文档',
    scopes: ['wiki:wiki', 'wiki:node:create'],
  },
  {
    id: 'docx_copy',
    label: '飞书云文档复制',
    level: 'optional',
    detail: '保留原排版复制飞书云文档到指定云空间文件夹',
    scopes: ['docs:document:copy', 'drive:drive'],
  },
  {
    id: 'docx_media',
    label: '云文档图片与素材上传/下载',
    level: 'optional',
    detail: '支持往飞书文档插入本地图片/附件，或读取文档内的图片素材',
    scopes: ['docs:document.media:upload', 'docs:document.media:download'],
    anyOfSets: [['docs:document.media:upload', 'docs:document.media:download']],
    recommendedGrant: ['docs:document.media:upload', 'docs:document.media:download'],
    scopeHint: 'docs:document.media:upload + docs:document.media:download',
  },
  {
    id: 'drive_file',
    label: '云空间文件上传与管理',
    level: 'optional',
    detail: '将本地文档、图片或压缩包直接上传到飞书云空间指定文件夹',
    scopes: ['drive:file', 'drive:file:upload'],
    anyOfSets: [['drive:file:upload'], ['drive:file']],
    recommendedGrant: ['drive:file', 'drive:file:upload'],
    scopeHint: 'drive:file + drive:file:upload',
  },
  {
    id: 'docs_import_export',
    label: '云文档导入与导出',
    level: 'optional',
    detail: '把本地 Markdown/Word 导入成飞书云文档，或将云文档导出为 Word/PDF',
    scopes: ['docs:document:import', 'docs:document:export'],
    anyOfSets: [['docs:document:import', 'docs:document:export'], ['docs:document:import', 'drive:export:readonly']],
    recommendedGrant: ['docs:document:import', 'docs:document:export'],
    scopeHint: 'docs:document:import + docs:document:export',
  },
  {
    id: 'bitable_sheets',
    label: '多维表格与电子表格读写',
    level: 'optional',
    detail: '读写飞书多维表格（台账/CRM）与电子表格（报价单/财务表）',
    scopes: ['bitable:app', 'sheets:spreadsheet'],
    anyOfSets: [['bitable:app', 'sheets:spreadsheet']],
    recommendedGrant: ['bitable:app', 'sheets:spreadsheet'],
    scopeHint: 'bitable:app + sheets:spreadsheet',
  },
]

function openBase(domain: 'feishu' | 'lark' = 'feishu'): string {
  return domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn'
}

function authUrl(appId: string, scopes: string[], domain: 'feishu' | 'lark' = 'feishu'): string {
  return `${openBase(domain)}/app/${encodeURIComponent(appId)}/auth?q=${encodeURIComponent(scopes.join(','))}&op_from=openapi&token_type=tenant`
}

export async function inspectFeishuPermissions(
  account: { appId: string, appSecret: string, domain?: 'feishu' | 'lark' },
  http: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<FeishuPermissionReport> {
  const checkedAt = Date.now()
  const domain = account.domain === 'lark' ? 'lark' : 'feishu'
  const base = openBase(domain)
  const emptySummary = { total: CHECKLIST.length, granted: 0, missingRequired: 0, missingTotal: CHECKLIST.length }
  const appId = account.appId.trim()
  const appSecret = account.appSecret.trim()
  if (!appId || !appSecret) {
    return { ok: false, checkedAt, summary: emptySummary, items: [], error: '请先填写并保存飞书 App ID 和 App Secret。' }
  }
  const reqSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(9500)]) : AbortSignal.timeout(9500)
  try {
    const tokenRes = await http(`${base}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      redirect: 'error',
      signal: reqSignal,
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    })
    const tokenJson = await tokenRes.json() as { code?: number, tenant_access_token?: string }
    if (!tokenRes.ok || tokenJson.code !== 0 || !tokenJson.tenant_access_token) {
      return { ok: false, checkedAt, summary: emptySummary, items: [], error: '飞书应用凭证校验失败，请检查 App ID 与 App Secret 是否正确。' }
    }

    const scopeRes = await http(`${base}/open-apis/application/v6/scopes`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${tokenJson.tenant_access_token}`, 'Content-Type': 'application/json' },
      redirect: 'error',
      signal: reqSignal,
    })
    const scopeJson = await scopeRes.json() as {
      code?: number
      data?: { scopes?: Array<{ scope_name?: string, grant_status?: number, scope_type?: string }> }
    }
    if (!scopeRes.ok || scopeJson.code !== 0 || !Array.isArray(scopeJson.data?.scopes)) {
      return {
        ok: false,
        checkedAt,
        summary: emptySummary,
        items: [],
        error: scopeJson.code === 99991672
          ? '无法自动读取应用权限清单，请先到飞书开放平台「权限管理」核对应用授权。'
          : `读取飞书权限列表失败（错误码 ${scopeJson.code ?? scopeRes.status}）。`,
      }
    }

    const grantedSet = new Set(
      scopeJson.data.scopes
        .filter(s => s.grant_status === 1 && s.scope_type !== 'user' && typeof s.scope_name === 'string')
        .map(s => s.scope_name!),
    )

    const missingPrimaryScopes: string[] = []
    const items: FeishuPermissionItem[] = CHECKLIST.map(entry => {
      const granted = entry.anyOfSets
        ? entry.anyOfSets.some(group => group.every(s => grantedSet.has(s)))
        : entry.scopes.some(s => grantedSet.has(s))
      const grantScopes = entry.recommendedGrant?.length ? entry.recommendedGrant : [entry.scopes[0]]
      if (!granted) missingPrimaryScopes.push(...grantScopes)
      return {
        ...entry,
        granted,
        ...(granted ? {} : { applyUrl: authUrl(appId, grantScopes, domain) }),
      }
    })
    const dedupedMissing = [...new Set(missingPrimaryScopes)]

    const grantedCount = items.filter(i => i.granted).length
    const missingRequired = items.filter(i => i.level === 'required' && !i.granted).length
    return {
      ok: true,
      checkedAt,
      summary: {
        total: items.length,
        granted: grantedCount,
        missingRequired,
        missingTotal: items.length - grantedCount,
      },
      items,
      ...(dedupedMissing.length ? { batchApplyUrl: authUrl(appId, dedupedMissing, domain) } : {}),
    }
  } catch {
    return { ok: false, checkedAt, summary: emptySummary, items: [], error: '连接飞书开放平台超时或网络不可用，请稍后重试。' }
  }
}
