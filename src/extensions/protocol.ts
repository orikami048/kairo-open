// 提取扩展宿主与懒加载技能的内部协议 JSON（如 {"kairoMcp":...} / {"kairoSkills":[...]}）。
// 兼容模型在调用前顺手附带简短中文过渡语、Markdown 代码围栏或连续输出多条调用，
// 同时严格拒绝长文引用、正文夹带或尾部带说明文字的伪造/示例 JSON，防止提示词注入误触发。

const MAX_PREAMBLE_CHARS = 200
const MAX_PREAMBLE_LINES = 3

function scanJsonObject(text: string, start: number): number {
  if (text[start] !== '{') return -1
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return i + 1
    }
  }
  return -1
}

export interface ExtractedProtocolJson {
  raw: string
  /** true 表示整条输出原本就是该协议 JSON（或其代码围栏），语法错误应按协议异常阻断 */
  whole: boolean
}

export function extractProtocolJson(
  text: string,
  key: 'kairoMcp' | 'kairoSkills',
): ExtractedProtocolJson | undefined {
  const trimmed = text.trim()
  if (!trimmed.includes(`"${key}"`)) return undefined

  const startRe = new RegExp(`\\{\\s*"${key}"\\s*:`)
  const anchoredStartRe = new RegExp(`^\\{\\s*"${key}"\\s*:`)
  const match = startRe.exec(trimmed)
  if (!match) return undefined

  const before = trimmed.slice(0, match.index)
  const fenceOpen = before.match(/(?:^|\r?\n)[ \t]*```(?:json)?(?:[ \t]*\r?\n|[ \t]+)[ \t]*$/i)
  const inFence = Boolean(fenceOpen)
  const preambleRaw = fenceOpen ? before.slice(0, fenceOpen.index!) : before
  const preamble = preambleRaw.trim()
  const whole = preamble.length === 0

  if (!whole) {
    if (preamble.length > MAX_PREAMBLE_CHARS) return undefined
    if (preamble.includes('```')) return undefined
    const nonEmptyLines = preamble.split(/\r?\n/).filter(line => line.trim().length > 0)
    if (nonEmptyLines.length > MAX_PREAMBLE_LINES) return undefined
    // 无代码围栏时，JSON 必须另起一行或紧跟冒号，避免正文句子中嵌出的示例误触发
    if (!inFence && !/\r?\n[ \t]*$/.test(preambleRaw) && !/[:：][ \t]*$/.test(preambleRaw)) {
      return undefined
    }
  }

  const end = scanJsonObject(trimmed, match.index)
  if (end < 0) {
    return whole ? { raw: trimmed.slice(match.index).replace(/\s*```$/, ''), whole: true } : undefined
  }

  // 校验 JSON 后方只能是空白、对应的闭合围栏，或模型连续堆叠的同类协议 JSON（严禁尾部跟正文说明）
  let pos = end
  let openFence = inFence
  while (pos < trimmed.length) {
    while (pos < trimmed.length && /\s/.test(trimmed[pos])) pos++
    if (pos >= trimmed.length) break

    if (openFence && trimmed.startsWith('```', pos)) {
      pos += 3
      openFence = false
      continue
    }

    if (!openFence) {
      const nextFence = trimmed.slice(pos).match(/^```(?:json)?(?:[ \t]*\r?\n|[ \t]+)/i)
      if (nextFence) {
        pos += nextFence[0].length
        openFence = true
        while (pos < trimmed.length && /\s/.test(trimmed[pos])) pos++
      }
    }

    if (!anchoredStartRe.test(trimmed.slice(pos))) return undefined
    const nextEnd = scanJsonObject(trimmed, pos)
    if (nextEnd < 0) return undefined
    try {
      const parsed = JSON.parse(trimmed.slice(pos, nextEnd)) as Record<string, unknown>
      if (!parsed || typeof parsed !== 'object' || !(key in parsed)) return undefined
    } catch {
      return undefined
    }
    pos = nextEnd
  }

  return { raw: trimmed.slice(match.index, end), whole }
}
