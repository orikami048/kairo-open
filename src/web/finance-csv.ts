import { Store } from '../store.ts'

function csvCell(value: unknown) {
  let str = String(value ?? '')
  if (/^[=+\-@\t\r]/.test(str)) str = "'" + str
  return /[",\r\n]/.test(str) ? '"' + str.replaceAll('"', '""') + '"' : str
}

function financeStatusLabel(status: string) {
  return ({ pending_finance: '待财务打款', paid: '已打款', returned: '退回补材料', cancelled: '已作废' })[status] || status
}

export function buildFinanceCsv(rows: ReturnType<Store['listFinanceApprovals']>) {
  const header = ['审批单号', '状态', '批准金额(元)', '业务线', '事项', '申请人', '老板批示', '批准时间', '财务执行人', '打款/处理备注', '处理时间', '原始凭证链接', '飞书审批留痕ID']
  const lines = [header.map(csvCell).join(',')]
  for (const r of rows) {
    lines.push([
      r.approvalId,
      financeStatusLabel(r.status),
      r.amountCny ?? '',
      r.domain,
      r.scenario,
      r.applicantName,
      r.bossDecision,
      r.approvedAt,
      r.financeName || r.financeOpenId,
      r.voucherNote,
      r.handledAt ?? '',
      r.evidenceLinks.join(' | '),
      r.feishuInstanceId ?? '',
    ].map(csvCell).join(','))
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n'
}
