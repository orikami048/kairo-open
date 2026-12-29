export type GrillStep =
  | { kind: 'ask'; question: string; options: string[]; recommended: number; why: string }
  | { kind: 'summary'; title: string; summary: string; keyPoints: string[]; open: string[] }

type Action = 'start' | 'finish' | 'cancel' | 'status' | 'answer'

export function parseGrillCommand(text: string): { action: Action; text: string } | undefined {
  if (!/^\/grill-me(?=\s|$)/u.test(text)) return
  const body = text.slice('/grill-me'.length).trim()
  switch (body) {
    case 'finish': case '总结': return { action: 'finish', text: '' }
    case 'cancel': case '退出': return { action: 'cancel', text: '' }
    case 'status': case '状态': return { action: 'status', text: '' }
  }
  if (/^answer(?=\s|$)/u.test(body)) return { action: 'answer', text: body.slice(6).trim() }
  return { action: 'start', text: body }
}

// Only allow short prose around a single payload. Never search inside a failed wrapper.
function payload(raw: string): string | undefined {
  if (raw.length > 32768) return
  const source = raw.trim()
  const fenced = source.includes('```')
  const start = source.indexOf(fenced ? '```' : '{')
  const end = source.lastIndexOf(fenced ? '```' : '}')
  if (start < 0 || end <= start) return
  const before = source.slice(0, start)
  const after = source.slice(end + (fenced ? 3 : 1))
  if (before.length + after.length > 200 || /[{}\[\]`"]/.test(before + after)) return
  if (!fenced) return source.slice(start, end + 1)
  if ((before && !/\n[ \t]*$/.test(before)) || (after && !/^[ \t]*\r?\n/.test(after))) return
  const block = source.slice(start + 3, end)
  if (block.includes('```') || !/^(?:grill|json)[ \t]*\r?\n/i.test(block) || !/\n[ \t]*$/.test(block)) return
  return block.slice(block.indexOf('\n') + 1).trim()
}

function field(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string' || value.length > max || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) return
  return value.trim() || undefined
}

function list(value: unknown, maxItems: number, maxLength: number): string[] | undefined {
  if (!Array.isArray(value) || value.length > maxItems) return
  const result: string[] = []
  for (const item of value) {
    const s = field(item, maxLength)
    if (!s) return
    result.push(s)
  }
  return result
}

export function parseGrillStep(raw: string): GrillStep | undefined {
  const json = payload(raw)
  if (!json || !json.startsWith('{')) return
  let parsed: unknown
  try { parsed = JSON.parse(json) } catch { return }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
  const obj = parsed as Record<string, unknown>
  const keys = Object.keys(obj)
  // Both schemas have five keys. Count separators outside strings before accepting
  // JSON.parse's last-value-wins handling of repeated (even escaped) keys.
  const structure = json.replace(/"(?:[^"\\]|\\.)*"/g, '')
  if (keys.length !== 5 || structure.split(':').length !== 6 || !keys.includes('kind')) return
  if (obj.kind === 'ask' && ['question', 'options', 'recommended', 'why'].every(k => keys.includes(k))) {
    const question = field(obj.question, 500)
    const options = list(obj.options, 4, 200)
    const why = field(obj.why, 500)
    const recommended = obj.recommended
    if (!question || !why || !options || options.length < 2 || new Set(options).size !== options.length) return
    if (typeof recommended !== 'number' || !Number.isInteger(recommended) ||
        recommended < 0 || recommended >= options.length) return
    return { kind: 'ask', question, options, recommended, why }
  }
  if (obj.kind === 'summary' && ['title', 'summary', 'keyPoints', 'open'].every(k => keys.includes(k))) {
    const title = field(obj.title, 120)
    const summary = field(obj.summary, 2000)
    const keyPoints = list(obj.keyPoints, 20, 500)
    const open = list(obj.open, 20, 500)
    if (title && summary && keyPoints && open) return { kind: 'summary', title, summary, keyPoints, open }
  }
}

export function renderGrillStep(step: GrillStep): string {
  if (step.kind === 'ask') {
    const numbered = step.options.map((s, i) => `${i + 1}. ${s}`)
    return [step.question, ...numbered, `推荐：${numbered[step.recommended]}`, `原因：${step.why}`].join('\n')
  }
  const bullets = (items: string[]) => items.length ? items.map(s => `- ${s}`).join('\n') : '暂无'
  return [step.title, step.summary, '已定：', bullets(step.keyPoints), '未决：', bullets(step.open)].join('\n')
}

export function grillAnswer(step: Extract<GrillStep, { kind: 'ask' }>, text: string): string {
  const answer = text.trim()
  const token = answer.replace(/[０-９Ａ-Ｚａ-ｚ＋－]/g, c => c.normalize('NFKC'))
  if (/^(?:按推荐|按建议|采纳建议|采纳推荐|推荐|用推荐)$/.test(token)) return step.options[step.recommended] ?? ''
  if (/^[+-]?\d+$/.test(token)) return step.options[Number(token) - 1] ?? ''
  if (/^[a-z]$/i.test(token)) return step.options[token.toUpperCase().charCodeAt(0) - 65] ?? ''
  return answer
}
