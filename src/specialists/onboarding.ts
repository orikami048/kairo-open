import type { AgentRunner, CodexEffort, Engine } from '../codex.ts'
import type { SpecialistRegistry } from './registry.ts'
import type {
  SpecialistDetail,
  SpecialistGrillQuestion,
  SpecialistGrillSession,
  SpecialistLearningProgress,
  SpecialistManifest,
} from './types.ts'

export interface OfficialLawRecordLike {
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

export interface OfficialLawVerifyResultLike {
  ok: boolean
  verifiedAt: string
  records: OfficialLawRecordLike[]
  warnings: string[]
  degraded: boolean
}

export type OfficialLawVerifier = (
  input: { specialistId: string, keywords: readonly string[] },
  opts?: { signal?: AbortSignal, timeoutMs?: number, maxPerQuery?: number },
) => Promise<OfficialLawVerifyResultLike>

export interface DesensitizedProfile {
  specialistId: string
  industry: string
  region: string
  traits: Record<string, string>
  keywords: string[]
  redactedCount: number
}

export interface SpecialistOnboardingDeps {
  registry: SpecialistRegistry
  runner: AgentRunner
  baseDir: string
  getOwner: () => string
  getAccountId: () => string
  getEngineConfig: (engine: Engine) => { effort?: CodexEffort, cwd?: string, timeoutMs?: number }
  verifyOfficialSources?: OfficialLawVerifier
  update: (reason: string) => void
}

const REDLINE_MAX_BYTES = 4 * 1024

const GRILL_PLAYBOOKS: Record<string, Omit<SpecialistGrillQuestion, 'step'>[]> = {
  'cn-legal': [
    {
      id: 'industry',
      title: '行业与核心交易结构',
      prompt: '公司主营什么业务？最常签的是销售合同、项目开发/工程合同、采购合同还是订阅服务？',
      placeholder: '例如：B2B 软件 SaaS 订阅 + 定制项目交付',
      chips: ['软件/SaaS订阅', '工程/项目制交付', '电商/品牌贸易', '制造/供应链采购', '专业服务/咨询'],
    },
    {
      id: 'region',
      title: '注册城市与司法管辖地',
      prompt: '公司注册在哪个城市和行政区？（决定劳动仲裁裁审口径与合同首选管辖法院）',
      placeholder: '例如：广东深圳南山区 / 浙江杭州余杭区',
      chips: ['广东深圳', '浙江杭州', '上海', '北京', '广东广州', '江苏苏州'],
    },
    {
      id: 'entity',
      title: '公司主体与新《公司法》实缴情况',
      prompt: '主体类型是什么？有几位股东？是否存在认缴未实缴（5 年过渡期）或股权代持/期权池？',
      placeholder: '例如：有限责任公司，2 位创始人，认缴 200 万待实缴',
      chips: ['有限责任公司（已实缴）', '有限责任公司（认缴待实缴）', '有期权池/股权代持', '一人有限责任公司', '合伙企业/个体户'],
    },
    {
      id: 'team',
      title: '团队规模与用工方式',
      prompt: '团队大概多少人？全职、外包、兼职比例如何，有没有销售提成、试用期或竞业限制岗位？',
      placeholder: '例如：25 人全职 + 5 名外包，销售岗有提成方案',
      chips: ['10人以内初创', '10–50人全职', '全职+外包/兼职混用', '含销售提成/绩效岗', '关注离职补偿与仲裁风险'],
    },
    {
      id: 'focus',
      title: '老板谈判底线与高危痛点',
      prompt: '过往最怕踩哪些坑，或者你定死的签约红线是什么？（可多选点选后再补充）',
      placeholder: '例如：拒绝背靠背付款、赔偿上限不超合同额、客户逾期回款催收',
      chips: ['赔偿上限不超合同额', '拒绝背靠背/超30天账期', '严禁默示验收/必须书面签收', '背景知识产权归我方', '管辖优先我方所在地法院'],
    },
  ],
  'cn-finance': [
    {
      id: 'industry',
      title: '行业与成本进项结构',
      prompt: '公司靠什么赚钱？核心支出里人力、货品采购、工程分包还是广告投流占比最高？',
      placeholder: '例如：技术服务为主，人力成本占 70%，进项票很少',
      chips: ['人力占比高（缺进项票）', '贸易经销（进销项匹配）', '工程/项目分包', '电商平台（投流与扣点高）', '研发制造（物料设备进项）'],
    },
    {
      id: 'region',
      title: '注册城市、园区与企业资质',
      prompt: '公司注册在哪个城市/园区？当前是否具备小微、高新技术企业或科技型中小企业资质？',
      placeholder: '例如：浙江杭州滨江区，小微企业 + 科技型中小企业',
      chips: ['小微企业', '高新技术企业', '科技型中小企业', '软件/双软企业', '普通商贸/服务企业'],
    },
    {
      id: 'taxpayer',
      title: '纳税人身份与开票税率',
      prompt: '当前是一般纳税人还是小规模纳税人？平时主要开哪档税率（1%/3%/6%/9%/13%）的数电票？',
      placeholder: '例如：一般纳税人，主要开 6% 现代服务数电专票',
      chips: ['一般纳税人（6%服务）', '一般纳税人（13%货物）', '一般纳税人（9%工程/运输）', '小规模纳税人（1%/3%）', '数电专票+普票混开'],
    },
    {
      id: 'scale',
      title: '月流水区间与现金安全线',
      prompt: '大致月均营收区间是多少？（填区间即可，无需精确数字）希望守住几个月刚性支出作为安全现金垫？',
      placeholder: '例如：月流水 50–100 万，守住 3 个月工资房租安全垫',
      chips: ['月流水30万以内', '月流水30–100万', '月流水100–500万', '月流水500万以上', '守住3个月安全现金垫'],
    },
    {
      id: 'focus',
      title: '当前最头疼的财税与资金痛点',
      prompt: '你最想让财务助手先帮你守死哪些隐患？（可多选点选）',
      placeholder: '例如：报价算不清含税真毛利、无票支出、公转私税负与回款预警',
      chips: ['报价算不清含税真实毛利', '无票支出/白条入账隐患', '公转私与老板分红税负', '应收账款回款与现金流预警', '采购比价与员工报销把关'],
    },
  ],
}

const PII_PATTERNS: ReadonlyArray<{ re: RegExp, mask: string }> = [
  // 18 位统一社会信用代码
  { re: /\b[0-9A-HJ-NPQRTUWXY]{2}\d{6}[0-9A-HJ-NPQRTUWXY]{10}\b/g, mask: '[已脱敏税号]' },
  // 18 位中国居民身份证号
  { re: /(?<!\d)\d{17}[\dXx](?!\d)/g, mask: '[已脱敏证件号]' },
  // 16-19 位银行卡/对公账号
  { re: /(?<!\d)\d{16,19}(?!\d)/g, mask: '[已脱敏账号]' },
  // 中国大陆手机号
  { re: /(?<!\d)1[3-9]\d{9}(?!\d)/g, mask: '[已脱敏手机号]' },
  // 邮箱
  { re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, mask: '[已脱敏邮箱]' },
  // 明确企业工商全称（保留“有限责任公司”等主体类型词，去除前置具体商号）
  {
    re: /([\u4e00-\u9fa5]{2,16})(有限责任公司|股份有限公司|有限公司|集团公司|合伙企业)/g,
    mask: '某$2',
  },
  // 英文企业名称
  {
    re: /\b[A-Z][A-Za-z0-9&.,' -]{1,48}\s+(?:Co\.,?\s*Ltd\.?|Ltd\.?|LLC|Inc\.?|Corp\.?|Corporation|Limited|Group|Holdings)\b/gi,
    mask: '[已脱敏英文公司名]',
  },
  // 本机路径
  {
    re: /(?:[A-Za-z]:\\|\/Users\/|\/home\/)[^\s，。；、"'<>|]{2,120}/g,
    mask: '[已脱敏本地路径]',
  },
]

export function sanitizeTextForExternalLearning(raw: string): { text: string, count: number } {
  let out = String(raw || '').trim()
  let count = 0
  for (const { re, mask } of PII_PATTERNS) {
    out = out.replace(re, match => {
      // 避免把纯主体类型描述（如“一人有限责任公司”“普通有限责任公司”）误脱敏
      if (mask === '某$2' && /^(?:一人|普通|国内|中国|民营|科技|商贸|外资|合资|自然人独资)?(?:有限责任公司|股份有限公司|有限公司|集团公司|合伙企业)$/.test(match)) {
        return match
      }
      count++
      return match.replace(re, mask)
    })
  }
  return { text: out, count }
}

export function buildOfficialSearchKeywords(specialistId: string, traits: Record<string, string>): string[] {
  const joined = Object.values(traits).join(' ')
  const keywords = new Set<string>()
  if (specialistId === 'cn-legal') {
    keywords.add('公司法')
    keywords.add('劳动合同法')
    keywords.add('民法典')
    if (/软件|SaaS|开发|知识|版权|IP/i.test(joined)) keywords.add('著作权法')
    if (/电商|跨境|网店|平台/i.test(joined)) keywords.add('电子商务法')
    if (/工程|建筑|施工|分包/i.test(joined)) keywords.add('建筑法')
  } else if (specialistId === 'cn-finance') {
    keywords.add('增值税')
    keywords.add('企业所得税')
    keywords.add('小微企业')
    if (/高新|科技|研发|软件/i.test(joined)) keywords.add('研发费用加计扣除')
    if (/发票|数电|无票|白条/i.test(joined)) keywords.add('发票管理办法')
    if (/社保|工资|个税|分红/i.test(joined)) keywords.add('个人所得税')
  } else {
    keywords.add('公司法')
    keywords.add('民法典')
  }
  return [...keywords].slice(0, 5)
}

export function desensitizeProfileForLearning(
  specialistId: string,
  answers: Record<string, string>,
): DesensitizedProfile {
  const traits: Record<string, string> = {}
  let redactedCount = 0
  for (const [k, v] of Object.entries(answers)) {
    if (!v || !v.trim()) continue
    const clean = sanitizeTextForExternalLearning(v)
    traits[k] = clean.text.slice(0, 240)
    redactedCount += clean.count
  }
  const industry = traits.industry || '通用中小企业'
  const region = traits.region || '中国内地（具体城市待补全）'
  const keywords = buildOfficialSearchKeywords(specialistId, traits)
  return { specialistId, industry, region, traits, keywords, redactedCount }
}

export function enforceRedlineByteCap(markdown: string, maxBytes = REDLINE_MAX_BYTES - 6): string {
  const sanitized = sanitizeTextForExternalLearning(markdown).text.replace(/\r\n/g, '\n').trim()
  if (Buffer.byteLength(sanitized, 'utf8') <= maxBytes) return sanitized
  const footer = '\n\n> （已自动精简至 4 KB 上限，细则见 02-地区与行业法规政策.md）'
  const budget = maxBytes - Buffer.byteLength(footer, 'utf8')
  const lines = sanitized.split('\n')
  const kept: string[] = []
  let used = 0
  for (const line of lines) {
    const add = Buffer.byteLength((kept.length ? '\n' : '') + line, 'utf8')
    if (used + add > budget) break
    kept.push(line)
    used += add
  }
  let body = kept.join('\n').trimEnd()
  if (!body) {
    // 单行超长时按完整 Unicode 码点安全截断（不拆代理对）
    let acc = ''
    for (const ch of sanitized) {
      if (Buffer.byteLength(acc + ch, 'utf8') > budget) break
      acc += ch
    }
    body = acc.trimEnd()
  }
  return body + footer
}

function capUtf8Markdown(markdown: string, maxBytes: number): string {
  const clean = markdown.replace(/\r\n/g, '\n').trimEnd()
  if (Buffer.byteLength(clean, 'utf8') <= maxBytes) return clean
  const footer = '\n\n> （法规政策文档已自动精简至 32 KB 上限）'
  const budget = Math.max(512, maxBytes - Buffer.byteLength(footer, 'utf8'))
  let acc = ''
  let used = 0
  for (const ch of clean) {
    const add = Buffer.byteLength(ch, 'utf8')
    if (used + add > budget) break
    acc += ch
    used += add
  }
  return acc.trimEnd() + footer
}

function extractJsonObject(raw: string): { policyDoc?: string, redlineDoc?: string } | null {
  const text = String(raw || '').trim()
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fenced ? fenced[1].trim() : text
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1)) as Record<string, unknown>
    const policyDoc = typeof parsed.policyDoc === 'string' && parsed.policyDoc.trim() ? parsed.policyDoc.trim() : undefined
    const redlineDoc = typeof parsed.redlineDoc === 'string' && parsed.redlineDoc.trim() ? parsed.redlineDoc.trim() : undefined
    if (!policyDoc && !redlineDoc) return null
    return { policyDoc, redlineDoc }
  } catch {
    return null
  }
}

