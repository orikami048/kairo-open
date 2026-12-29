import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import type { FeishuDocxBlock, FeishuMarkdownSegment } from './markdown.ts'
import { chunkBlocks } from './markdown.ts'
import { MAX_MD_IMAGES, resolveLocalImageRef } from './local-files.ts'

export interface FeishuMcpAccount {
  appId: string
  appSecret: string
  bossOpenId: string
  feishuDomain?: 'feishu' | 'lark'
}

export class FeishuMcpError extends Error {
  readonly code?: number
  readonly missingScopes?: string[]
  readonly applyUrl?: string

  constructor(message: string, opts: { code?: number, missingScopes?: string[], applyUrl?: string } = {}) {
    super(message)
    this.name = 'FeishuMcpError'
    this.code = opts.code
    this.missingScopes = opts.missingScopes
    this.applyUrl = opts.applyUrl
  }
}

export type FeishuLinkKind = 'docx' | 'wiki' | 'folder'
export interface FeishuLink {
  kind: FeishuLinkKind
  token: string
  host: string
}

export const FEISHU_TOKEN_RE = /^[a-zA-Z0-9_-]{5,128}$/

export function sanitizeTitle(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, 100)
}

export function defaultDocHost(domain?: 'feishu' | 'lark'): string {
  return domain === 'lark' ? 'open.larksuite.com' : 'feishu.cn'
}

export function openPlatformBase(domain?: 'feishu' | 'lark'): string {
  return domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn'
}

export function buildApplyUrl(appId: string, scopes: readonly string[], domain?: 'feishu' | 'lark'): string {
  const cleanId = appId.trim()
  if (!/^cli_[A-Za-z0-9_-]{4,64}$/.test(cleanId) || !scopes.length) return ''
  return `${openPlatformBase(domain)}/app/${encodeURIComponent(cleanId)}/auth?q=${encodeURIComponent([...new Set(scopes)].join(','))}&op_from=openapi&token_type=tenant`
}

export function extractFeishuLinks(text: string): FeishuLink[] {
  const found = new Map<string, FeishuLink>()
  const re = /https:\/\/((?:[a-z0-9-]+\.)?(?:feishu\.cn|larksuite\.com))\/(docx|wiki|drive\/folder)\/([a-zA-Z0-9_-]+)(?![a-zA-Z0-9_.-])/gi
  for (const m of text.matchAll(re)) {
    const [, host, route, token] = m
    if (!FEISHU_TOKEN_RE.test(token)) continue
    const kind: FeishuLinkKind = route.toLowerCase() === 'drive/folder' ? 'folder' : (route.toLowerCase() as 'docx' | 'wiki')
    found.set(`${kind}/${token}`, { kind, token, host: host.toLowerCase() })
  }
  return [...found.values()]
}

export function formatFeishuUrl(ref: FeishuLink): string {
  const host = ref.host === 'open.feishu.cn' ? 'feishu.cn' : ref.host
  const seg = ref.kind === 'folder' ? 'drive/folder' : ref.kind
  return `https://${host}/${seg}/${ref.token}`
}

export function parseTargetRef(raw: string, fallbackKind: FeishuLinkKind, domain?: 'feishu' | 'lark'): FeishuLink {
  const clean = raw.trim()
  const found = extractFeishuLinks(clean)
  if (found.length === 1) return found[0]
  if (found.length > 1) throw new FeishuMcpError('请一次只提供一个飞书文档、知识库或文件夹链接。')
  if (FEISHU_TOKEN_RE.test(clean)) {
    return { kind: fallbackKind, token: clean, host: domain === 'lark' ? 'larksuite.com' : 'feishu.cn' }
  }
  throw new FeishuMcpError('无法识别目标位置，请提供有效的飞书文档/知识库/文件夹链接或 Token。')
}

export interface ScopeRule {
  id: string
  label: string
  /** 满足任意一组即视为已开通（组内为 AND 关系，组间为 OR 关系） */
  anyOfSets: string[][]
  recommendedGrant: string[]
}

