import { FINANCE_DISBURSEMENT_TERMS } from './finance.ts'
import { isPurchaseIntake } from './quick-intake.ts'

// 确定性高敏操作护栏（不依赖任何金额阈值）：无论金额大小，涉及资金、采购更换、签约、用印、人事、法务、数据与权限的事项绝不允许静默自动代办或自动学习
const AUTO_SENSITIVE_TERMS = [...new Set([
  ...FINANCE_DISBURSEMENT_TERMS,
  '采购', '购买', '买新', '维修', '外包', '续费', '定制', '预算', '供应商',
  '公章', '盖章', '用印', '签约', '签合同', '合同', '解约', '违约', '起诉', '辞退', '开除', '涨薪', '调薪',
  '股权', '法务', '律师', '税务', '发票作废', '删库', '删除数据', '导出全部', '账号密码', '开通权限',
  '泄密', '大客户流失', '资金链',
])]

export function checkAutoForbidden(text: string): { forbidden: boolean, reasons: string[] } {
  const sensitive = AUTO_SENSITIVE_TERMS.filter(word => text.includes(word))
  const reasons = sensitive.map(w => `高敏操作(${w})`)
  if (!sensitive.length && isPurchaseIntake(text)) {
    reasons.push('高敏操作(采购更换)')
  }
  return { forbidden: reasons.length > 0, reasons }
}