function formatOfficialRecordsTable(records: readonly OfficialLawRecordLike[], today: string): string {
  if (!records.length) {
    return '> 本轮未能直连拉取到官方法源条目，以下条款均已标注「待复核」，请结合全国人大网（flk.npc.gov.cn）或国家税务总局法规库（fgk.chinatax.gov.cn）人工确认。\n'
  }
  const rows = records.slice(0, 14).map(r => {
    const title = r.title.replace(/\|/g, '｜')
    const docNo = (r.docNumber || '—').replace(/\|/g, '｜')
    const status = r.status || '待复核'
    const source = r.url ? `[${r.sourceName}](${r.url})` : r.sourceName
    return `| ${title} | ${docNo} | ${status} | ${source} | ${r.verifiedAt || today} |`
  })
  return [
    '| 法规/政策名称 | 文号 | 效力状态 | 官方来源 | 核验日期 |',
    '| :--- | :--- | :--- | :--- | :--- |',
    ...rows,
    '',
  ].join('\n')
}

function buildBaselineDocs(
  detail: SpecialistDetail,
  profile: DesensitizedProfile,
  verify: OfficialLawVerifyResultLike,
  today: string,
): { policyDoc: string, redlineDoc: string } {
  const isLegal = detail.id === 'cn-legal'
  const verifiedBlock = formatOfficialRecordsTable(verify.records, today)
  const warnLines = verify.warnings.length
    ? verify.warnings.map(w => `- ${w}`).join('\n')
    : '- 地方区级/园区补贴、地方法院/仲裁委最新裁审口径与当年社保基数仍需按本地官方通知复核。'

  const policyDoc = isLegal
    ? [
        `# ${detail.name} · 地区与行业法规政策`,
        '',
        `> 适用画像：${profile.region} · ${profile.industry} · 核验日期：${today} · 来源模式：${verify.degraded ? '官源降级/需复核' : '官方法源核验'}`,
        '',
        '## 一、官方法源直连核验清单',
        verifiedBlock,
        '## 二、2026 年高频法律与合规实务要点',
        '1. **新《公司法》（2024 年 7 月 1 日施行）存量出资过渡期**：存量有限责任公司须按国务院配套过渡期规定逐步调整认缴出资期限至 5 年内，避免股东失权、加速到期与连带责任。',
        '2. **《民法典》合同编与应收回款**：警惕大企业“背靠背”付款条款效力限制；交付验收必须约定明确验收期与逾期默示验收，并提前固化微信/飞书/签收单证据。',
        `3. **${profile.region} 劳动用工与裁审口径**：入职 1 个月内必须签书面劳动合同，明确岗位职责、绩效与试用期录用条件；离职协商需按当地月社平工资封顶基数核对 N / N+1 / 2N。`,
        '',
        '## 三、待人工复核项',
        warnLines,
        `- 请核对 ${profile.region} 当年最新社平工资封顶基数、劳动仲裁院对年终奖与加班费的具体裁判口径。`,
      ].join('\n')
    : [
        `# ${detail.name} · 地区与行业财税政策`,
        '',
        `> 适用画像：${profile.region} · ${profile.industry} · ${profile.traits.taxpayer || '纳税人身份待补全'} · 核验日期：${today} · 来源模式：${verify.degraded ? '官源降级/需复核' : '官方法源核验'}`,
        '',
        '## 一、官方法源直连核验清单',
        verifiedBlock,
        '## 二、2026 年核心财税口径与实操重点',
        '1. **新《增值税法》（2026 年 1 月 1 日施行）及实施条例**：报价与采购必须先统一含税/不含税口径，核验专票抵扣链条与视同应税交易边界。',
        '2. **小微企业所得税与“六税两费”**：核验从业人数、资产总额与年度应纳税所得额三项条件是否同时达标，避免年末超标触发税负陡增。',
        '3. **数电发票与金税四期红线**：严格保持“合同流、资金流、发票流”三流一致；禁止买票/虚开、禁止无凭证长期公转私。',
        '',
        '## 三、待人工复核项',
        warnLines,
        `- 请结合 ${profile.region} 主管税务机关与园区管委会当年最新公告，复核高企/研发加计扣除、地方财政返还与社保缴费基数上下限。`,
      ].join('\n')

  const redlineDoc = isLegal
    ? [
        `# ${detail.shortName} · 红线审查清单（≤4KB）`,
        '',
        '## P0 一票否决红线（命中必须拦停修改）',
        '- **无限连带/无上限赔偿**：我方累计违约赔偿必须封顶在合同总额或已收款内，排除间接损失。',
        '- **无期限验收/背靠背付款**：拒绝“甲方满意为准”及“甲方收到终端客户回款后才付款”。',
        '- **先票后款无保护**：若必须先开票，须注明“发票仅作结算凭证，不代表款项已收讫”。',
        '- **背景知识产权流失**：我方既有软件/模板/方法论归我方，定制成果须全款付清后交付授权。',
        '',
        '## P1 必谈替换底线',
        `- **争议管辖**：优先约定 ${profile.region} 我方所在地法院，避免异地高成本应诉。`,
        '- **逾期救济**：对方逾期超 15 日，我方有权暂停交付/服务且顺延工期，不构成违约。',
        '- **劳动用工**：入职即签书面合同并留存录用条件、签收记录与绩效考核依据。',
        '',
        '## P2 必做留痕动作',
        '- 重大变更、验收确认、催款通知均须通过书面/邮箱/飞书或合同约定送达地址留痕。',
      ].join('\n')
    : [
        `# ${detail.shortName} · 红线审查清单（≤4KB）`,
        '',
        '## P0 一票否决红线（命中必须拦停核查）',
        '- **三流不一致**：合同方、收款方、开票方不一致且无合规书面委托说明，严禁直接打款。',
        '- **虚开/买票/白条入账**：严禁无真实交易背景开票或用不合规白条顶账。',
        '- **公转私无凭证**：严禁个人卡长期收公司货款或无合规依据大额公转私。',
        '- **现金跑道告警**：预计可用现金跌破 3 个月刚性支出（工资/社保/房租/税费）时立刻亮红灯。',
        '',
        '## P1 必核口径与算账底线',
        '- **报价五层穿透**：必须换算不含税收入、增值税净负（缺进项按实扣减）、附加税、含社保人力与账期资金成本。',
        '- **采购与报销**：逐笔核对含税/不含税、运费/安装漏项、发票类型（专票/普票）与历史同品单价。',
        '',
        '## P2 必做凭证留痕',
        '- 每一笔付款绑定合同/审批单/验收证据/数电发票；涉税优惠留存完整备查资料。',
      ].join('\n')

  return { policyDoc, redlineDoc: enforceRedlineByteCap(redlineDoc) }
}

