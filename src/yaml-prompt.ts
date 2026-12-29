import { isAlias, isMap, isPair, isScalar, isSeq, parseAllDocuments, stringify } from 'yaml'
import { z } from 'zod'

export const YAML_PROMPT_CONTENT_FIELDS = ['角色', '判断', '依据', '表达', '行动边界', '补充偏好'] as const
export type YamlPromptContentField = typeof YAML_PROMPT_CONTENT_FIELDS[number]

const ALLOWED_KEYS = new Set<string>(['版本', ...YAML_PROMPT_CONTENT_FIELDS])

export interface ParsedYamlPrompt {
  version: 1
  fields: Record<YamlPromptContentField, string>
  rawYaml: string
  renderedText: string
  bodyChars: number
  rawBytes: number
}

export class YamlPromptError extends Error {
  line?: number
  col?: number
  constructor(message: string, line?: number, col?: number) {
    super(line !== undefined ? `YAML 校验失败（第 ${line} 行${col !== undefined ? `第 ${col} 列` : ''}）：${message}` : `YAML 校验失败：${message}`)
    this.line = line
    this.col = col
  }
}

const parsedSchema = z.object({
  版本: z.literal(1),
  角色: z.string().optional().default(''),
  判断: z.string().optional().default(''),
  依据: z.string().optional().default(''),
  表达: z.string().optional().default(''),
  行动边界: z.string().optional().default(''),
  补充偏好: z.string().optional().default(''),
}).strict()

function checkNoForbiddenNode(node: unknown, pathLabel: string): void {
  if (!node || typeof node !== 'object') return
  if (isAlias(node)) {
    throw new YamlPromptError(`${pathLabel} 禁止使用 YAML 别名（*alias）`)
  }
  const tagged = node as { tag?: string, anchor?: string }
  if (tagged.tag) {
    throw new YamlPromptError(`${pathLabel} 禁止使用自定义标签（${tagged.tag}）`)
  }
  if (tagged.anchor) {
    throw new YamlPromptError(`${pathLabel} 禁止使用 YAML 锚点（&${tagged.anchor}）`)
  }
  if (isMap(node) || isSeq(node)) {
    throw new YamlPromptError(`${pathLabel} 必须为纯文本字符串，不支持嵌套对象或数组`)
  }
}