export const FEISHU_MCP_SCOPE_RULES: readonly ScopeRule[] = [
  {
    id: 'docx_read',
    label: '读取新版文档正文',
    anyOfSets: [['docx:document'], ['docx:document:readonly']],
    recommendedGrant: ['docx:document'],
  },
  {
    id: 'docx_write',
    label: '新建与写入飞书文档',
    anyOfSets: [['docx:document'], ['docx:document:create', 'docx:document:write_only']],
    recommendedGrant: ['docx:document'],
  },
  {
    id: 'drive_share',
    label: '云空间管理与自动授权给老板',
    anyOfSets: [['drive:drive'], ['docs:permission.member:create'], ['docs:permission.member']],
    recommendedGrant: ['drive:drive'],
  },
  {
    id: 'drive_list',
    label: '列出云空间文件夹',
    anyOfSets: [['drive:drive'], ['drive:drive:readonly'], ['space:document:retrieve']],
    recommendedGrant: ['drive:drive'],
  },
  {
    id: 'wiki_read',
    label: '读取知识空间与节点',
    anyOfSets: [['wiki:wiki'], ['wiki:wiki:readonly'], ['wiki:node:read']],
    recommendedGrant: ['wiki:wiki'],
  },
  {
    id: 'wiki_create',
    label: '在知识库中新建文档',
    anyOfSets: [['wiki:wiki'], ['wiki:node:create']],
    recommendedGrant: ['wiki:wiki'],
  },
  {
    id: 'docx_copy',
    label: '复制飞书云文档',
    anyOfSets: [['drive:drive'], ['docs:document:copy']],
    recommendedGrant: ['drive:drive'],
  },
  {
    id: 'docx_media',
    label: '上传与下载文档图片/素材',
    anyOfSets: [['docs:document.media:upload', 'docs:document.media:download']],
    recommendedGrant: ['docs:document.media:upload', 'docs:document.media:download'],
  },
  {
    id: 'drive_file_upload',
    label: '上传本地文件到云空间文件夹',
    anyOfSets: [['drive:file:upload'], ['drive:file']],
    recommendedGrant: ['drive:file', 'drive:file:upload'],
  },
  {
    id: 'docs_import_export',
    label: '云文档导入与导出（Markdown/Word/PDF）',
    anyOfSets: [['docs:document:import', 'docs:document:export'], ['docs:document:import', 'drive:export:readonly']],
    recommendedGrant: ['docs:document:import', 'docs:document:export'],
  },
]

export function isScopeRuleSatisfied(granted: ReadonlySet<string>, rule: ScopeRule): boolean {
  return rule.anyOfSets.some(group => group.every(scope => granted.has(scope)))
}

export function evaluateMcpScopes(granted: ReadonlySet<string>, appId: string, domain?: 'feishu' | 'lark') {
  const items = FEISHU_MCP_SCOPE_RULES.map(rule => ({
    id: rule.id,
    label: rule.label,
    granted: isScopeRuleSatisfied(granted, rule),
    requiredHint: rule.anyOfSets.map(g => g.join(' + ')).join(' 或 '),
    recommendedGrant: rule.recommendedGrant,
  }))
  const missingItems = items.filter(i => !i.granted)
  const missingGrantScopes = [...new Set(missingItems.flatMap(i => i.recommendedGrant))]
  const applyUrl = buildApplyUrl(appId, missingGrantScopes, domain)
  const lines = [
    '飞书云文档 MCP 应用权限体检（具体文档或目录还需单独授权）：',
    ...items.map(i => (i.granted ? `已开通  ${i.label}` : `缺少  ${i.label}（需开通 ${i.requiredHint}）`)),
    ...(applyUrl ? [`一键开通链接：${applyUrl}`] : []),
  ]
  return {
    ok: true,
    allGranted: missingItems.length === 0,
    items,
    missingScopes: missingGrantScopes,
    applyUrl,
    report: lines.join('\n'),
  }
}

type ApiReply = {
  code: number
  tenant_access_token?: string
  expire?: number
  data?: unknown
  error?: { permission_violations?: Array<{ subject?: string }> }
}

type RichElement = {
  text_run?: { content?: string, text_element_style?: { link?: { url?: string } } }
  mention_doc?: { title?: string, url?: string }
  equation?: { content?: string }
}

type BlocksData = {
  items: Array<Record<string, unknown>>
  has_more?: boolean
  page_token?: string
}

type NodeInfo = {
  space_id: string
  obj_type: string
  obj_token: string
  node_token: string
  title?: string
}

type FileInfo = {
  token: string
  name: string
  url?: string
  type: string
}