function grillQuestionsFor(manifest: SpecialistManifest): SpecialistGrillQuestion[] {
  const preset = GRILL_PLAYBOOKS[manifest.id]
  if (preset) {
    return preset.map((q, idx) => ({ ...q, step: idx + 1 }))
  }
  return manifest.onboarding.questions.slice(0, 5).map((q, idx) => ({
    id: q.id,
    step: idx + 1,
    title: q.label,
    prompt: q.label,
    placeholder: q.placeholder || '',
    chips: [],
  }))
}

export class SpecialistOnboardingManager {
  private readonly deps: SpecialistOnboardingDeps
  private readonly grills = new Map<string, SpecialistGrillSession>()
  private readonly learningJobs = new Map<string, {
    controller: AbortController
    progress: SpecialistLearningProgress
    promise: Promise<void>
  }>()
  private closed = false

  constructor(deps: SpecialistOnboardingDeps) {
    this.deps = deps
  }

  private scopeKey(owner: string, accountId: string, specialistId: string): string {
    return `${owner}:${accountId}:${specialistId}`
  }

  getGrill(owner: string, accountId: string, specialistId: string): SpecialistGrillSession | null {
    const session = this.grills.get(this.scopeKey(owner, accountId, specialistId))
    return session ? { ...session, answers: { ...session.answers }, history: [...session.history] } : null
  }

