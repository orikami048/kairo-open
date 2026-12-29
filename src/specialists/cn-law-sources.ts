// 仅直连官方站点。接口参考 ZongziForu/cn-law-hub (Apache-2.0)，不调用外部检索服务。
const HOSTS = ['flk.npc.gov.cn', 'fgk.chinatax.gov.cn', 'www.chinatax.gov.cn']
export const OFFICIAL_LAW_ALLOWED_HOSTS: ReadonlySet<string> = new Set(HOSTS)

export interface OfficialLawRecord {
  source: 'npc' | 'chinatax'
  sourceName: string
  title: string
  docNumber: string
  issuer: string
  status: '现行有效' | '已修改' | '已废止' | '尚未生效' | '待复核'
  publishDate: string
  effectiveDate: string
  url: string
  verifiedAt: string
  snippet?: string
}

export interface OfficialLawVerifyResult {
  ok: boolean
  verifiedAt: string
  records: OfficialLawRecord[]
  warnings: string[]
  degraded: boolean
}

export interface OfficialLawVerifyOptions {
  http?: typeof fetch
  signal?: AbortSignal
  timeoutMs?: number
  maxPerQuery?: number
}

type SearchResult = { ok: boolean, records: OfficialLawRecord[], warning?: string }
type Row = Record<string, unknown>
const NPC = 'https://flk.npc.gov.cn'
const TAX = 'https://fgk.chinatax.gov.cn'
const SOURCE_NAMES = { npc: '国家法律法规数据库', chinatax: '国家税务总局政策法规库' }
const TAX_CODES = ['c100009', 'c100010', 'c102416', 'c100012']
const NPC_STATUS: Record<string, OfficialLawRecord['status']> = {
  '1': '已废止', '2': '已修改', '3': '现行有效', '4': '尚未生效',
}

class SourceError extends Error {}

export function isAllowedOfficialUrl(rawUrl: string): boolean {
  try {
    if (!/^https:\/\//i.test(rawUrl) || /[\x00-\x20\\\x7f]/.test(rawUrl)) return false
    const url = new URL(rawUrl)
    // 使用私有名单，避免调用方通过强转修改导出的 Set 来放宽限制。
    return url.protocol === 'https:' && HOSTS.includes(url.hostname) &&
      !url.username && !url.password && !url.port
  } catch {
    return false
  }
}

function officialUrl(raw: string, base: string): string {
  try {
    if (raw && !/[\x00-\x1f\\\x7f]/.test(raw)) {
      const url = new URL(raw, base).href
      if (isAllowedOfficialUrl(url)) return url
    }
  } catch { /* 统一拒绝不合法的地址 */ }
  throw new SourceError('已拦截非官方或不安全的链接（仅允许白名单 HTTPS 地址）')
}

function officialRecordUrl(raw: string, base: string): string {
  // 国家税务总局官方 JSON 的原文链接字段常带 http://，仅对白名单官方主机升级为 https://（出站请求与重定向仍严守纯 HTTPS）
  if (raw && /^http:\/\//i.test(raw) && !/[\x00-\x1f\\\x7f]/.test(raw)) {
    try {
      const parsed = new URL(raw)
      if (!parsed.username && !parsed.password && !parsed.port && OFFICIAL_LAW_ALLOWED_HOSTS.has(parsed.hostname.toLowerCase())) {
        parsed.protocol = 'https:'
        return officialUrl(parsed.href, base)
      }
    } catch { /* 交由 officialUrl 统一拒绝 */ }
  }
  return officialUrl(raw, base)
}

// 每个栏目共用一次超时预算，包含发现、回退、重定向及正文读取。
async function timed<T>(opts: OfficialLawVerifyOptions, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const timeout = new AbortController()
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout.signal]) : timeout.signal
  const timer = setTimeout(() => timeout.abort(), opts.timeoutMs ?? 8000)
  // 即使注入的 http 不响应 signal 也要及时返回。
  let onAbort: (() => void) | undefined
  const cancellation = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    signal.throwIfAborted()
    return await Promise.race([work(signal), cancellation])
  } catch (err) {
    if (signal.aborted) throw new SourceError(timeout.signal.aborted ? '请求超时' : '请求已取消')
    throw err
  } finally {
    clearTimeout(timer)
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}

async function readBody(response: Response): Promise<string> {
  if (!response.body) return ''
  const decoder = new TextDecoder()
  let text = ''
  let bytes = 0
  for await (const chunk of response.body) {
    bytes += chunk.byteLength
    if (bytes > 4 * 1024 * 1024) throw new SourceError('官方响应过大')
    text += decoder.decode(chunk, { stream: true })
  }
  return text + decoder.decode()
}