function extractBlocksSlice(data: BlocksData) {
  if (!Array.isArray(data.items) || (data.has_more && !data.page_token)) {
    throw new FeishuMcpError('飞书返回的正文分页不完整。')
  }
  const lines: string[] = []
  const rawLinks: string[] = []
  let images = 0
  for (const block of data.items) {
    if (block.block_type === 27) images++
    if (block.block_type === 22) {
      lines.push('---')
      continue
    }
    for (const val of Object.values(block)) {
      const elements = (val as { elements?: RichElement[] } | undefined)?.elements
      if (!Array.isArray(elements)) continue
      const parts: string[] = []
      for (const el of elements) {
        const href = el.text_run?.text_element_style?.link?.url || el.mention_doc?.url
        if (href) {
          try { rawLinks.push(decodeURIComponent(href)) } catch { rawLinks.push(href) }
        }
        parts.push(el.text_run?.content || el.mention_doc?.title || el.equation?.content || '')
      }
      const line = parts.join('')
      if (line.trim()) lines.push(line)
    }
  }
  const body = lines.join('\n')
  const children = extractFeishuLinks(body + '\n' + rawLinks.join('\n')).filter(l => l.kind !== 'folder')
  return {
    body,
    children,
    blocks: data.items.length,
    images,
    nextCursor: data.has_more ? data.page_token : undefined,
  }
}

export class FeishuMcpClient {
  private readonly account: FeishuMcpAccount
  private readonly http: typeof fetch
  private readonly signal?: AbortSignal
  private token?: { value: string, until: number }
  private renewing?: Promise<string>

  constructor(account: FeishuMcpAccount, http: typeof fetch = fetch, signal?: AbortSignal) {
    this.account = account
    this.http = http
    this.signal = signal
  }