export function parseStructuredYamlPrompt(
  rawInput: string,
  limits: { maxRawBytes: number, maxBodyChars: number },
): ParsedYamlPrompt {
  if (typeof rawInput !== 'string') {
    throw new YamlPromptError('内容必须为 UTF-8 字符串')
  }
  const normalized = rawInput.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  if (!normalized.trim()) {
    throw new YamlPromptError('内容不能为空；如需还原请点击「恢复默认」')
  }
  const rawBytes = Buffer.byteLength(normalized, 'utf8')
  if (rawBytes > limits.maxRawBytes) {
    throw new YamlPromptError(`原始 YAML 体积不能超过 ${Math.floor(limits.maxRawBytes / 1024)} KiB（当前 ${rawBytes} 字节）`)
  }

  const docs = parseAllDocuments(normalized, {
    version: '1.2',
    strict: true,
    uniqueKeys: true,
    merge: false,
    schema: 'core',
  })
  if (docs.length !== 1) {
    throw new YamlPromptError('仅支持单个 YAML 文档（禁止使用 --- 分隔多文档）')
  }
  const doc = docs[0]
  if (doc.errors.length > 0) {
    const first = doc.errors[0]
    const pos = first.linePos?.[0]
    throw new YamlPromptError(first.message.split('\n')[0] || '语法错误', pos?.line, pos?.col)
  }
  if (doc.warnings.length > 0) {
    const first = doc.warnings[0]
    const pos = first.linePos?.[0]
    throw new YamlPromptError(first.message.split('\n')[0] || '包含不安全的 YAML 语法', pos?.line, pos?.col)
  }

  const root = doc.contents
  if (!root || !isMap(root)) {
    throw new YamlPromptError('顶层必须是单层键值对（Mapping）')
  }
  if ((root as { tag?: string }).tag || (root as { anchor?: string }).anchor) {
    throw new YamlPromptError('顶层禁止使用 YAML 标签或锚点')
  }

  const seenKeys = new Set<string>()
  const plain: Record<string, unknown> = {}

  for (const item of root.items) {
    if (!isPair(item) || !isScalar(item.key)) {
      throw new YamlPromptError('顶层键名必须是纯文本字段')
    }
    const keyNode = item.key as { value?: unknown, tag?: string, anchor?: string }
    if (keyNode.tag || keyNode.anchor) {
      throw new YamlPromptError('字段名禁止使用标签或锚点')
    }
    const keyStr = typeof keyNode.value === 'string' ? keyNode.value : String(keyNode.value ?? '')
    if (keyStr === '<<') {
      throw new YamlPromptError('禁止使用 YAML 合并键（<<）')
    }
    if (!ALLOWED_KEYS.has(keyStr)) {
      throw new YamlPromptError(`不支持的字段「${keyStr}」（仅允许：版本、${YAML_PROMPT_CONTENT_FIELDS.join('、')}）`)
    }
    if (seenKeys.has(keyStr)) {
      throw new YamlPromptError(`字段「${keyStr}」重复定义`)
    }
    seenKeys.add(keyStr)

    const valNode = item.value
    if (valNode === null || valNode === undefined) {
      plain[keyStr] = keyStr === '版本' ? undefined : ''
      continue
    }
    checkNoForbiddenNode(valNode, `字段「${keyStr}」`)
    if (!isScalar(valNode)) {
      throw new YamlPromptError(`字段「${keyStr}」必须为标量值`)
    }
    if (keyStr === '版本') {
      if (typeof valNode.value !== 'number' || !Number.isInteger(valNode.value)) {
        throw new YamlPromptError('字段「版本」必须为整数 1')
      }
      plain[keyStr] = valNode.value
    } else {
      if (valNode.value === null || valNode.value === undefined) {
        plain[keyStr] = ''
      } else if (typeof valNode.value !== 'string') {
        throw new YamlPromptError(`字段「${keyStr}」必须为字符串（若含数字请加引号）`)
      } else {
        plain[keyStr] = valNode.value.trim()
      }
    }
  }

  const checked = parsedSchema.safeParse(plain)
  if (!checked.success) {
    const issue = checked.error.issues[0]
    const fieldName = issue?.path?.length ? `字段「${String(issue.path[0])}」` : '配置'
    throw new YamlPromptError(
      issue?.path?.[0] === '版本' ? '缺少「版本: 1」或版本不为 1' : `${fieldName}格式不正确`,
    )
  }

  const fields: Record<YamlPromptContentField, string> = {
    角色: checked.data.角色,
    判断: checked.data.判断,
    依据: checked.data.依据,
    表达: checked.data.表达,
    行动边界: checked.data.行动边界,
    补充偏好: checked.data.补充偏好,
  }

  const nonEmptySections = YAML_PROMPT_CONTENT_FIELDS.filter(k => fields[k].length > 0)
  if (!nonEmptySections.length) {
    throw new YamlPromptError('至少需要填写一个非空内容字段（角色 / 判断 / 依据 / 表达 / 行动边界 / 补充偏好）')
  }

  const renderedText = nonEmptySections.map(k => `【${k}】\n${fields[k]}`).join('\n\n')
  const bodyChars = nonEmptySections.reduce((sum, k) => sum + fields[k].length, 0)
  if (bodyChars > limits.maxBodyChars) {
    throw new YamlPromptError(`正文总字数不能超过 ${limits.maxBodyChars} 字（当前 ${bodyChars} 字）`)
  }

  return {
    version: 1,
    fields,
    rawYaml: normalized.trimEnd() + '\n',
    renderedText,
    bodyChars,
    rawBytes,
  }
}

export function wrapLegacyMarkdownAsYaml(legacyMarkdown: string): string {
  const clean = legacyMarkdown.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim()
  return stringify({
    版本: 1,
    补充偏好: clean,
  }, {
    lineWidth: 0,
    defaultStringType: 'BLOCK_LITERAL',
    defaultKeyType: 'PLAIN',
  }).trimEnd() + '\n'
}