async function request(http: typeof fetch, signal: AbortSignal, url: string, init: RequestInit = {}): Promise<string> {
  for (let hops = 0; ; hops++) {
    signal.throwIfAborted()
    if (!isAllowedOfficialUrl(url)) throw new SourceError('已拦截白名单外的官方核验地址')
    const response = await http(url, { ...init, signal, redirect: 'manual', credentials: 'omit' })
    if (response.status === 200) return readBody(response)
    void response.body?.cancel().catch(() => {})
    if (response.status < 300 || response.status >= 400) throw new SourceError(`HTTP ${response.status}`)
    const location = response.headers.get('location')
    if (!location) throw new SourceError('重定向缺少目标地址')
    url = officialUrl(location, url)
    if (hops >= 2) throw new SourceError('重定向超过两次')
    if (response.status === 303 || ([301, 302].includes(response.status) && init.method === 'POST')) init = {}
  }
}

function isRow(value: unknown): value is Row {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function rowsFrom(text: string): Row[] {
  if (/^\s*</.test(text)) throw new SourceError('官方接口返回 HTML 页面，可能遇到访问验证')
  let data: unknown
  try { data = JSON.parse(text) } catch { throw new SourceError('官方接口 JSON 解析失败') }
  // 两站均有嵌套分页格式，例如 result.data、data.rows、results.data.results。
  function findList(value: unknown, depth: number): Row[] | undefined {
    if (Array.isArray(value)) return value.filter(isRow)
    if (depth === 0 || !isRow(value)) return
    for (const key of ['rows', 'list', 'records', 'results', 'result', 'data', 'items']) {
      const rows = findList(value[key], depth - 1)
      if (rows) return rows
    }
  }
  const rows = findList(data, 5)
  if (!rows || (isRow(data) && data.success === false)) throw new SourceError('官方接口未返回可识别的列表')
  return rows
}

function field(row: Row, ...keys: string[]): string {
  for (const key of keys) {
    const value = row[key]
    if (typeof value === 'number') return String(value)
    if (typeof value !== 'string') continue
    const text = value.replace(/<[^<>]*>/g, '').replaceAll('&nbsp;', ' ').replaceAll('&amp;', '&').trim()
    if (text) return text
  }
  return ''
}

function statusOf(value: string, npc: boolean): OfficialLawRecord['status'] {
  if (npc && Object.hasOwn(NPC_STATUS, value)) return NPC_STATUS[value]!
  switch (value) {
    case '全文有效': case '有效': case '现行有效': return '现行有效'
    case '全文失效': case '全文废止': case '废止': case '已废止': return '已废止'
    case '已修改': case '已修订': return '已修改'
    case '尚未生效': case '未生效': return '尚未生效'
    default: return '待复核'
  }
}

function limitFor(opts: OfficialLawVerifyOptions) {
  return Math.max(1, Math.min(100, Math.trunc(opts.maxPerQuery ?? 5) || 5))
}

function reason(err: unknown) {
  return err instanceof SourceError ? err.message : '网络请求失败'
}

function fail(message: string): SearchResult {
  return { ok: false, records: [], warning: message + '，请到官方网站人工复核。' }
}

function unique(records: OfficialLawRecord[], limit: number) {
  const seen = new Set<string>()
  return records.filter(record => {
    const key = record.source + ':' + (record.url || record.title)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  }).slice(0, limit)
}

export async function searchNpcLaws(keyword: string, opts: OfficialLawVerifyOptions = {}): Promise<SearchResult> {
  if (!keyword.trim()) return fail('法律检索关键词为空')
  try {
    const pageSize = limitFor(opts)
    const text = await timed(opts, signal => request(opts.http ?? fetch, signal, NPC + '/law-search/search/list', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Referer: NPC + '/' },
      body: JSON.stringify({
        searchRange: 1, sxrq: [], gbrq: [], sxx: [3], searchType: 2, xgzlSearch: false,
        searchContent: keyword.trim(), orderByParam: { order: '-1', sort: '' },
        flfgCodeId: [], zdjgCodeId: [], gbrqYear: [], pageNum: 1, pageSize,
      }),
    }))
    const verifiedAt = new Date().toISOString()
    const records: OfficialLawRecord[] = []
    let warning = ''
    for (const row of rowsFrom(text)) {
      const title = field(row, 'title', 'name')
      const id = field(row, 'bbbs', 'id')
      const link = field(row, 'url', 'detailUrl', 'href') || (id ? '/detail2.html?Id=' + encodeURIComponent(id) : '')
      try {
        if (!title) throw new SourceError('法律记录缺少标题')
        records.push({
          source: 'npc', sourceName: SOURCE_NAMES.npc, title,
          docNumber: field(row, 'wh', 'fwzh', 'docNumber', 'document_number'),
          issuer: field(row, 'zdjgName', 'office', 'issuer'),
          status: statusOf(field(row, 'sxx', 'status'), true),
          publishDate: field(row, 'gbrq', 'publish', 'publishDate'),
          effectiveDate: field(row, 'sxrq', 'expiry', 'effectiveDate'),
          url: officialUrl(link, NPC), verifiedAt,
        })
      } catch (err) { warning = reason(err) }
    }
    if (warning && !records.length) return fail(warning)
    return { ok: true, records: unique(records, pageSize), ...(warning ? { warning: warning + '，请复核。' } : {}) }
  } catch (err) {
    return fail(SOURCE_NAMES.npc + '核验失败，' + reason(err))
  }
}

