import type { Domain } from '../knowledge.ts'

export const FINANCE_DISBURSEMENT_TERMS = [
  '退款', '退费', '赔付', '赔偿', '补偿', '打款', '付款', '转账', '汇款',
  '报销', '垫付', '结款', '结算', '定金', '尾款', '预付', '货款', '采购款',
  '坑位费', '佣金', '投流预算', '加预算', '发薪', '奖金', '提成', '押金',
] as const

const cnNum: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 }
function parseQty(raw: string) {
  if (/^\d+$/.test(raw)) return Number(raw)
  return cnNum[raw] ?? 1
}
function amountToYuan(whole: string, fraction?: string, unit?: string) {
  const mult = unit?.startsWith('万') ? 10000 : unit?.startsWith('千') ? 1000 : 1
  return Math.round(Number(whole.replace(/[,，]/g, '') + '.' + (fraction ?? '')) * mult * 100) / 100
}
const moneyUnitPattern = '(?:万(?:元|块)?|千(?:元|块)|元|块钱|块(?=$|[\\s，,。！？!?;；、)）\\]】~～\\-]|左右|上下|以内|以上|以下|整|多|封顶|出头|不到|起))'

export function extractAmountCny(text: string): number | null {
  let detectedAmountCny: number | null = null
  const single = new RegExp(`(?:(¥|￥|人民币)\\s*)?(\\d{1,3}(?:[,，]\\d{3})+|\\d+)(?:\\.(\\d+))?\\s*(${moneyUnitPattern})?`, 'g')
  for (const [, currency, whole, fraction, unit] of text.matchAll(single)) {
    if (!unit && !currency) continue
    detectedAmountCny = Math.max(detectedAmountCny ?? 0, amountToYuan(whole, fraction, unit))
  }
  const qtyUnit = new RegExp(
    `(\\d{1,4}|[一二两三四五六七八九十])\\s*(?:块|台|个|套|件|张|批|支|箱|把|条|根|组|份)[^。！？;\\n]{0,16}?(?:每(?:块|台|个|套|件|张|箱)?|单价|各)\\s*(?:¥|￥|人民币)?\\s*(\\d{1,3}(?:[,，]\\d{3})+|\\d+)(?:\\.(\\d+))?\\s*(${moneyUnitPattern})`,
    'g',
  )
  for (const [, qtyRaw, whole, fraction, unit] of text.matchAll(qtyUnit)) {
    const total = Math.round(parseQty(qtyRaw) * amountToYuan(whole, fraction, unit) * 100) / 100
    detectedAmountCny = Math.max(detectedAmountCny ?? 0, total)
  }
  return detectedAmountCny
}

export function extractAuthorizedAmountCny(replyText: string): number | null {
  const explicit = new RegExp(
    `(?:先付|先打|先批|先转|先支付|付定金|打定金|定金|预付|首付|首期|检测费|排查费|最多批|上限|封顶|实付|批)\\s*(?:定金|预付款|首付款|款)?\\s*(?:(¥|￥|人民币)\\s*)?(\\d{1,3}(?:[,，]\\d{3})+|\\d+)(?:\\.(\\d+))?\\s*(${moneyUnitPattern})?`,
    'g',
  )
  for (const [, currency, whole, fraction, unit] of replyText.matchAll(explicit)) {
    if (!unit && !currency) continue
    return amountToYuan(whole, fraction, unit)
  }
  const withoutTotal = replyText.replace(/(?:总价|原价|总额|报价|合同额)\s*(?:为|是)?\s*(?:¥|￥|人民币)?\s*\d+(?:[,，]\d{3})*(?:\.\d+)?\s*(?:万元|万块|万|千元|千块|元|块钱|块)?/g, '')
  const stripped = extractAmountCny(withoutTotal)
  return stripped !== null ? stripped : extractAmountCny(replyText)
}