  getLearning(owner: string, accountId: string, specialistId: string): SpecialistLearningProgress | null {
    const job = this.learningJobs.get(this.scopeKey(owner, accountId, specialistId))
    return job ? { ...job.progress } : null
  }

  startGrill(owner: string, accountId: string, specialistId: string): SpecialistGrillSession {
    const def = this.deps.registry.definition(specialistId)
    if (!def) throw new Error(`未找到专业助手：${specialistId}`)
    const questions = grillQuestionsFor(def.manifest)
    const prevProfile = this.deps.registry.readProfile(owner, accountId, specialistId)
    const now = Date.now()
    const session: SpecialistGrillSession = {
      active: true,
      specialistId,
      round: 1,
      totalRounds: questions.length,
      currentQuestion: questions[0] ?? null,
      answers: { ...prevProfile.answers },
      history: [],
      startedAt: now,
      updatedAt: now,
      completed: false,
    }
    this.grills.set(this.scopeKey(owner, accountId, specialistId), session)
    this.deps.registry.updateProfileMeta(owner, accountId, specialistId, { status: 'onboarding' })
    this.deps.update('specialists')
    return this.getGrill(owner, accountId, specialistId)!
  }

  answerGrill(
    owner: string,
    accountId: string,
    specialistId: string,
    input: { answer?: string, skip?: boolean, finishEarly?: boolean },
  ): { session: SpecialistGrillSession, completed: boolean } {
    const key = this.scopeKey(owner, accountId, specialistId)
    const def = this.deps.registry.definition(specialistId)
    if (!def) throw new Error(`未找到专业助手：${specialistId}`)
    const questions = grillQuestionsFor(def.manifest)
    let session = this.grills.get(key)
    if (!session || !session.active || !session.currentQuestion) {
      session = this.startGrill(owner, accountId, specialistId)
    }
    const q = session.currentQuestion!
    const clean = typeof input.answer === 'string' ? input.answer.trim().slice(0, 500) : ''
    if (!input.skip && clean) {
      session.answers[q.id] = clean
    }
    session.history.push({
      id: q.id,
      title: q.title,
      answer: input.skip ? '（跳过）' : (clean || session.answers[q.id] || '（保持原有填写）'),
    })
    session.updatedAt = Date.now()

    const nextIdx = session.round // 0-based index of next question
    const canFinishEarly = Boolean(input.finishEarly && session.round >= Math.min(3, questions.length))
    if (nextIdx >= questions.length || canFinishEarly) {
      session.active = false
      session.completed = true
      session.currentQuestion = null
      this.grills.delete(key)
      const prev = this.deps.registry.readProfile(owner, accountId, specialistId)
      if (Object.keys(session.answers).length > 0) {
        this.deps.registry.saveQuickProfile(owner, accountId, specialistId, session.answers, prev.localDocsPath)
      } else {
        // 全程跳过且原无结构化建档答案时，绝不覆盖或误删老板手工编辑的 01-公司画像.md
        const docs = this.deps.registry.readKnowledgeDocs(owner, accountId, specialistId)
        const filled = docs.some(d => d.content.trim().length > 0)
        this.deps.registry.updateProfileMeta(owner, accountId, specialistId, { status: filled ? 'ready' : 'new' })
      }
      this.deps.update('specialists')
      return { session: { ...session }, completed: true }
    }

    session.round = nextIdx + 1
    session.currentQuestion = questions[nextIdx]
    this.grills.set(key, session)
    this.deps.update('specialists')
    return { session: this.getGrill(owner, accountId, specialistId)!, completed: false }
  }

