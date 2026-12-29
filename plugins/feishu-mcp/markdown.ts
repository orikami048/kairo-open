export interface FeishuTextElementStyle {
  bold?: boolean
  italic?: boolean
  strikethrough?: boolean
  inline_code?: boolean
  link?: { url: string }
}

export interface FeishuTextElement {
  text_run: {
    content: string
    text_element_style?: FeishuTextElementStyle
  }
}

export type FeishuDocxBlock =
  | { block_type: 2, text: { elements: FeishuTextElement[] } }
  | { block_type: 3, heading1: { elements: FeishuTextElement[] } }
  | { block_type: 4, heading2: { elements: FeishuTextElement[] } }
  | { block_type: 5, heading3: { elements: FeishuTextElement[] } }
  | { block_type: 12, bullet: { elements: FeishuTextElement[] } }
  | { block_type: 13, ordered: { elements: FeishuTextElement[] } }
  | { block_type: 14, code: { elements: FeishuTextElement[], style?: { language?: number, wrap?: boolean } } }
  | { block_type: 15, quote: { elements: FeishuTextElement[] } }
  | { block_type: 22, divider: Record<string, never> }
  | { block_type: 27, image: Record<string, never> }

export type FeishuMarkdownSegment =
  | { kind: 'blocks', blocks: FeishuDocxBlock[] }
  | { kind: 'image', alt: string, src: string }

const MAX_BLOCK_CHARS = 1800

// 飞书 DocX 代码块常用语言枚举（1 = PlainText）
const CODE_LANG_MAP: Record<string, number> = {
  plaintext: 1, text: 1, txt: 1,
  bash: 7, sh: 7, shell: 7, zsh: 7,
  c: 10, cpp: 9, 'c++': 9, cs: 8, csharp: 8,
  css: 12, dockerfile: 18, go: 22, golang: 22,
  html: 24, java: 29, js: 30, javascript: 30,
  json: 28, kotlin: 32, markdown: 39, md: 39,
  php: 43, powershell: 46, ps1: 46, py: 49, python: 49,
  ruby: 52, rust: 53, sql: 56, swift: 60,
  toml: 62, ts: 63, typescript: 63, xml: 66, yaml: 67, yml: 67,
}

function sanitizeText(raw: string): string {
  return raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '')
}

function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

export function parseInlineElements(raw: string): FeishuTextElement[] {
  const clean = sanitizeText(raw)
  if (!clean) return [{ text_run: { content: ' ' } }]

  const elements: FeishuTextElement[] = []
  // 匹配行内代码、加粗、斜体、删除线、Markdown 链接
  const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|\*[^*\n]+\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\))/g
  let lastIndex = 0
  let match: RegExpExecArray | null

  while ((match = pattern.exec(clean)) !== null) {
    if (match.index > lastIndex) {
      elements.push({ text_run: { content: clean.slice(lastIndex, match.index) } })
    }
    const token = match[0]
    if (token.startsWith('`') && token.endsWith('`')) {
      elements.push({ text_run: { content: token.slice(1, -1), text_element_style: { inline_code: true } } })
    } else if ((token.startsWith('**') && token.endsWith('**')) || (token.startsWith('__') && token.endsWith('__'))) {
      elements.push({ text_run: { content: token.slice(2, -2), text_element_style: { bold: true } } })
    } else if (token.startsWith('~~') && token.endsWith('~~')) {
      elements.push({ text_run: { content: token.slice(2, -2), text_element_style: { strikethrough: true } } })
    } else if (token.startsWith('*') && token.endsWith('*')) {
      elements.push({ text_run: { content: token.slice(1, -1), text_element_style: { italic: true } } })
    } else if (match[2] && match[3] && isSafeHttpUrl(match[3])) {
      elements.push({ text_run: { content: match[2], text_element_style: { link: { url: match[3] } } } })
    } else {
      elements.push({ text_run: { content: token } })
    }
    lastIndex = pattern.lastIndex
  }

  if (lastIndex < clean.length) {
    elements.push({ text_run: { content: clean.slice(lastIndex) } })
  }
  return elements.length ? elements : [{ text_run: { content: clean } }]
}

function splitLongText(raw: string, maxChars = MAX_BLOCK_CHARS): string[] {
  const clean = sanitizeText(raw)
  if (clean.length <= maxChars) return [clean]
  const chunks: string[] = []
  let rest = clean
  while (rest.length > maxChars) {
    let cut = rest.lastIndexOf('\n', maxChars)
    if (cut < maxChars * 0.5) cut = rest.lastIndexOf('。', maxChars)
    if (cut < maxChars * 0.5) cut = rest.lastIndexOf(' ', maxChars)
    if (cut < maxChars * 0.5) cut = maxChars
    else cut += 1
    chunks.push(rest.slice(0, cut).trimEnd())
    rest = rest.slice(cut).trimStart()
  }
  if (rest) chunks.push(rest)
  return chunks
}

function parseStandaloneImageLine(trimmed: string): { alt: string, src: string } | null {
  // 支持 ![alt](path)、![alt](<path with spaces>)、![alt](path "title")
  const mdImg = trimmed.match(/^!\[([^\]]*)\]\(\s*(?:<([^>]+)>|([^\s)]+))(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)$/)
  if (mdImg) {
    const src = (mdImg[2] || mdImg[3] || '').trim()
    if (src) return { alt: sanitizeText(mdImg[1] || '').trim(), src }
  }
  // 支持单行 HTML <img src="..." alt="...">
  const htmlImg = trimmed.match(/^<img\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*\/?>$/i)
  if (htmlImg) {
    const src = (htmlImg[1] || htmlImg[2] || '').trim()
    const altMatch = trimmed.match(/\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i)
    const alt = sanitizeText((altMatch?.[1] || altMatch?.[2] || '')).trim()
    if (src) return { alt, src }
  }
  return null
}

