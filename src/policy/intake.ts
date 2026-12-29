import { randomUUID } from 'node:crypto'
import type { Domain, IssueType } from '../knowledge.ts'

const blocked = /卡住|阻塞|等回复|做不了|延期/
const completed = /完成|搞定|做好了|已交付|已上线|弄完了|发完了/
const staffActionable = /[?？]|吗[？?！!。.\s]*$|能不能|可不可以|可以吗|行不行|要不要|是否可以|能否|同意吗|批不批|怎么(?:处理|办|回|回复|答复|解决|安排|定)|如何(?:处理|回|解决)|请示|批示|申请|审批|批一下|批准|同意|授权|改价|打折|折扣|优惠|降价|\d+(?:\.\d+)?折|请假|报销|垫付|推迟|改期|加急|退货|换货|盖章|用印|签字|帮忙|麻烦(?:老板|处理|看|批)|(?:需要|得要|想要|打算|准备|计划|拟|得|要|需)\s*(?:老板|处理|确认|拍板|决定|批|采购|购买|买|更换|换|维修|修|找外包|续费|加预算|打款|付款|退款|赔付|报销|垫付)|(?:先付|付|打|交)定金|(?:采购|购买|买个?|维修|修一下|更换|换个?|换一块|换一台|外包|续费).{0,20}(?:报价|预算|元|块|万|硬盘|显卡|电脑|服务器|设备|配件|显示器|打印机)|买\s*(?:\d+|[一二两三四五六七八九十]+)\s*(?:块|台|个|套|件)|(?:服务器|电脑|笔记本|主机|显示器|打印机|硬盘|显卡|设备).{0,10}(?:坏了|故障|报废|不能用|开不了机|烧了)|转告老板|问下老板|问一下老板|给老板|找老板/

const staffGreeting = /^(?:hi|hello|hey|test|ping|你好|您好|哈喽|嗨|在吗|在么|在不在|有人吗|有人在吗|老板|老板在吗|测试|你好呀|早|早安|早上好|下午好|晚上好|谢谢|好的|收到|ok|嗯+|哦+)[\s!！?？。.,，~～]*$/i
const staffCancel = /^(?:取消|算了|没事了|不用了|不用问了|先不处理了|不问了)[\s!！。.,，]*$/
const staffDirectToBoss = /^(?:不知道|不清楚|不太清楚|暂不清楚|没拿到|还没报价|直接转老板|直接发老板|转老板|转给老板|很急|非常急|急事|先转老板)[\s!！?？。.,，~～]*$|直接转(?:给)?老板|先转(?:给)?老板|很急.*(?:转|找)老板/
const staffNewTopic = /^(?:另外|还有一件事|还有个事|顺便问下|顺便说下|换个事|新请示|另外请示|另一个事)/

export function isStaffEmptyOrGreeting(text: string) {
  const clean = text.trim()
  if (!clean) return true
  const stripped = clean.replace(/[\s\p{P}\p{S}]+/gu, '')
  if (!stripped) return true
  return staffGreeting.test(clean)
}

export function isStaffCancel(text: string) {
  return staffCancel.test(text.trim())
}

export function isStaffDirectToBoss(text: string) {
  return staffDirectToBoss.test(text.trim())
}

export function isNewStaffTopic(text: string) {
  return staffNewTopic.test(text.trim())
}

export function needsStaffDecision(text: string) {
  const clean = text.trim()
  if (!clean || clean.startsWith('/') || isStaffEmptyOrGreeting(clean)) return false
  // 已完成/已交付的纯进度汇报不误判为待拍板请示（除非明确包含疑问或审批请求）
  if (completed.test(clean) && !/[?？]|请示|批示|审批|申请|能批|可以吗|行不行|转老板|报销|付款|打款/.test(clean)) return false
  return staffActionable.test(clean)
}