  cancelGrill(owner: string, accountId: string, specialistId: string): void {
    const key = this.scopeKey(owner, accountId, specialistId)
    if (this.grills.delete(key)) {
      const prev = this.deps.registry.readProfile(owner, accountId, specialistId)
      if (prev.status === 'onboarding') {
        const docs = this.deps.registry.readKnowledgeDocs(owner, accountId, specialistId)
        const filled = docs.some(d => d.content.trim().length > 0)
        this.deps.registry.updateProfileMeta(owner, accountId, specialistId, { status: filled ? 'ready' : 'new' })
      }
      this.deps.update('specialists')
    }
  }

  startLearning(
    owner: string,
    accountId: string,
    specialistId: string,
    opts: { engine?: Engine, offlineOnly?: boolean } = {},
  ): SpecialistLearningProgress {
    const def = this.deps.registry.definition(specialistId)
    if (!def) throw new Error(`未找到专业助手：${specialistId}`)
    const key = this.scopeKey(owner, accountId, specialistId)
    const existing = this.learningJobs.get(key)
    if (existing && existing.progress.active) {
      return { ...existing.progress }
    }

    const detail = this.deps.registry.detail(owner, accountId, specialistId, 0)
    const engine = opts.engine ?? detail.engine
    const controller = new AbortController()
    const progress: SpecialistLearningProgress = {
      active: true,
      specialistId,
      stage: 'desensitizing',
      stageLabel: '正在对公司画像脱敏（绝不外发企业全称与敏感信息）…',
      startedAt: Date.now(),
    }
    this.deps.registry.updateProfileMeta(owner, accountId, specialistId, {
      status: 'learning',
      learningEngine: engine,
      lastError: undefined,
    })

    const promise = this.executeLearning(owner, accountId, specialistId, engine, Boolean(opts.offlineOnly), controller, progress)
      .catch(err => {
        if (this.closed || controller.signal.aborted || this.deps.getOwner() !== owner || this.deps.getAccountId() !== accountId) return
        const msg = err instanceof Error ? err.message : '自动学习执行异常'
        progress.active = false
        progress.stage = 'error'
        progress.error = msg
        progress.stageLabel = `学习未完成：${msg}`
        try {
          this.deps.registry.updateProfileMeta(owner, accountId, specialistId, {
            status: 'error',
            lastError: msg.slice(0, 400),
          })
        } catch {}
      })
      .finally(() => {
        const cur = this.learningJobs.get(key)
        if (cur?.controller === controller) {
          this.learningJobs.delete(key)
        }
        this.deps.update('specialists')
      })

    this.learningJobs.set(key, { controller, progress, promise })
    this.deps.update('specialists')
    return { ...progress }
  }