const bossRejectOrDefer = /不同意|拒绝|驳回|不批|暂不批|暂不|不予|不退|不给|不打款|不付款|不支付|不要打款|不要付|暂不付款|不授权付款|先不付|暂缓|暂停|先等等|先核实|先补充|先稳住|再定|再议|再说|我亲自|由我直接|先不|取消/
const bossConditionalOnly = /先排查|仅排查|先检测|先检查|排查后再|修好后再|核实后再|确认后再|验收后再|到货后再|看完再/
const bossUpfrontPay = /(?:先付|先打|先批|先转|先支付|付定金|打定金)\s*(?:定金|预付|首付|[\d¥￥])/
const bossApprove = /同意|批准|通过|准予|批了|已批|没问题|可以(?:退|付|打款|报销|转|给|按此|执行|批)|按此(?:处理|执行|办理|打款|退款)|安排(?:打款|付款|退款|报销|转账|支付)|转财务|给财务/

const payDisburseTerms = '退款|退费|赔付|赔偿|补偿|打款|付款|转账|汇款|报销|垫付|结款|结算|付定金|付尾款|付货款|预付|发薪|支付|付钱|给钱|批款|批付'
const payObjectTail = '(?:货款|采购款|定金|尾款|款项|款|费用|金额)?'
const negatedDisbursement = new RegExp(
  `(?:无需|不用|不需要|不必|暂不|不予|不同意|不批准|不授权|不涉及|未涉及|非|免|不需|先不|不要|别|勿|切勿|拒绝|驳回|严禁|不得|禁止|停止|取消|暂缓|暂停|延迟|延期|延后|推迟)(?:额外|任何|本次|此次|先|再)?(?:${payDisburseTerms}|定金|尾款|货款|采购款)${payObjectTail}|(?<![得])不(?:${payDisburseTerms})${payObjectTail}|(?<![得])不付(?:货款|采购款|定金|尾款|款项|款|钱|费|清|$|[，,。；;！!？?\\s])`,
  'g',
)
const explicitPayNegation = new RegExp(
  `(?:无需|不用|不需要|不必|暂不|不予|不同意|不批准|不授权|不涉及|未涉及|非|免|不需|先不|不要|别|勿|切勿|拒绝|驳回|严禁|不得|禁止|停止|取消|暂缓|暂停|延迟|延期|延后|推迟)(?:额外|任何|本次|此次|先|再)?(?:${payDisburseTerms}|定金|尾款|货款|采购款)|(?<![得])不(?:${payDisburseTerms})|(?<![得])不付(?:货款|采购款|定金|尾款|款项|款|钱|费|清|$|[，,。；;！!？?\\s])`,
)
const nonAuthorizingPayRef = /(?:核对|核实|查看|检查|查询|查一下|查明|确认|了解|沟通|协商|商量|讨论|评估|审核|审查|收集|整理|提供|补发|补充|上传|修改|更正|调整|备注|记录|登记|排查|跟进|询问|对比|比对|核算|统计|汇总|看下|看一下|看看|先看|先核|待核|复核|谈一下|谈|对接|延长)\s*(?:一下|清楚|好|完)?\s*(?:本次|此次|相关|对方|客户|供应商)?\s*(?:退款|退费|赔付|赔偿|补偿|打款|付款|转账|汇款|报销|垫付|结款|结算|定金|尾款|预付|货款|采购款|发薪|奖金|提成|押金|支付)(?:信息|账号|账户|资料|材料|凭证|单据|明细|记录|进度|状态|流程|方式|说明|原因|截图|回单|水单|发票|合同|协议|条款|方案|报价|清单|台账|条件|节点|日期|时间|账期|金额|比例|情况|问题|单|表)?|(?:退款|退费|赔付|赔偿|补偿|打款|付款|转账|汇款|报销|垫付|结款|结算|定金|尾款|预付|货款|采购款|发薪|奖金|提成|押金|支付)(?:信息|账号|账户|资料|材料|凭证|单据|明细|记录|进度|状态|流程|方式|说明|原因|截图|回单|水单|发票|合同|协议|条款|方案|报价|清单|台账|条件|节点|日期|时间|账期|情况|问题|表)/g
const explicitPayVerb = /(?:退款|退费|赔付|赔偿|补偿|打款|付款|转账|汇款|报销|垫付|结款|结算|预付|发薪|支付|付钱|给钱|付定金|打定金|付尾款|付货款|转财务|给财务|财务执行|财务打款|财务付款)|(?:同意|批准|通过|准予|批|先付|先打|先转|付|打|转|给|支付|安排|发|发放|结算|退|退还)\s*(?:定金|尾款|货款|采购款|奖金|提成|押金)/
const explicitPayAmount = /(?:先付|先打|先批|先转|先支付|付定金|打定金|实付|批付|批款|批准付|批给|最多批)\s*(?:定金|预付款|首付款|款|报销|退款|货款)?\s*(?:¥|￥|人民币)?\s*\d/