// 缓存仅限栏目 ID，各 http 实例独立，政策和效力信息每轮重新获取。
const channels = new WeakMap<typeof fetch, Map<string, { id: string, expires: number }>>()

function extractChannel(html: string, code: string): string {
  const assignment = /["']?\bchannelId["']?\s*[:=]\s*["']?([a-z\d_-]{1,128})/i
  const input = /(?:name|id)=["']channelId["'][^>]*?\bvalue=["']([a-z\d_-]{1,128})/i
  const tag = html.match(new RegExp(`<[^>]*\\b${code}\\b[^>]*>`, 'i'))?.[0]
  const id = tag?.match(assignment)?.[1] ?? html.match(assignment)?.[1] ?? html.match(input)?.[1]
  if (!id || /^(?:null|undefined)$/i.test(id)) throw new SourceError('未找到税务栏目编号，可能遇到访问验证')
  return id
}

async function loadTaxSection(code: string, http: typeof fetch, signal: AbortSignal) {
  let cache = channels.get(http)
  if (!cache) {
    cache = new Map()
    channels.set(http, cache)
  }
  const page = `${TAX}/zcfgk/${code}/listflfg.html`
  const cached = cache.get(code)
  const cacheHit = cached && cached.expires > Date.now()
  let id = cacheHit ? cached.id : ''
  let warning = ''
  if (!id) {
    try {
      id = extractChannel(await request(http, signal, page), code)
    } catch (err) {
      signal.throwIfAborted()
      warning = `${code} 栏目页${reason(err)}，已回退到税务总局首页`
      try {
        id = extractChannel(await request(http, signal, TAX + '/'), code)
      } catch (fallbackError) {
        throw new SourceError(`${warning}，首页${reason(fallbackError)}`)
      }
    }
  }
  const text = await request(http, signal, 'https://www.chinatax.gov.cn/getFileListByCodeId', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      Accept: 'application/json', Referer: page, Origin: TAX,
    },
    body: new URLSearchParams({ codeId: '', channelId: id, page: '1', size: '100' }).toString(),
  })
  const rows = rowsFrom(text)
  signal.throwIfAborted()
  // 首页的通用编号可能与栏目不一致，不让降级结果污染之后的查询。
  if (!warning && !cacheHit) {
    cache.set(code, { id, expires: Date.now() + 30 * 60_000 })
  }
  return { page, rows, warning }
}

function taxMetadata(row: Row): Row {
  const meta: Row = Object.create(null)
  if (Array.isArray(row.domainMetaList)) {
    for (const domain of row.domainMetaList) {
      if (!isRow(domain) || !Array.isArray(domain.resultList)) continue
      for (const item of domain.resultList) {
        if (!isRow(item)) continue
        const key = field(item, 'name', 'metadataName', 'metaName', 'fieldName', 'key', 'codeId')
        if (key) meta[key] = field(item, 'value', 'metadataValue', 'metaValue', 'fieldValue', 'content')
      }
    }
  }
  return { ...meta, ...row }
}