  cancelLearning(owner: string, accountId: string, specialistId: string): boolean {
    const key = this.scopeKey(owner, accountId, specialistId)
    const job = this.learningJobs.get(key)
    if (!job) return false
    job.controller.abort()
    job.progress.active = false
    this.learningJobs.delete(key)
    const docs = this.deps.registry.readKnowledgeDocs(owner, accountId, specialistId)
    const filled = docs.some(d => d.content.trim().length > 0)
    this.deps.registry.updateProfileMeta(owner, accountId, specialistId, { status: filled ? 'ready' : 'new' })
    this.deps.update('specialists')
    return true
  }

  cancelAll(close = false): void {
    if (close) this.closed = true
    const toReset = new Set<string>([...this.grills.keys(), ...this.learningJobs.keys()])
    this.grills.clear()
    for (const job of this.learningJobs.values()) {
      job.controller.abort()
      job.progress.active = false
    }
    this.learningJobs.clear()
    for (const key of toReset) {
      const [owner, accountId, specialistId] = key.split('\0')
      if (!owner || !accountId || !specialistId) continue
      try {
        const prev = this.deps.registry.readProfile(owner, accountId, specialistId)
        if (prev.status === 'learning' || prev.status === 'onboarding') {
          const docs = this.deps.registry.readKnowledgeDocs(owner, accountId, specialistId)
          const filled = docs.some(d => d.content.trim().length > 0)
          this.deps.registry.updateProfileMeta(owner, accountId, specialistId, { status: filled ? 'ready' : 'new' })
        }
      } catch {}
    }
  }

