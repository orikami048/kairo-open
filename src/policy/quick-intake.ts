import { extractAmountCny } from './finance.ts'

const drive = /硬盘|固态盘|SSD|机械盘/i
const equipment = /显卡|显示器|电脑|笔记本|主机|打印机|鼠标|键盘|办公椅|设备|耗材|配件/

// 付款等实际资金操作走原有审批流程。采购只收集足够老板初步判断的信息。
export function isPurchaseIntake(text: string) {
  if (/付款|打款|订金|定金|报销|赔偿|转账|服务器.{0,8}故障/.test(text)) return false
  return /采购|购买|买\s*(?:\d+|[一二两三四五六七八九十]+)?\s*(?:件|张|块|台|套|个)/.test(text) || ((drive.test(text) || equipment.test(text)) &&
    /买|换|坏了|故障|报废|不能用|开不了机/.test(text))
}

export function quickIntake(text: string) {
  if (!isPurchaseIntake(text) || /转(?:给)?老板/.test(text)) return
  const priced = extractAmountCny(text) !== null
  // 数字型号可以独立出现（如“一件4080”）。不要把金额、数量当作规格。
  const spec = /型号\s*[为是:：]?\s*[\da-z]|[a-z]{1,8}[- ]?\d{2,}|\d+(?:\.\d+)?\s*(?:英寸|寸|GB|TB|G|T|K|厘米)|(?<![\d￥¥])\d{3,5}(?!\d|\s*(?:元|块|万|千|件|张|台|个|套|[.,，]\d))/i.test(text)
  const missing = []
  if (drive.test(text) && !spec) missing.push('硬盘大概需要几TB')
  else if (!priced && equipment.test(text) && !spec) missing.push('大致是什么型号或规格')
  if (!priced) missing.push('预算大概多少')
  if (!missing.length) return
  return missing.join('，') + '？不确定也可以直接回复「转老板」。'
}
