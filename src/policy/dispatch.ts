import type { DispatchSnapshot, DispatchTargetRecord } from '../dispatch/contracts.ts'

export function normalizeAlias(raw: string): string {
  return raw.normalize('NFKC').replace(/[\s\u200b]+/gu, '').toLowerCase()
}

export function isPureDispatchAck(text: string, attachments?: readonly string[]): boolean {
  return !attachments?.length && /^(?:收到(?:了|啦|哈)?|已收到|确认收到|已确认|确认|知悉|已知悉|明白(?:了)?|好的|好|ok|okay|收到收到|👌|👍|✅)[!。.!~]*$/iu
    .test(text.normalize('NFKC').trim())
}

export function classifyDispatchReply(text: string): 'ack' | 'blocked' | 'declined' | 'completion_claimed' | 'replied' {
  if (isPureDispatchAck(text)) return 'ack'
  if (/拒绝|不接受|不接(?:单|了)|不愿意|无法办理|不负责|不归我|办不了|decline/i.test(text)) return 'declined'
  if (/卡住|卡点|卡在|阻塞|受阻|缺少|无法|做不了|需要协助|有困难|有问题|blocked/i.test(text)
    && !/没有问题|没有卡点|无卡点/.test(text)) return 'blocked'
  if (!/未|没|还差|尚需|不能|不曾|[?？]/.test(text) && /已(?:经)?(?:完成|办完|处理完|搞定|提交)|完成了|搞定了|^完成$|^done\b/i.test(text)) return 'completion_claimed'
  return 'replied'
}

const minute = 60_000
const day = 1440 * minute
// Shanghai uses UTC+8 without daylight saving. Work in shifted UTC regardless of host TZ.
function workDay(ms: number) {
  const date = new Date(ms + 480 * minute)
  const open = date.setUTCHours(9, 0, 0, 0) - 480 * minute
  return { open, close: open + 600 * minute, weekday: date.getUTCDay() }
}

export function isWorkingTime(ms: number) {
  const { open, close, weekday } = workDay(ms)
  return weekday >= 1 && weekday <= 5 && ms >= open && ms < close
}

export function addWorkingMinutes(startMs: number, minutes: number): number {
  if (!Number.isFinite(startMs) || !Number.isFinite(minutes)) throw new RangeError('无效时间')
  if (minutes <= 0) return startMs
  let remaining = minutes * minute
  let time = startMs
  for (;;) {
    const { open, close, weekday } = workDay(time)
    if (!Number.isFinite(open)) throw new RangeError('超出日期范围')
    time = Math.max(time, open)
    if (weekday >= 1 && weekday <= 5 && time < close) {
      if (remaining < close - time) return time + remaining
      remaining -= close - time
      if (remaining >= 3000 * minute) {
        const weeks = Math.floor(remaining / (3000 * minute))
        remaining %= 3000 * minute
        time = open + (weeks * 7 + 1) * day
        continue
      }
    }
    time = open + day
  }
}

export function dispatchExcerpt(raw: string) {
  const text = raw.normalize('NFKC').replace(/\s+/g, ' ').trim()
  if (/密码|口令|密钥|秘钥|验证码|银行卡|账号|卡号|token|password|secret|bearer|api.?key|sk[-_]|https?:|www\.|(?:\d[ -]*){11}|[a-z0-9_-]{16}/i.test(text)) return '敏感内容已隐藏'
  return text.length > 40 ? text.slice(0, 39) + '…' : text
}

export function formatBossDispatchNotice(kind: string, snapshot: DispatchSnapshot, target?: DispatchTargetRecord, extra = ''): string {
  const { dispatch, counts } = snapshot
  const title = dispatchExcerpt(dispatch.title) || '协同事项'
  const name = target && kind !== 'all' ? dispatchExcerpt(target.displayName) : ''
  const total = counts.total
  const done = dispatch.mode === 'ack' ? '确认' : dispatch.mode === 'collect' ? '回复' : '完成'
  const labels: Record<string, string> = {
    all: `全员已${done}（${total}/${total}）`,
    escalated: `已提醒，仍有 ${counts.pending} 人未确认`,
    blocked: '遇到卡点', declined: '拒绝办理', acknowledged: '已确认', completed: '已完成', replied: '已回复',
  }
  const detail = (kind === 'all' && target && extra ? dispatchExcerpt(target.displayName) + ' ' : '') + dispatchExcerpt(extra)
  return `【${title}】${name}${labels[kind] ?? '有新进展'}${detail ? ' · ' + detail : ''}`
}