  async waitForIdle(): Promise<void> {
    await Promise.allSettled([...this.learningJobs.values()].map(j => j.promise))
  }

  private async executeLearning(
    owner: string,
    accountId: string,
    specialistId: string,
    engine: Engine,
    offlineOnly: boolean,
    controller: AbortController,
    progress: SpecialistLearningProgress,
  ): Promise<void> {
    const stillValid = () =>
      !this.closed && !controller.signal.aborted && this.deps.getOwner() === owner && this.deps.getAccountId() === accountId

    const today = new Date().toISOString().slice(0, 10)
    const detail = this.deps.registry.detail(owner, accountId, specialistId, 0)
    const startRevision = detail.revision
    const desensitized = desensitizeProfileForLearning(specialistId, detail.profile.answers)
    progress.redactedCount = desensitized.redactedCount

    let verify: OfficialLawVerifyResultLike = {
      ok: false,
      verifiedAt: today,
      records: [],
      warnings: offlineOnly ? ['已按离线模式生成本地确定性基线（未联网、未调用外部模型），请结合本地口径人工复核。'] : [],
      degraded: offlineOnly,
    }

    if (!offlineOnly && this.deps.verifyOfficialSources) {
      progress.stage = 'verifying_official'
      progress.stageLabel = `正在直连全国人大 / 国税总局官方法源核验（${desensitized.keywords.join('、')}）…`
      this.deps.update('specialists')
      try {
        verify = await this.deps.verifyOfficialSources(
          { specialistId, keywords: desensitized.keywords },
          { signal: controller.signal, timeoutMs: 8000, maxPerQuery: 6 },
        )
      } catch {
        verify = {
          ok: false,
          verifiedAt: today,
          records: [],
          warnings: ['官方法源直连超时或被限制，已切换为降级基线并标注待复核项。'],
          degraded: true,
        }
      }
    }
    if (!stillValid()) return

    progress.verifiedSourcesCount = verify.records.length
    progress.degraded = verify.degraded
    const baseline = buildBaselineDocs(detail, desensitized, verify, today)
    let policyDoc = baseline.policyDoc
    let redlineDoc = baseline.redlineDoc
    let usedModelSynthesis = false
    let modelError = ''

    // 离线模式严格零外联、零外部模型调用，直接落盘本地确定性基线
    if (!offlineOnly) {
      progress.stage = 'synthesizing'
      progress.stageLabel = `正在由 ${engine === 'default' ? 'Codex' : engine} 生成地区法规政策与红线审查清单…`
      this.deps.update('specialists')
      try {
        const engineCfg = this.deps.getEngineConfig(engine)
        const prompt = [
          `你正在为 Kairo 的独立专业助手「${detail.name}」生成专属隔离知识包（两份 Markdown 文档）。`,
          `当前日期：${today}。所有输入画像已完成脱敏，绝不猜测或虚构公司名称与具体金额。`,
          '【硬性要求】',
          '1. policyDoc（写入 02-地区与行业法规政策.md）：',
          '   - 结合脱敏画像（行业、城市、主体/纳税人身份、用工与痛点）与 contextData.verifiedOfficialSources 提供的官方法源，梳理对该公司最有实战价值的国家法规 + 地方实操口径；',
          '   - 每条法规尽量列明：法规名称、文号、效力状态（现行有效/2026施行/待复核）、官方来源链接、核验日期、以及“对老板的一句话实操影响”；',
          '   - 严禁编造未在 verifiedOfficialSources 中出现的文号或地方补贴数字；凡涉及区级补贴、社保基数、地方法院裁审尺度或官方直连降级项，必须放入末尾 `## 待人工复核项`。',
          '2. redlineDoc（写入 03-红线审查清单.md）：',
          '   - 严控在 3500 字节以内（硬上限 4096 字节 UTF-8），结构为 `P0 一票否决红线`、`P1 必谈替换底线`、`P2 必做留痕动作`；',
          '   - 绝不能写入任何公司全称、个人姓名、账号、客户名单或具体财务机密（该文件未来会用于隔离风险初审）。',
          '3. 仅输出一个 JSON 对象（不要额外解释）：{"policyDoc":"...","redlineDoc":"..."}',
        ].join('\n')

        const result = await this.deps.runner.run({
          prompt,
          contextData: {
            today,
            specialist: { id: detail.id, name: detail.name, badge: detail.badge },
            desensitizedProfile: desensitized,
            verifiedOfficialSources: verify.records.slice(0, 14),
            officialVerifyWarnings: verify.warnings,
            officialVerifyDegraded: verify.degraded,
          },
          access: 'read',
          cwd: engineCfg.cwd || this.deps.baseDir,
          engine,
          ephemeral: true,
          skipExtensions: true,
          ...(engine === 'default' && engineCfg.effort ? { effort: engineCfg.effort } : {}),
          timeoutMs: Math.min(engineCfg.timeoutMs ?? 120_000, 120_000),
          signal: controller.signal,
          bossChannel: 'web',
        })
        if (!stillValid()) return
        if (result.ok && result.text.trim()) {
          const parsed = extractJsonObject(result.text)
          if (parsed?.policyDoc) {
            policyDoc = parsed.policyDoc
            usedModelSynthesis = true
          }
          if (parsed?.redlineDoc) {
            redlineDoc = enforceRedlineByteCap(parsed.redlineDoc)
            usedModelSynthesis = true
          }
        } else if (!result.ok && result.error?.trim()) {
          modelError = result.error.trim().slice(0, 180)
        }
      } catch (err) {
        modelError = err instanceof Error ? err.message.slice(0, 180) : '模型整理超时'
        // 模型异常时自动使用结构化官源基线兜底，绝不让老板白等一场
      }
    }

    if (!stillValid()) return
    // 核验学习期间用户是否已手动修改/删除/重置知识包，避免旧学习快照覆盖新改动或复活已删画像
    if (this.deps.registry.readConfig(owner, accountId, specialistId).revision !== startRevision) {
      return
    }

    progress.stage = 'saving'
    progress.stageLabel = '正在写入隔离知识包并刷新会话指纹…'
    this.deps.update('specialists')

    // 二次校验红线（<=4090B，追加换行后严守 <=4096B）与政策文档（<=32KiB UTF-8 字节上限），全部合规后再落盘
    const safeRedline = enforceRedlineByteCap(redlineDoc)
    const safePolicy = capUtf8Markdown(policyDoc, 32 * 1024 - 128)
    this.deps.registry.writeKnowledgeDoc(owner, accountId, specialistId, '02-地区与行业法规政策.md', safePolicy)
    this.deps.registry.writeKnowledgeDoc(owner, accountId, specialistId, '03-红线审查清单.md', safeRedline)

    const sourceMode = offlineOnly
      ? 'offline'
      : verify.records.length > 0
        ? (usedModelSynthesis ? 'hybrid' : 'web')
        : 'offline'
    const degradedWarning = verify.degraded
      ? (verify.warnings[0] || '部分官方法源未能直连核验，知识包中已明确标注「待人工复核项」。')
      : (!usedModelSynthesis && modelError
          ? `已保存国家官方法源基线；模型深度整理未完成（${modelError}），可稍后点击「重新核验更新」。`
          : undefined)

    this.deps.registry.updateProfileMeta(owner, accountId, specialistId, {
      status: 'ready',
      learnedAt: Date.now(),
      learningEngine: engine,
      sourceMode,
      verifiedSourcesCount: verify.records.length,
      verifiedAt: verify.verifiedAt || today,
      redactedCount: desensitized.redactedCount,
      degradedWarning,
      lastError: undefined,
    })

    progress.active = false
    progress.stage = 'done'
    progress.stageLabel = '学习完成，隔离知识包已生效。'
  }
}
