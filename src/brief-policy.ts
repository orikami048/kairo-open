import { isBossApprovalDecision } from './knowledge.ts'
import type { StaffRequestOption } from './store.ts'

// 系统级「老板极简阅读契约」硬预算：独立于底层 Agent/模型，切换 Codex / AGY / WorkBuddy 或新模型均由代码兜底强制执行
export const BOSS_BRIEF_LIMITS = {
  scenarioMaxChars: 12,
  summaryMaxChars: 64,
  assessmentMaxChars: 64,
  optionLabelMaxChars: 12,
  optionReplyMaxChars: 120,
  maxCoreOptions: 3,
} as const

// 注入到所有引擎的老板对话/定时简报统一规则
export const BOSS_CHAT_BRIEF_RULE =
  '【系统级极简输出规范（所有助手必须遵守）】面向老板默认极简：先给一句话结论，再用最多 3 条短要点说明关键数字、风险或建议（默认控制在 180 字以内），禁止套话和重复复述；仅当老板明确要求“展开/详细方案/长文”时才输出长内容。'

// 注入到所有引擎的员工请示整理统一规则
export const BOSS_CARD_BRIEF_RULE =
  '【系统级老板拍板极简规范（所有助手必须遵守）】老板在手机端 3 秒内需要看懂并拍板：scenario 必须 ≤12 字；summary 必须 ≤60 字（只写「谁+核心诉求+关键规格与金额」，严禁照搬员工客套话或逐字复述原话）；assessment 必须 ≤55 字（参谋独立客观初审：判断价格/方案是否符合常识、指出异常偏高或缺失凭证、给出倾向建议；涉及市价须注明“常识参考”，严禁编造虚假内部数据）；options 最多 3 个，label 必须 ≤10 字动作短语；reply 必须 ≤45 字自然老板口吻，直接可发给员工，禁止公文套话。'

// 注入到所有引擎的前置尽调规范（换任何 Agent 均遵循）
export const BOSS_STAFF_INVESTIGATION_RULE =
  '【系统级前置尽调规范（所有助手必须遵守）】采购只需让老板看懂买什么和大致预算。接受简称、数字型号（如 4080）和估价，保留原文的不确定性。不能仅因金额较高、缺完整型号、精确数量或报价单要求员工反复确认。将报价疑点和待核实事项写入给老板的 assessment，不得编造市场价。canClarify 为 false 时禁止追问。'

export function clampBriefText(raw: string, maxChars: number): string {
  const clean = String(raw || '').replace(/\s+/g, ' ').trim()
  if (!clean || clean.length <= maxChars) return clean
  const minCut = Math.floor(maxChars * 0.6)
  const slice = clean.slice(0, maxChars)
  let cut = -1
  for (const ch of ['。', '！', '？', '；', '.', '!', '?', ';']) {
    const idx = slice.lastIndexOf(ch)
    if (idx >= minCut && idx > cut) cut = idx
  }
  if (cut >= minCut) return slice.slice(0, cut + 1).trim()
  return clean.slice(0, Math.max(1, maxChars - 1)).trimEnd() + '…'
}

// 系统级追问排版器：自动将挤在一行的 ①②③ / 1)2)3) / 1、2、3、 拆成清晰逐行列表，并把底部「转老板」提示独立成段
export function formatClarifyQuestion(raw: string): string {
  let text = String(raw || '').replace(/\r\n/g, '\n').trim()
  if (!text) return ''

  const circled = ['①', '②', '③', '④', '⑤']
  const hasCircled = circled.some(c => text.includes(c))
  const hasInlineNum = /(?:^|[\s：:，,。；;？?])(?:[（(]?[1-5][）)]|[1-5][、.])\s*\S/.test(text) &&
    /(?:[\s：:，,。；;？?])(?:[（(]?[2-5][）)]|[2-5][、.])\s*\S/.test(text)

  if (hasCircled) {
    circled.forEach((ch, idx) => {
      const prefix = idx === 0 ? '\n\n' : '\n'
      text = text.replace(new RegExp(`\\s*${ch}\\s*`, 'g'), `${prefix}${idx + 1}. `)
    })
  } else if (hasInlineNum) {
    text = text.replace(/([：:，,。；;？?])\s*(?:[（(]?1[）)]|1[、.])\s*/g, '$1\n\n1. ')
    text = text.replace(/^\s*(?:[（(]?1[）)]|1[、.])\s*/, '1. ')
    for (let n = 2; n <= 5; n++) {
      text = text.replace(new RegExp(`\\s*(?:[（(]?${n}[）)]|${n}[、.])\\s*`, 'g'), `\n${n}. `)
    }
  }

  // 把尾部的「不清楚或很急可直接回复『转老板』」独立分段，不粘在最后一条问题尾巴上
  if (hasCircled || hasInlineNum || text.includes('\n')) {
    text = text.replace(/([。？?!！])\s*((?:如果|若)?(?:不清楚|不太清楚|暂不清楚|很急|比较急)[^。\n]{0,36}转(?:给)?老板[^。\n]{0,10}[。！!]?)\s*$/, '$1\n\n$2')
  }

  return text
    .split('\n')
    .map(line => line.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, 380)
}

export function formatFinanceAuthTag(opt: StaffRequestOption, isFinance: boolean): string {
  const visibleApproves = isBossApprovalDecision(opt.label, opt.reply, opt.noReply)
  const implicitPay = !opt.financeAction && isFinance && visibleApproves
  const amtTag = opt.authorizedAmountCny ? ` ¥${opt.authorizedAmountCny}` : ''
  if (opt.financeAction === 'approve_payment' || implicitPay) return `｜同步财务付款${amtTag}`
  if (opt.financeAction === 'approve_deposit') return `｜同步财务定金${amtTag}`
  if (opt.financeAction === 'approve_purchase') return '｜仅批采购，无付款授权'
  if (opt.financeAction === 'approve_investigation') return '｜仅批排查，无付款授权'
  return ''
}
