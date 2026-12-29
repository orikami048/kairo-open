import { createHash } from 'node:crypto'

export const SENSITIVE_MEMORY_PATTERN = /(?:密码|验证码|私钥|口令|密钥|助记词|\b(?:password|secret|token|api[_ -]?key|bearer)\b|sk-[\w-]{12,})/i
const OPT_OUT_MEMORY_PATTERN = /(?:不要|不用|别|勿)(?:再|帮我)?(?:记录|记住|记下|保存|存档)/

export const privateTurn = (s: string) => SENSITIVE_MEMORY_PATTERN.test(s) || OPT_OUT_MEMORY_PATTERN.test(s)

export type MemoryWriteDecision = 'exclude' | 'pending_rule' | 'episode'

export function decideMemoryWrite(input: {
  question: string
  reply: string
  pendingRule?: boolean
}): MemoryWriteDecision {
  if (privateTurn(input.question) || SENSITIVE_MEMORY_PATTERN.test(input.reply)) return 'exclude'
  if (input.pendingRule) return 'pending_rule'
  return 'episode'
}

export function normalizeFactKey(subjects: readonly string[], text: string): string {
  const normText = text
    .toLowerCase()
    .replace(/https?:\/\/[^\s，。；]+/gi, '')
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .slice(0, 120)
  const normSubjects = [...new Set(subjects)].sort().join('|')
  return createHash('sha256').update(normSubjects + '::' + normText).digest('hex').slice(0, 24)
}

// 长时间记忆半衰期衰减：新事实自然排在前面，同时保留最低底权（0.25）确保数月前的老客户/项目记忆仍可被召回。
export function timeDecay(createdIso: string, nowMs = Date.now(), halfLifeDays = 30): number {
  const ts = Date.parse(createdIso)
  if (!Number.isFinite(ts)) return 0.5
  const ageDays = Math.max(0, (nowMs - ts) / 86_400_000)
  return Math.max(0.25, Math.pow(0.5, ageDays / halfLifeDays))
}