export function hasExplicitPaymentNegation(text: string) {
  return explicitPayNegation.test(text)
}

export function hasExplicitPaymentAuthorization(text: string) {
  if (explicitPayNegation.test(text)) return false
  const cleaned = text.replace(negatedDisbursement, '').replace(nonAuthorizingPayRef, '')
  return explicitPayVerb.test(cleaned) || explicitPayAmount.test(cleaned)
}

export function detectFinanceRequest(text: string, domain?: Domain) {
  const cleaned = text.replace(negatedDisbursement, '')
  const amountCny = extractAmountCny(cleaned)
  const keywords = FINANCE_DISBURSEMENT_TERMS.filter(word => cleaned.includes(word))
  const isPurchaseWithAmount = /(?:采购|购买|维修|外包|续费)/.test(cleaned) && amountCny !== null
  const isFinance = keywords.length > 0 || isPurchaseWithAmount || (domain === '财务' && amountCny !== null)
  return { isFinance, amountCny, keywords }
}

export function isBossApprovalDecision(actionLabel: string, replyText: string, noReply?: boolean) {
  if (noReply) return false
  const combined = `${actionLabel}\n${replyText}`
  if (bossRejectOrDefer.test(combined)) return false
  if (bossConditionalOnly.test(combined) && !bossUpfrontPay.test(combined)) return false
  return bossApprove.test(combined)
}

export function isFinanceReturnNote(note: string) {
  const cleaned = note.replace(/(?:已)?原路退回|已退回(?:原|客户)?(?:账户|银行卡|微信|支付宝|卡)/g, '')
  return /(?:^|[，,。.\s])退回(?:[：:\s]|补|申请|重|材料|凭证|单据|$)|补材料|补凭证|凭证不全|缺发票|缺凭证|缺少(?:发票|凭证|账号|收款)|账号不对|账户不对|信息不全|驳回|无法打款|暂不打款/.test(cleaned)
}

export function isFinancePaidNote(note: string) {
  if (/(?:还在等|正在等|等着|等待|等|还没|尚未|未|暂未|没有|没|不要|不能|无法|暂不|等老板|待确认|待|暂缓).{0,8}(?:打款|付款|支付|转|退|汇|付|核销|处理|回单|水单|流水|回执|凭证)/.test(note)) {
    return false
  }
  if (/(?:回单|水单|流水|回执|凭证).{0,6}(?:还没|尚未|未|暂未|没收到|未收到|没下来|未出|没出|待)/.test(note)) {
    return false
  }
  if (/(?:不是|并非|还没|未|暂未|尚未|不要|先别|勿|无需|取消|撤回).{0,8}(?:已付|已打款|已付款|已转账|已退款|已报销|已支付|已结清|已核销)/.test(note)) {
    return false
  }
  if (isFinanceReturnNote(note)) return false
  return /(?:已打款|已付款|已支付|已转账|已汇款|已退款|已原路退回|已退回|已核销|已付|回单|水单|流水号|凭证号|银行回执)/.test(note)
}

export function classifyFinanceNote(note: string): 'paid' | 'returned' | 'note' {
  if (isFinanceReturnNote(note)) return 'returned'
  if (isFinancePaidNote(note)) return 'paid'
  return 'note'
}