  private async request(
    path: string,
    opts: { method?: 'GET' | 'POST' | 'PATCH', body?: unknown, formData?: FormData, bearer?: string, timeoutMs?: number } = {},
  ): Promise<ApiReply> {
    this.signal?.throwIfAborted()
    const headers: Record<string, string> = {}
    if (!opts.formData) headers['Content-Type'] = 'application/json; charset=utf-8'
    if (opts.bearer) headers.Authorization = 'Bearer ' + opts.bearer
    const base = openPlatformBase(this.account.feishuDomain)
    const timeoutMs = opts.timeoutMs ?? (opts.formData ? 30_000 : 12_000)
    const signals = this.signal ? [this.signal, AbortSignal.timeout(timeoutMs)] : [AbortSignal.timeout(timeoutMs)]
    const method = opts.method ?? (opts.formData || opts.body !== undefined ? 'POST' : 'GET')
    const res = await this.http(`${base}/open-apis/${path}`, {
      method,
      headers,
      redirect: 'error',
      signal: AbortSignal.any(signals),
      body: opts.formData ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)),
    })
    const reply = await res.json() as ApiReply
    this.signal?.throwIfAborted()
    if (typeof reply?.code !== 'number' || (!res.ok && reply.code === 0)) {
      throw new FeishuMcpError('飞书接口返回了无效响应，请稍后重试。')
    }
    return reply
  }

  private async authorize(): Promise<string> {
    const { appId, appSecret } = this.account
    if (!appId?.trim() || !appSecret?.trim()) {
      throw new FeishuMcpError('请先在「设置 → 远程连接 → 飞书」保存有效的 App ID 和 App Secret。')
    }
    if (this.token && this.token.until > Date.now()) return this.token.value
    if (!this.renewing) {
      this.renewing = this.request('auth/v3/tenant_access_token/internal', {
        body: {
          app_id: appId.trim(),
          app_secret: appSecret.trim(),
        },
      })
        .then(r => {
          if (r.code !== 0 || !r.tenant_access_token) {
            throw new FeishuMcpError('飞书应用身份验证失败，请检查 App ID 与 App Secret。', { code: r.code })
          }
          this.token = {
            value: r.tenant_access_token,
            until: Date.now() + Math.max(0, (r.expire ?? 0) - 120) * 1000,
          }
          return this.token.value
        })
        .finally(() => { this.renewing = undefined })
    }
    return this.renewing
  }

  private handleApiFailure(r: ApiReply): never {
    if ([99991663, 99991664, 99991668].includes(r.code)) this.token = undefined
    const missingScopes = (r.error?.permission_violations ?? [])
      .map(v => v.subject ?? '')
      .filter(s => /^[a-z0-9_.:]{1,80}$/i.test(s))
    const applyUrl = missingScopes.length
      ? buildApplyUrl(this.account.appId, missingScopes, this.account.feishuDomain)
      : undefined
    const hint = r.code === 99991672
      ? `飞书应用缺少接口权限${missingScopes.length ? `（${missingScopes.join('、')}）` : ''}`
      : [1770032, 1770040, 1061004, 131006].includes(r.code)
        ? '当前飞书应用无权访问此文档或目标目录，请先将应用添加为该文档/目录协作者'
        : [99991400, 99991401].includes(r.code)
          ? '飞书接口触发限流，请稍后再试'
          : '飞书接口未完成操作'
    throw new FeishuMcpError(`${hint}（错误码 ${r.code}）。`, { code: r.code, missingScopes, applyUrl })
  }

  private async call<T>(path: string, body?: unknown, method?: 'GET' | 'POST' | 'PATCH'): Promise<T> {
    const bearer = await this.authorize()
    const r = await this.request(path, { method, body, bearer })
    if (r.code === 0 && r.data !== undefined) return r.data as T
    this.handleApiFailure(r)
  }

  private async callForm<T>(path: string, formData: FormData): Promise<T> {
    const bearer = await this.authorize()
    const r = await this.request(path, { method: 'POST', formData, bearer, timeoutMs: 30_000 })
    if (r.code === 0 && r.data !== undefined) return r.data as T
    this.handleApiFailure(r)
  }

  async scopes(): Promise<Set<string>> {
    const data = await this.call<{ scopes?: Array<{ scope_name: string, grant_status: number, scope_type?: string }> }>('application/v6/scopes')
    return new Set(
      (data.scopes ?? [])
        .filter(s => s.grant_status === 1 && s.scope_type !== 'user')
        .map(s => s.scope_name),
    )
  }

  async checkPermissions() {
    const granted = await this.scopes()
    return evaluateMcpScopes(granted, this.account.appId, this.account.feishuDomain)
  }

  async listDrive(folderToken?: string, pageSize = 30) {
    const size = Math.max(1, Math.min(50, Math.round(pageSize)))
    const q = new URLSearchParams({ page_size: String(size) })
    if (folderToken) q.set('folder_token', folderToken)
    const data = await this.call<{ files?: FileInfo[], has_more?: boolean }>(`drive/v1/files?${q}`)
    return {
      files: (data.files ?? [])
        .filter(f => FEISHU_TOKEN_RE.test(f.token))
        .map(f => ({
          token: f.token,
          name: sanitizeTitle(f.name || '未命名'),
          type: f.type,
          url: f.url && extractFeishuLinks(f.url)[0] ? formatFeishuUrl(extractFeishuLinks(f.url)[0]) : undefined,
        })),
      has_more: Boolean(data.has_more),
    }
  }

  async listWikiSpaces(pageSize = 30) {
    const size = Math.max(1, Math.min(50, Math.round(pageSize)))
    const data = await this.call<{ items?: Array<{ space_id: string, name?: string, description?: string }>, has_more?: boolean }>(`wiki/v2/spaces?page_size=${size}`)
    return {
      spaces: (data.items ?? []).map(s => ({
        space_id: s.space_id,
        name: sanitizeTitle(s.name || '未命名知识库'),
        description: sanitizeTitle(s.description || ''),
      })),
      has_more: Boolean(data.has_more),
    }
  }

  async listWikiNodes(spaceId: string, parentNodeToken?: string, pageSize = 30) {
    if (!FEISHU_TOKEN_RE.test(spaceId)) throw new FeishuMcpError('知识空间 ID 格式无效。')
    const size = Math.max(1, Math.min(50, Math.round(pageSize)))
    const q = new URLSearchParams({ page_size: String(size) })
    if (parentNodeToken) {
      if (!FEISHU_TOKEN_RE.test(parentNodeToken)) throw new FeishuMcpError('父节点 Token 格式无效。')
      q.set('parent_node_token', parentNodeToken)
    }
    const data = await this.call<{ items?: NodeInfo[], has_more?: boolean }>(`wiki/v2/spaces/${encodeURIComponent(spaceId)}/nodes?${q}`)
    const host = this.account.feishuDomain === 'lark' ? 'larksuite.com' : 'feishu.cn'
    return {
      nodes: (data.items ?? []).map(n => ({
        node_token: n.node_token,
        obj_token: n.obj_token,
        obj_type: n.obj_type,
        title: sanitizeTitle(n.title || '未命名节点'),
        url: formatFeishuUrl({ host, kind: 'wiki', token: n.node_token }),
      })),
      has_more: Boolean(data.has_more),
    }
  }

  async getWikiNode(token: string): Promise<NodeInfo> {
    const { node } = await this.call<{ node: NodeInfo }>(`wiki/v2/spaces/get_node?token=${encodeURIComponent(token)}`)
    if (!node || !FEISHU_TOKEN_RE.test(node.obj_token) || !FEISHU_TOKEN_RE.test(node.space_id)) {
      throw new FeishuMcpError('无法解析该知识库节点。')
    }
    return node
  }

  async resolveDocId(ref: FeishuLink): Promise<string> {
    if (ref.kind === 'docx') return ref.token
    if (ref.kind === 'folder') throw new FeishuMcpError('目标是云空间文件夹，不是新版文档。')
    const node = await this.getWikiNode(ref.token)
    if (node.obj_type !== 'docx') {
      throw new FeishuMcpError(`该知识库节点类型为 ${node.obj_type}，当前仅支持新版文档（docx）。`)
    }
    return node.obj_token
  }

  async readDoc(ref: FeishuLink, cursor?: string, maxChars = 16000) {
    const docId = await this.resolveDocId(ref)
    const q = new URLSearchParams({ page_size: '500' })
    if (cursor) q.set('page_token', cursor)
    const [blocksData, titleData] = await Promise.all([
      this.call<BlocksData>(`docx/v1/documents/${encodeURIComponent(docId)}/blocks?${q}`),
      this.call<{ document?: { title?: string } }>(`docx/v1/documents/${encodeURIComponent(docId)}`).catch(() => ({ document: undefined })),
    ])
    const slice = extractBlocksSlice(blocksData)
    const clampedMax = Math.max(1000, Math.min(32000, Math.round(maxChars)))
    const truncated = slice.body.length > clampedMax
    return {
      document_id: docId,
      title: sanitizeTitle(titleData.document?.title || '未命名文档'),
      url: formatFeishuUrl(ref),
      content: truncated ? slice.body.slice(0, clampedMax) : slice.body,
      truncated,
      blocks: slice.blocks,
      images_count: slice.images,
      children: slice.children.slice(0, 30).map(c => formatFeishuUrl(c)),
      next_cursor: slice.nextCursor ?? null,
      has_more: Boolean(slice.nextCursor),
    }
  }

  async createEmptyDoc(title: string, target?: FeishuLink): Promise<{ documentId: string, url: string }> {
    const cleanTitle = sanitizeTitle(title)
    if (!cleanTitle) throw new FeishuMcpError('文档标题不能为空（1–100 字）。')
    const defaultHost = this.account.feishuDomain === 'lark' ? 'larksuite.com' : 'feishu.cn'

    if (target?.kind === 'wiki') {
      const parent = await this.getWikiNode(target.token)
      const { node } = await this.call<{ node: NodeInfo }>(
        `wiki/v2/spaces/${encodeURIComponent(parent.space_id)}/nodes`,
        {
          title: cleanTitle,
          obj_type: 'docx',
          node_type: 'origin',
          parent_node_token: parent.node_token,
        },
      )
      if (!node || !FEISHU_TOKEN_RE.test(node.obj_token) || !FEISHU_TOKEN_RE.test(node.node_token)) {
        throw new FeishuMcpError('飞书知识库节点创建返回异常。')
      }
      return {
        documentId: node.obj_token,
        url: formatFeishuUrl({ host: target.host || defaultHost, kind: 'wiki', token: node.node_token }),
      }
    }

    if (target && target.kind !== 'folder') {
      throw new FeishuMcpError('保存位置必须是云空间文件夹或知识库节点（或留空默认建在应用根目录并自动分享给老板）。')
    }
    const payload: Record<string, string> = { title: cleanTitle }
    if (target?.token) payload.folder_token = target.token
    const { document } = await this.call<{ document: { document_id: string } }>('docx/v1/documents', payload)
    if (!document || !FEISHU_TOKEN_RE.test(document.document_id)) {
      throw new FeishuMcpError('飞书新建文档返回异常。')
    }
    return {
      documentId: document.document_id,
      url: formatFeishuUrl({ host: target?.host || defaultHost, kind: 'docx', token: document.document_id }),
    }
  }

  async appendBlocks(documentId: string, blocks: readonly FeishuDocxBlock[]): Promise<{ written: number, total: number, error?: string }> {
    if (!blocks.length) return { written: 0, total: 0 }
    const batches = chunkBlocks(blocks, 40)
    let written = 0
    for (const batch of batches) {
      this.signal?.throwIfAborted()
      try {
        const res = await this.call<{ children?: unknown[] }>(
          `docx/v1/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(documentId)}/children?document_revision_id=-1&client_token=${randomUUID()}`,
          { children: batch, index: -1 },
        )
        written += Array.isArray(res.children) ? res.children.length : batch.length
      } catch (err) {
        const msg = err instanceof Error ? err.message : '写入正文中断'
        return { written, total: blocks.length, error: msg }
      }
    }
    return { written, total: blocks.length }
  }

  async getRootFolderToken(): Promise<string> {
    const data = await this.call<{ token?: string }>('drive/explorer/v2/root_folder/meta')
    if (!data?.token || !FEISHU_TOKEN_RE.test(data.token)) {
      throw new FeishuMcpError('无法获取飞书应用根目录 Token。')
    }
    return data.token
  }

  async createFolder(name: string, parentFolder?: FeishuLink, shareWithBoss = true) {
    const cleanName = sanitizeTitle(name)
    if (!cleanName) throw new FeishuMcpError('文件夹名称不能为空（1–100 字）。')
    if (parentFolder && parentFolder.kind !== 'folder') {
      throw new FeishuMcpError('父级位置必须是飞书云空间文件夹链接或 folder_token。')
    }
    const data = await this.call<{ token?: string, url?: string }>('drive/v1/files/create_folder', {
      name: cleanName,
      folder_token: parentFolder?.token ?? '',
    })
    if (!data?.token || !FEISHU_TOKEN_RE.test(data.token)) {
      throw new FeishuMcpError('飞书新建文件夹返回异常。')
    }
    const defaultHost = this.account.feishuDomain === 'lark' ? 'larksuite.com' : 'feishu.cn'
    const parsedUrl = data.url ? extractFeishuLinks(data.url).find(l => l.token === data.token) : undefined
    const url = formatFeishuUrl(parsedUrl ?? { host: parentFolder?.host || defaultHost, kind: 'folder', token: data.token })
    const share = shareWithBoss
      ? await this.grantBossFullAccess(data.token, 'folder')
      : { granted: false, note: '已按请求跳过自动添加协作者。' }
    return {
      ok: true,
      folder_token: data.token,
      name: cleanName,
      url,
      shared_with_boss: share.granted,
      share_note: share.note,
      ...('missingScopes' in share && share.missingScopes?.length ? { missing_scopes: share.missingScopes } : {}),
      ...('applyUrl' in share && share.applyUrl ? { apply_url: share.applyUrl } : {}),
    }
  }

  async uploadFileToDrive(filePath: string, fileName: string, folderToken: string, shareWithBoss = true) {
    const bytes = readFileSync(filePath)
    const form = new FormData()
    form.append('file_name', fileName.slice(0, 250))
    form.append('parent_type', 'explorer')
    form.append('parent_node', folderToken)
    form.append('size', String(bytes.byteLength))
    form.append('file', new Blob([bytes]), fileName)
    const data = await this.callForm<{ file_token?: string }>('drive/v1/files/upload_all', form)
    if (!data?.file_token || !FEISHU_TOKEN_RE.test(data.file_token)) {
      throw new FeishuMcpError(`文件「${fileName}」上传返回异常。`)
    }
    const share = shareWithBoss
      ? await this.grantBossFullAccess(data.file_token, 'file')
      : { granted: false, note: '已按请求跳过自动添加协作者。' }
    const host = this.account.feishuDomain === 'lark' ? 'larksuite.com' : 'feishu.cn'
    return {
      ok: true,
      kind: 'file' as const,
      file_name: fileName,
      file_token: data.file_token,
      url: `https://${host}/file/${data.file_token}`,
      size: bytes.byteLength,
      shared_with_boss: share.granted,
      share_note: share.note,
    }
  }

  async insertLocalImage(documentId: string, imagePath: string, fileName: string): Promise<{ blockId: string, fileToken: string }> {
    // 官方三步插入飞书新版文档图片：1) 建空图片块 -> 2) 按 docx_image 上传素材到该块 -> 3) PATCH replace_image 绑定 token
    const created = await this.call<{ children?: Array<{ block_id?: string }> }>(
      `docx/v1/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(documentId)}/children?document_revision_id=-1&client_token=${randomUUID()}`,
      { children: [{ block_type: 27, image: {} }], index: -1 },
    )
    const imageBlockId = created.children?.[0]?.block_id
    if (!imageBlockId) throw new FeishuMcpError(`无法为图片「${fileName}」创建文档图片块。`)

    const bytes = readFileSync(imagePath)
    const form = new FormData()
    form.append('file_name', fileName.slice(0, 250))
    form.append('parent_type', 'docx_image')
    form.append('parent_node', imageBlockId)
    form.append('size', String(bytes.byteLength))
    form.append('file', new Blob([bytes]), fileName)
    const uploaded = await this.callForm<{ file_token?: string }>('drive/v1/medias/upload_all', form)
    if (!uploaded?.file_token) {
      throw new FeishuMcpError(`图片「${fileName}」上传素材未返回 file_token。`)
    }

    await this.call(
      `docx/v1/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(imageBlockId)}?document_revision_id=-1`,
      { replace_image: { token: uploaded.file_token } },
      'PATCH',
    )
    return { blockId: imageBlockId, fileToken: uploaded.file_token }
  }

  async writeMarkdownSegments(
    documentId: string,
    segments: readonly FeishuMarkdownSegment[],
    opts: { baseDir?: string, paceImages?: boolean } = {},
  ): Promise<{
    written: number
    total: number
    imagesUploaded: number
    imagesFailed: number
    embeddedImagePaths: string[]
    imageErrors: Array<{ src: string, error: string, missingScopes?: string[], applyUrl?: string }>
    error?: string
  }> {
    let written = 0
    let total = 0
    let imagesUploaded = 0
    let imagesFailed = 0
    const embeddedImagePaths: string[] = []
    const imageErrors: Array<{ src: string, error: string, missingScopes?: string[], applyUrl?: string }> = []

    for (const seg of segments) {
      this.signal?.throwIfAborted()
      if (seg.kind === 'blocks') {
        total += seg.blocks.length
        const res = await this.appendBlocks(documentId, seg.blocks)
        written += res.written
        if (res.error) {
          return { written, total, imagesUploaded, imagesFailed, embeddedImagePaths, imageErrors, error: res.error }
        }
        continue
      }

      // 图片节点
      if (!opts.baseDir) {
        const fallback: FeishuDocxBlock = /^https?:\/\//i.test(seg.src)
          ? { block_type: 2, text: { elements: [{ text_run: { content: seg.alt || seg.src, text_element_style: { link: { url: seg.src } } } }] } }
          : { block_type: 2, text: { elements: [{ text_run: { content: `[图片：${seg.alt || seg.src}]` } }] } }
        total += 1
        const res = await this.appendBlocks(documentId, [fallback])
        written += res.written
        if (res.error) {
          return { written, total, imagesUploaded, imagesFailed, embeddedImagePaths, imageErrors, error: res.error }
        }
        continue
      }

      if (imagesUploaded + imagesFailed >= MAX_MD_IMAGES) {
        imagesFailed++
        imageErrors.push({ src: seg.src, error: `单篇文档自动插图已达 ${MAX_MD_IMAGES} 张上限，已跳过后续图片` })
        continue
      }

      try {
        const localImg = resolveLocalImageRef(seg.src, opts.baseDir)
        if (!localImg) {
          // 远程 http/https 图片保留为可点链接块
          const linkBlock: FeishuDocxBlock = /^https?:\/\//i.test(seg.src)
            ? { block_type: 2, text: { elements: [{ text_run: { content: seg.alt || seg.src, text_element_style: { link: { url: seg.src } } } }] } }
            : { block_type: 2, text: { elements: [{ text_run: { content: `[图片：${seg.alt || seg.src}]` } }] } }
          total += 1
          const res = await this.appendBlocks(documentId, [linkBlock])
          written += res.written
          continue
        }
        total += 1
        if (opts.paceImages && imagesUploaded >= 2) await delay(360)
        await this.insertLocalImage(documentId, localImg.realPath, localImg.fileName)
        written += 1
        imagesUploaded += 1
        embeddedImagePaths.push(localImg.realPath)
      } catch (err) {
        imagesFailed++
        if (err instanceof FeishuMcpError) {
          imageErrors.push({
            src: seg.src,
            error: err.message,
            ...(err.missingScopes?.length ? { missingScopes: err.missingScopes } : {}),
            ...(err.applyUrl ? { applyUrl: err.applyUrl } : {}),
          })
        } else {
          imageErrors.push({ src: seg.src, error: err instanceof Error ? err.message : '图片上传失败' })
        }
        // 在原文位置保留占位说明，避免正文丢图信息
        await this.appendBlocks(documentId, [{
          block_type: 2,
          text: { elements: [{ text_run: { content: `[图片未上传：${seg.alt || seg.src}]` } }] },
        }]).catch(() => {})
      }
    }

    return { written, total, imagesUploaded, imagesFailed, embeddedImagePaths, imageErrors }
  }

  async grantBossFullAccess(
    token: string,
    resourceType: 'docx' | 'folder' | 'file' = 'docx',
  ): Promise<{ granted: boolean, note: string, missingScopes?: string[], applyUrl?: string }> {
    const bossId = this.account.bossOpenId?.trim() || ''
    if (!/^ou_[\w-]+$/.test(bossId)) {
      return { granted: false, note: '未配置有效的老板飞书 Open ID（ou_...），暂未自动添加协作者权限。' }
    }
    const label = resourceType === 'folder' ? '文件夹' : resourceType === 'file' ? '文件' : '文档'
    try {
      await this.call(
        `drive/v1/permissions/${encodeURIComponent(token)}/members?type=${resourceType}&need_notification=false`,
        {
          member_type: 'openid',
          member_id: bossId,
          perm: 'full_access',
          type: 'user',
        },
      )
      return { granted: true, note: `已自动为老板开通${label}完全管理权限（full_access），可直接打开和编辑。` }
    } catch (err) {
      if (err instanceof FeishuMcpError) {
        const scopes = err.missingScopes?.length ? err.missingScopes : ['drive:drive']
        return {
          granted: false,
          note: `${label}已创建，但自动给老板加协作者失败（${err.message}）。若点开提示无权限，请在飞书后台开通 drive:drive 或 docs:permission.member:create，或改保存到已共享的文件夹/知识库。`,
          missingScopes: scopes,
          applyUrl: err.applyUrl || buildApplyUrl(this.account.appId, scopes, this.account.feishuDomain),
        }
      }
      return {
        granted: false,
        note: `${label}已创建，但自动添加老板协作者权限未确认，请检查应用 drive:drive 权限或将${label}保存到共享文件夹。`,
      }
    }
  }

  async checkCopyPermission(documentId: string): Promise<boolean> {
    const r = await this.call<{ auth_result?: boolean }>(
      `drive/v1/permissions/${encodeURIComponent(documentId)}/members/auth?type=docx&action=copy`,
    )
    return r.auth_result === true
  }

  async copyDoc(sourceRef: FeishuLink, folderRef: FeishuLink, customName?: string) {
    if (folderRef.kind !== 'folder') {
      throw new FeishuMcpError('复制目标必须是飞书云空间文件夹链接或 folder_token。')
    }
    const sourceId = await this.resolveDocId(sourceRef)
    const allowed = await this.checkCopyPermission(sourceId).catch(() => true)
    if (!allowed) throw new FeishuMcpError('来源文档未授权复制，未创建副本。')
    const titleData = await this.call<{ document?: { title?: string } }>(`docx/v1/documents/${encodeURIComponent(sourceId)}`).catch(() => ({ document: undefined }))
    const finalName = sanitizeTitle(customName || `${titleData.document?.title || '未命名文档'} · 副本`)
    const { file } = await this.call<{ file: FileInfo }>(
      `drive/v1/files/${encodeURIComponent(sourceId)}/copy`,
      { name: finalName, type: 'docx', folder_token: folderRef.token },
    )
    if (!file || !FEISHU_TOKEN_RE.test(file.token) || file.token === sourceId) {
      throw new FeishuMcpError('飞书复制文档返回异常。')
    }
    const parsedUrl = file.url ? extractFeishuLinks(file.url).find(l => l.token === file.token) : undefined
    const docUrl = formatFeishuUrl(parsedUrl ?? { host: folderRef.host, kind: 'docx', token: file.token })
    const share = await this.grantBossFullAccess(file.token)
    return {
      ok: true,
      document_id: file.token,
      title: finalName,
      url: docUrl,
      shared_with_boss: share.granted,
      share_note: share.note,
    }
  }
}