export function verifyEmployeeReport(text: string, attachments: readonly string[] = []) {
  const links = text.match(/https?:\/\/[^\s，。！？、；：）】<>"']+/gi) ?? []
  const evidenceLinks = [...new Set([...links, ...attachments].map(s => s.trim()).filter(Boolean))]
  const claim = completed.test(text.replace(/(?:未|没有|没|将|预计|计划|待)(?:能|按时)?(?:完成|搞定|做好了|交付|上线|弄完了|发完了)/g, ''))
  const verifyStatus = blocked.test(text) ? 'blocked'
    : !claim ? 'in_progress' : evidenceLinks.length ? 'verified' : 'unverified_claim'
  return {
    verifyStatus, evidenceLinks,
    followUp: verifyStatus === 'unverified_claim' ? '口头称完成，暂待核实。请补发文档、链接或截图。' : '',
  } as const
}

const signals: [Domain, RegExp][] = [
  ['销售', /销售|退款|退换货|退货|换货|售后|客户|客诉|投诉|报价|商机|签单|订单|成交|回款/g],
  ['财务', /财务|发票|付款|报销|预算|资金|成本|余额|对账|转账|税务/g],
  ['交付', /交付|排期|上线|项目|验收|研发|部署|工期/g],
  ['战略', /战略|组织|管理层|融资|股权|经营|人事|招聘/g],
  ['综合', /综合|行政|后勤/g],
]

export function issueOf(text: string): IssueType {
  if (/投诉|客诉|起诉/.test(text)) return '紧急客诉'
  if (/资金|退款|付款|审批|报销|转账/.test(text)) return '资金审批'
  if (blocked.test(text) || /卡点|求助/.test(text)) return '卡点求助'
  if (/派活|指派|安排|新任务/.test(text)) return '新任务派活'
  return completed.test(text) || /进度|汇报/.test(text) ? '进度汇报' : '业务讨论'
}

export function classifyAndSplit(text: string, allowedDomains?: readonly Domain[], availableDomains?: readonly Domain[]) {
  const activeSignals: [Domain, RegExp][] = availableDomains
    ? [
        ...signals.filter(([domain]) => availableDomains.includes(domain)),
        ...availableDomains
          .filter(domain => domain !== '综合' && !signals.some(([base]) => base === domain))
          .map((domain): [Domain, RegExp] => [domain, new RegExp(domain.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')]),
      ]
    : signals
  const fallbackDomain: Domain = allowedDomains?.length === 1 ? allowedDomains[0] : '综合'
  function classify(part: string) {
    const scores = activeSignals.map(([domain, re]) => ({
      domain, score: (part.match(re)?.length ?? 0) + (part.startsWith(domain) ? 2 : 0),
    })).sort((a, b) => b.score - a.score)
    const best = scores[0]
    const second = scores[1]
    const domain: Domain = best && best.score ? best.domain : fallbackDomain
    const allowed = !allowedDomains || (allowedDomains.includes(domain) &&
      scores.every(s => !s.score || allowedDomains.includes(s.domain)))
    return {
      text: part, domain, issueType: issueOf(part), allowed,
      confidence: best && best.score > (second?.score ?? 0) ? 'high' as const : 'low' as const,
    }
  }
  const parts = text.split(/(?:[；;。\n！？]|(?<!\d)[，,]|[，,](?!\d)|另外|同时|还有|以及|又提(?:到)?)+/).map(s => s.trim()).filter(Boolean)
  const groups: string[] = []
  let previous: Domain | undefined
  for (const part of parts) {
    const item = classify(part)
    const hasDomain = activeSignals.some(([, re]) => part.search(re) !== -1)
    if (previous && hasDomain && previous !== item.domain) groups.push(part)
    else if (groups.length) groups[groups.length - 1] += '，' + part
    else groups.push(part)
    if (hasDomain) previous = item.domain
  }
  if (groups.length < 2) return [{ ...classify(text), parentId: null as string | null }]
  const parentId = randomUUID()
  return groups.map(part => ({ ...classify(part), parentId }))
}