/**
 * 将标准 Markdown 拆分为按阅读顺序排列的「文本块切片 + 独立图片节点」序列，
 * 供飞书文档上传器按原位置先写块、再插入本地图片。
 */
export function markdownToFeishuSegments(markdown: string): FeishuMarkdownSegment[] {
  const normalized = markdown.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const lines = normalized.split('\n')
  const segments: FeishuMarkdownSegment[] = []
  let blocks: FeishuDocxBlock[] = []

  const pushBlocksSegment = () => {
    if (!blocks.length) return
    segments.push({ kind: 'blocks', blocks })
    blocks = []
  }

  let inCode = false
  let codeLang = 1
  let codeLines: string[] = []
  let paragraphLines: string[] = []

  const flushParagraph = () => {
    if (!paragraphLines.length) return
    const text = paragraphLines.join('\n').trim()
    paragraphLines = []
    if (!text) return
    for (const chunk of splitLongText(text)) {
      blocks.push({ block_type: 2, text: { elements: parseInlineElements(chunk) } })
    }
  }

  const flushCode = () => {
    const rawCode = sanitizeText(codeLines.join('\n'))
    codeLines = []
    if (!rawCode.trim()) return
    for (const chunk of splitLongText(rawCode, MAX_BLOCK_CHARS)) {
      blocks.push({
        block_type: 14,
        code: {
          elements: [{ text_run: { content: chunk } }],
          style: { language: codeLang, wrap: true },
        },
      })
    }
  }

  for (const line of lines) {
    const fence = line.match(/^\s*```([a-zA-Z0-9_+-]*)\s*$/)
    if (fence) {
      if (inCode) {
        flushCode()
        inCode = false
        codeLang = 1
      } else {
        flushParagraph()
        inCode = true
        const key = (fence[1] || '').toLowerCase()
        codeLang = CODE_LANG_MAP[key] ?? 1
      }
      continue
    }

    if (inCode) {
      codeLines.push(line)
      continue
    }

    const trimmed = line.trim()
    if (!trimmed) {
      flushParagraph()
      continue
    }

    const img = parseStandaloneImageLine(trimmed)
    if (img) {
      flushParagraph()
      pushBlocksSegment()
      segments.push({ kind: 'image', alt: img.alt, src: img.src })
      continue
    }

    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
      flushParagraph()
      blocks.push({ block_type: 22, divider: {} })
      continue
    }

    const heading = trimmed.match(/^(#{1,6})\s+(.+)$/)
    if (heading) {
      flushParagraph()
      const level = heading[1].length
      const content = heading[2].replace(/\s+#+\s*$/, '').trim()
      const elements = parseInlineElements(content.slice(0, MAX_BLOCK_CHARS))
      if (level === 1) blocks.push({ block_type: 3, heading1: { elements } })
      else if (level === 2) blocks.push({ block_type: 4, heading2: { elements } })
      else blocks.push({ block_type: 5, heading3: { elements } })
      continue
    }

    const quote = trimmed.match(/^>\s?(.*)$/)
    if (quote) {
      flushParagraph()
      for (const chunk of splitLongText(quote[1] || ' ')) {
        blocks.push({ block_type: 15, quote: { elements: parseInlineElements(chunk) } })
      }
      continue
    }

    const bullet = line.match(/^\s*[-*+]\s+(.+)$/)
    if (bullet) {
      flushParagraph()
      for (const chunk of splitLongText(bullet[1])) {
        blocks.push({ block_type: 12, bullet: { elements: parseInlineElements(chunk) } })
      }
      continue
    }

    const ordered = line.match(/^\s*\d+[.)]\s+(.+)$/)
    if (ordered) {
      flushParagraph()
      for (const chunk of splitLongText(ordered[1])) {
        blocks.push({ block_type: 13, ordered: { elements: parseInlineElements(chunk) } })
      }
      continue
    }

    // 表格分隔行（|---|---|）跳过，表格行转为简洁文本行
    if (/^\|[\s:|-]+\|$/.test(trimmed)) {
      flushParagraph()
      continue
    }
    if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
      flushParagraph()
      const cells = trimmed.slice(1, -1).split('|').map(c => c.trim()).filter(Boolean)
      if (cells.length) {
        blocks.push({ block_type: 2, text: { elements: parseInlineElements(cells.join(' ｜ ')) } })
      }
      continue
    }

    paragraphLines.push(trimmed)
  }

  if (inCode) flushCode()
  flushParagraph()
  pushBlocksSegment()
  return segments
}

/**
 * 将标准 Markdown 转为飞书 DocX Block 列表（支持 H1-H3、列表、引用、代码块、分割线与行内样式）。
 * 超长段落与代码块自动切片，避免单 block 超限。
 */
export function markdownToFeishuBlocks(markdown: string): FeishuDocxBlock[] {
  const out: FeishuDocxBlock[] = []
  for (const seg of markdownToFeishuSegments(markdown)) {
    if (seg.kind === 'blocks') {
      out.push(...seg.blocks)
    } else if (isSafeHttpUrl(seg.src)) {
      out.push({
        block_type: 2,
        text: { elements: [{ text_run: { content: seg.alt || seg.src, text_element_style: { link: { url: seg.src } } } }] },
      })
    } else {
      out.push({
        block_type: 2,
        text: { elements: [{ text_run: { content: `[图片：${seg.alt || seg.src}]` } }] },
      })
    }
  }
  return out
}

export function chunkBlocks<T>(items: readonly T[], batchSize = 40): T[][] {
  const size = Math.max(1, Math.min(50, batchSize))
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size))
  }
  return out
}