async function fetchTaxList(opts: OfficialLawVerifyOptions): Promise<SearchResult> {
  const sections = await Promise.allSettled(TAX_CODES.map(code =>
    timed(opts, signal => loadTaxSection(code, opts.http ?? fetch, signal))))
  const records: OfficialLawRecord[] = []
  const warnings = new Set<string>()
  const verifiedAt = new Date().toISOString()
  for (const [i, section] of sections.entries()) {
    if (section.status === 'rejected') {
      warnings.add(`${TAX_CODES[i]} 核验失败，${reason(section.reason)}`)
      continue
    }
    const { page, rows, warning } = section.value
    if (warning) warnings.add(warning)
    for (const raw of rows) {
      const row = taxMetadata(raw)
      const title = field(row, 'title', 'titleHtml', 'name')
      try {
        if (!title) throw new SourceError('税务记录缺少标题')
        const url = officialRecordUrl(field(row, 'url', 'link', 'href', 'fileUrl', 'contentUrl'), page)
        records.push({
          source: 'chinatax', sourceName: SOURCE_NAMES.chinatax, title, url, verifiedAt,
          docNumber: field(row, 'wh', 'document_number', 'docNumber', 'fwzh', '文号', '发文字号'),
          issuer: field(row, 'fwjg', 'issuer', 'office', 'publishOrg', 'issuing_authority', '发文机关', '发文单位', '发文机构', '发布机构'),
          publishDate: field(row, 'cwrq', 'publishDate', 'publishTime', 'publish', 'publish_date', 'date', '成文日期'),
          effectiveDate: field(row, 'sxrq', 'effectiveDate', '施行日期', '生效日期'),
          status: statusOf(field(row, 'yxzt', 'xlzt', 'sxx', '效力状态', '时效性', '有效性', 'validity', 'status'), false),
        })
      } catch (err) { warnings.add(reason(err)) }
    }
  }
  if (!warnings.size) return { ok: true, records }
  const warning = SOURCE_NAMES.chinatax + '，' + [...warnings].join('；')
  return records.length ? { ok: true, records, warning: warning + '，请人工复核。' } : fail(warning)
}

function filterTax(list: SearchResult, keyword: string, opts: OfficialLawVerifyOptions): SearchResult {
  const normalize = (text: string) => text.normalize('NFKC').replace(/\s+/g, '').toLowerCase()
  const term = normalize(keyword)
  const matches = list.records.filter(r => normalize(r.title).includes(term) || normalize(r.docNumber).includes(term))
  return { ...list, records: unique(matches, limitFor(opts)) }
}

export async function searchChinaTaxPolicies(keyword: string, opts: OfficialLawVerifyOptions = {}): Promise<SearchResult> {
  if (!keyword.trim()) return fail('税务检索关键词为空')
  return filterTax(await fetchTaxList(opts), keyword, opts)
}

export async function verifySpecialistOfficialSources(
  input: { specialistId: string, keywords: readonly string[] },
  opts: OfficialLawVerifyOptions = {},
): Promise<OfficialLawVerifyResult> {
  const keywords = [...new Set(input.keywords.map(word => word.trim()).filter(Boolean))]
  const finance = input.specialistId === 'cn-finance'
  const warnings = new Set<string>()
  const hits: OfficialLawRecord[] = []
  if (!keywords.length || (!finance && input.specialistId !== 'cn-legal')) {
    warnings.add('缺少检索关键词或不支持该专业助手，请到官方网站人工复核。')
  } else {
    const taxTerms = new Set(keywords.filter(word => finance || /税|发票/.test(word)))
    // 同一轮仅下载一次四个栏目，所有关键词在本地分别匹配。
    const tax = taxTerms.size ? fetchTaxList(opts) : undefined
    function collect(source: OfficialLawRecord['source'], term: string, result: SearchResult) {
      if (result.warning) warnings.add(result.warning)
      if (!result.ok || !result.records.length) {
        const issue = result.ok ? '未检索到匹配记录' : '核验未完成'
        warnings.add(`${SOURCE_NAMES[source]}对“${term}”${issue}，请到官方网站人工复核。`)
      }
      hits.push(...result.records)
    }
    // 两站并行，人大检索每批至多三个请求，按输入顺序合并两站结果。
    for (let i = 0; i < keywords.length; i += 3) {
      const batch = keywords.slice(i, i + 3)
      const [npc, taxList] = await Promise.all([Promise.all(batch.map(term => searchNpcLaws(term, opts))), tax])
      for (const [index, term] of batch.entries()) {
        collect('npc', term, npc[index]!)
        if (taxList && taxTerms.has(term)) collect('chinatax', term, filterTax(taxList, term, opts))
      }
      if (opts.signal?.aborted) break
    }
  }
  const records = unique(hits, 20)
  return {
    ok: records.length > 0, verifiedAt: new Date().toISOString(), records,
    warnings: [...warnings], degraded: warnings.size > 0,
  }
}
