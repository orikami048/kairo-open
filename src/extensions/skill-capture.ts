import { privateTurn } from '../memory.ts'

export interface SkillDraft {
  name: string
  trigger: string
  body: string
}

const CAPTURE_VERBS = '(?:做成|存成|存为|保存为|保存成|记成|记为|整理成|沉淀成|沉淀为|固化成|固化为|变成|转为|生成|新建|创建|添加|更新|修改)'
const CAPTURE_NOUNS = '(?:技能|SOP|工作流|复用流程)'
const positiveCapture = new RegExp(
  `${CAPTURE_VERBS}(?:一个|一套|一条)?(?:通用|可复用)?(?:新|这个|该)?${CAPTURE_NOUNS}`
  + `|(?:把|将)[\\s\\S]{1,80}(?:做|存|保存|记|沉淀|固化|整理|改|变|转)[成为](?:一个|一套|一条)?(?:通用|可复用)?(?:新)?${CAPTURE_NOUNS}`
  + `|^(?:记住|保存)(?:这个|这套|该)(?:技能|流程|SOP|工作流)`
  + `|以后(?:遇到)?(?:这种|这类|同类).{0,18}(?:都)?按(?:这个|这套)(?:流程|方法|步骤|标准)`,
  'i',
)
const negativeCapture = new RegExp(
  `(?:不要|不用|别|勿|取消|不是|拒绝).{0,8}(?:做成|存成|存为|保存|记成|沉淀|固化|新建|创建|生成|添加|更新|修改|变成|转为).{0,10}${CAPTURE_NOUNS}`
  + `|^(?:什么是|怎么|如何|能否|能不能|可以|是否|为什么).{0,24}${CAPTURE_NOUNS}[？?吗呢。]*$`,
  'i',
)
const secretPattern = /-----BEGIN [A-Z ]*PRIVATE KEY-----|sk-[A-Za-z0-9]{20,}|(?:api[_-]?key|app[_-]?secret|access[_-]?token|password|passwd)\s*[:=]\s*['"]?[A-Za-z0-9._-]{8,}/i

export function isSkillCaptureRequest(text: string): boolean {
  const clean = text.trim()
  if (!clean || clean.length < 4 || privateTurn(clean) || negativeCapture.test(clean)) return false
  return positiveCapture.test(clean)
}

export const SKILL_CAPTURE_INSTRUCTION = [
  '5. 老板明确要求把当前流程或方法保存为可复用技能。请先正常简短回复老板，并在回复末尾单独附上一个 ```kairo-skill 代码块（合法 JSON），字段为：',
  '```kairo-skill',
  '{"name":"简短中文技能名（2-20字）","trigger":"一句话说明什么场景下自动启用（10-80字）","body":"清晰可执行的步骤、判断标准与输出要求（Markdown）"}',
  '```',
  '仅沉淀可复用的通用方法，不要写入一次性人名、金额、密码、密钥或令牌。如果步骤还不完整无法沉淀，不要输出代码块，直接向老板追问缺什么。输出 ```kairo-skill 时不要再附 ```boss-card。',
].join('\n')

function cleanSkillName(raw: string): string {
  return raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[^\p{L}\p{N}_. ()（）·-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
}

export function parseSkillDraft(text: string): { reply: string, draft?: SkillDraft, rejectedSecret?: boolean } {
  const match = text.match(/```kairo-skill\s*([\s\S]*?)```/)
  if (!match || match.index === undefined) return { reply: text.trim() }
  const before = text.slice(0, match.index).trim()
  const after = text.slice(match.index + match[0].length).trim()
  const reply = [before, after].filter(Boolean).join('\n\n').trim()
  try {
    const data = JSON.parse(match[1]) as { name?: unknown, trigger?: unknown, body?: unknown }
    const name = typeof data.name === 'string' ? cleanSkillName(data.name) : ''
    const trigger = typeof data.trigger === 'string' ? data.trigger.replace(/[\r\n]+/g, ' ').trim().slice(0, 170) : ''
    const body = typeof data.body === 'string' ? data.body.trim().slice(0, 60000) : ''
    if (!name || !body || body.length < 4) return { reply: reply || text.trim() }
    if (secretPattern.test(trigger + '\n' + body)) return { reply: reply || '已取消保存技能：内容疑似包含密钥或密码，请去除敏感信息后再试。', rejectedSecret: true }
    return {
      reply,
      draft: { name, trigger: trigger || `当涉及「${name}」相关任务时自动启用`, body },
    }
  } catch {
    return { reply: reply || text.trim() }
  }
}
