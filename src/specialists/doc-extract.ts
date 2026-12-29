import { extname, win32 } from 'node:path'
import { crc32, inflateRawSync } from 'node:zlib'

export const MAX_SPECIALIST_UPLOAD_BYTES = 5 * 1024 * 1024
export const DEFAULT_MAX_EXTRACT_CHARS = 32_000

export type ExtractedSpecialistAttachment =
  | { kind: 'text'; fileName: string; ext: string; text: string; originalBytes: number; truncated: boolean }
  | { kind: 'image'; fileName: string; ext: '.png' | '.jpg' | '.webp' | '.gif'; buffer: Buffer; originalBytes: number }

export class DocExtractError extends Error {}

const TEXT_EXTS = new Set(['.md', '.txt', '.csv', '.tsv', '.json', '.xml', '.yaml', '.yml', '.log', '.html', '.htm'])
const IMAGE_EXTS = new Set(['.png', '.jpeg', '.jpg', '.webp', '.gif'])
const MAX_ENTRY_BYTES = 4 * 1024 * 1024
const MAX_TOTAL_BYTES = 10 * 1024 * 1024
const MAX_SHEETS = 12
const MAX_ROWS = 400

export function sanitizeUploadFileName(raw: string): string {
  if (typeof raw !== 'string') throw new DocExtractError('附件文件名无效')
  // 同时处理两种路径分隔符，去掉双向控制字符，避免显示的后缀与实际后缀不符。
  let name = win32.basename(raw).slice(-240)
    .replace(/[\p{Cc}\p{Cf}\p{Cs}<>:"/\\|?*]/gu, '')
    .replace(/^[.\s]+|[.\s]+$/g, '')
  if (/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(name)) name = '_' + name
  return name || '附件'
}

function limit(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value < 0) throw new DocExtractError('附件大小或字符上限无效')
  return value
}

function decodeBase64(raw: string, maxBytes: number): Buffer {
  const invalid = '附件的 Base64 编码无效'
  const tooLarge = '附件体积超过上传上限（' + maxBytes + ' 字节）'
  if (typeof raw !== 'string') throw new DocExtractError(invalid)
  // 先限制前缀和编码总长，再切片、校验和分配 Buffer。Node 默认会忽略非法字符。
  const maxLength = Math.ceil(maxBytes / 3) * 4
  if (raw.length > maxLength + 1024 + 'data:;base64,'.length) throw new DocExtractError(tooLarge)
  const prefix = /^data:[^,\x00-\x1f]{0,1024};base64,/i.exec(raw)?.[0].length ?? 0
  const length = raw.length - prefix
  if (!length) throw new DocExtractError('附件内容为空')
  if (length > maxLength) throw new DocExtractError(tooLarge)
  const padding = raw.endsWith('==') ? 2 : raw.endsWith('=') ? 1 : 0
  const bytes = length / 4 * 3 - padding
  if (length % 4 || /[^A-Za-z0-9+/]/.test(raw.slice(prefix, raw.length - padding))) {
    throw new DocExtractError(invalid)
  }
  if (bytes > maxBytes) throw new DocExtractError(tooLarge)
  // 最后一个六位组中未使用的低位必须为零。
  if (padding) {
    const last = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'.indexOf(raw[raw.length - padding - 1])
    if (last & (padding === 2 ? 15 : 3)) throw new DocExtractError(invalid)
  }
  const buf = Buffer.from(raw.slice(prefix), 'base64')
  if (!buf.length || buf.length !== bytes) throw new DocExtractError(invalid)
  if (buf.length > maxBytes) throw new DocExtractError(tooLarge)
  return buf
}

function imageExt(buf: Buffer) {
  if (buf.length >= 8 && buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a) return '.png'
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg'
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return '.webp'
  const gif = buf.toString('latin1', 0, 6)
  if (gif === 'GIF87a' || gif === 'GIF89a') return '.gif'
  return null
}

export function parseSpecialistAttachmentBase64(
  input: { name: string; contentBase64: string },
  opts?: { allowImages?: boolean; maxChars?: number; maxBytes?: number },
): ExtractedSpecialistAttachment {
  const fileName = sanitizeUploadFileName(input?.name)
  const buffer = decodeBase64(input.contentBase64, limit(opts?.maxBytes, MAX_SPECIALIST_UPLOAD_BYTES))
  const originalBytes = buffer.length
  const ext = imageExt(buffer)
  if (ext || IMAGE_EXTS.has(extname(fileName).toLowerCase())) {
    if (opts?.allowImages !== true) throw new DocExtractError('此处不支持上传图片，请上传文档或文本文件')
    if (!ext) throw new DocExtractError('图片格式无效，请上传真实的 PNG、JPEG、WEBP 或 GIF 图片')
    return { kind: 'image', fileName, ext, buffer, originalBytes }
  }
  return { kind: 'text', fileName, originalBytes, ...extractSpecialistDocumentText(buffer, fileName, opts) }
}

function decodeText(buf: Buffer): string {
  const bom = buf.length >= 2 ? buf.readUInt16BE(0) : 0
  const encoding = bom === 0xfffe ? 'utf-16le' : bom === 0xfeff ? 'utf-16be' : 'utf-8'
  let text: string
  try {
    text = new TextDecoder(encoding, { fatal: true }).decode(buf)
  } catch {
    throw new DocExtractError('文件为二进制或编码无效，请使用 UTF-8 或带 BOM 的 UTF-16 文本')
  }
  if (text.includes('\0')) throw new DocExtractError('文件含 NUL 字符，疑似二进制文件')
  return text
}

// 边提取边计数，避免 Excel 多次引用同一长字符串时先拼出巨大的中间结果。
class TextOutput {
  private remaining: number
  text = ''
  truncated = false
  tableLimited = false

  constructor(maxChars: number) {
    this.remaining = maxChars
  }

  append(value: string) {
    if (!value || this.truncated) return
    let end = 0
    for (const char of value) {
      if (!this.remaining) {
        this.truncated = true
        break
      }
      this.remaining--
      end += char.length
    }
    this.text += value.slice(0, end)
  }
}

export function extractSpecialistDocumentText(
  buf: Buffer, fileName: string, opts?: { maxChars?: number },
): { text: string; ext: string; truncated: boolean } {
  const ext = extname(sanitizeUploadFileName(fileName)).toLowerCase()
  const maxChars = limit(opts?.maxChars, DEFAULT_MAX_EXTRACT_CHARS)
  const out = new TextOutput(maxChars)
  if (!Buffer.isBuffer(buf) || !buf.length) throw new DocExtractError('附件内容为空')
  if (TEXT_EXTS.has(ext)) {
    if (imageExt(buf) || buf.toString('latin1', 0, 5) === '%PDF-') throw new DocExtractError('无法将二进制文件作为文本读取')
    out.append(decodeText(buf))
  } else if (ext === '.docx' || ext === '.xlsx') {
    const files = readOfficeZip(buf)
    if (ext === '.docx') extractWord(files, out)
    else extractWorkbook(files, out)
  } else if (ext === '.pdf') {
    throw new DocExtractError('暂不支持直接解析 PDF 文件，建议将 PDF 另存为 Word（.docx）或直接复制文本/截图粘贴发送')
  } else if (ext === '.doc' || ext === '.xls') {
    throw new DocExtractError('暂不支持老旧二进制 .doc/.xls 格式，请另存为 .docx/.xlsx 后上传')
  } else {
    throw new DocExtractError('暂不支持此文件格式，支持 .docx / .xlsx / .md / .txt / .csv / .json，聊天还支持 .png / .jpg / .webp / .gif 图片')
  }
  if (out.truncated) out.text += '\n\n…（文档较长，已截断前 ' + maxChars + ' 字）'
  else if (out.tableLimited) out.text += '\n\n…（表格较大，仅提取前 12 张工作表，每张最多 400 行）'
  return { text: out.text, ext, truncated: out.truncated || out.tableLimited }
}

type ZipEntry = {
  name: string
  offset: number
  flags: number
  method: number
  crc: number
  compressed: number
  size: number
}

function checkZip(ok: boolean, reason = '目录或条目损坏'): asserts ok {
  if (!ok) throw new DocExtractError('办公文档 ZIP 结构无效（' + reason + '）')
}

function readOfficeZip(buf: Buffer): Map<string, Buffer> {
  let end = buf.length - 22
  const minimum = Math.max(0, end - 0xffff)
  for (; end >= minimum; end--) {
    if (buf.readUInt32LE(end) === 0x06054b50 && end + 22 + buf.readUInt16LE(end + 20) === buf.length) break
  }
  checkZip(end >= minimum, '缺少中央目录')
  const count = buf.readUInt16LE(end + 10)
  const directory = buf.readUInt32LE(end + 16)
  checkZip(count > 0 && count <= 500, '条目数异常或超过 500 个')
  checkZip(buf.readUInt32LE(end + 4) === 0 && buf.readUInt16LE(end + 8) === count, '不支持分卷')
  checkZip(directory + buf.readUInt32LE(end + 12) === end)

  // 先验证完整中央目录。所有成员（含媒体和不读取的工作表）共用解压预算。
  const entries: ZipEntry[] = []
  const names = new Set<string>()
  let p = directory
  let total = 0
  for (let i = 0; i < count; i++) {
    checkZip(p + 46 <= end && buf.readUInt32LE(p) === 0x02014b50)
    const nameEnd = p + 46 + buf.readUInt16LE(p + 28)
    const next = nameEnd + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32)
    checkZip(next <= end && buf.readUInt16LE(p + 34) === 0)
    const name = buf.toString('utf8', p + 46, nameEnd)
    checkZip(!!name && !/[\x00-\x1f\\:\ufffd]|^\/|\/\/|(?:^|\/)\.{1,2}(?:\/|$)/.test(name), '非法路径')
    checkZip(!names.has(name.toLowerCase()), '条目重名')
    names.add(name.toLowerCase())
    const flags = buf.readUInt16LE(p + 8)
    const method = buf.readUInt16LE(p + 10)
    checkZip((flags & ~0x080e) === 0, '不支持加密或特殊标志')
    checkZip(method === 0 || method === 8, '不支持此压缩方式')
    const size = buf.readUInt32LE(p + 24)
    total += size
    checkZip(size <= MAX_ENTRY_BYTES && total <= MAX_TOTAL_BYTES, '解压体积超过安全上限')
    entries.push({
      name, flags, method, size, offset: buf.readUInt32LE(p + 42),
      crc: buf.readUInt32LE(p + 16), compressed: buf.readUInt32LE(p + 20),
    })
    p = next
  }
  checkZip(p === end)

  // 目录顺序可以不同于物理顺序。每个本地头、数据和可选的描述符都必须落在自己的区间。
  entries.sort((a, b) => a.offset - b.offset)
  checkZip(entries[0].offset === 0)
  const files = new Map<string, Buffer>()
  for (const [i, entry] of entries.entries()) {
    const boundary = entries[i + 1]?.offset ?? directory
    checkZip(boundary <= directory)
    const raw = readMember(buf, entry, boundary)
    if (entry.name.endsWith('.xml') || entry.name.endsWith('.rels')) files.set(entry.name, raw)
  }
  const manifest = files.get('[Content_Types].xml')
  if (!manifest) throw new DocExtractError('办公文档 ZIP 缺少 [Content_Types].xml')
  walkXml(manifest, {}, 'Types')
  return files
}

function readMember(buf: Buffer, entry: ZipEntry, boundary: number): Buffer {
  const { offset, flags, method, crc, compressed, size, name } = entry
  checkZip(offset + 30 <= boundary && buf.readUInt32LE(offset) === 0x04034b50)
  checkZip(buf.readUInt16LE(offset + 6) === flags && buf.readUInt16LE(offset + 8) === method)
  const nameEnd = offset + 30 + buf.readUInt16LE(offset + 26)
  const start = nameEnd + buf.readUInt16LE(offset + 28)
  const end = start + compressed
  checkZip(end <= boundary && buf.toString('utf8', offset + 30, nameEnd) === name)

  // bit 3 表示本地头可留空，尺寸和 CRC 在数据之后，描述符签名可省略。
  let metadata = offset + 14
  if (flags & 8) {
    metadata = boundary - 12
    checkZip(metadata === end || (metadata === end + 4 && buf.readUInt32LE(end) === 0x08074b50))
  } else {
    checkZip(end === boundary)
  }
  checkZip(buf.readUInt32LE(metadata) === crc && buf.readUInt32LE(metadata + 4) === compressed &&
    buf.readUInt32LE(metadata + 8) === size)
  let raw = buf.subarray(start, end)
  if (method === 8) {
    try {
      // 中央目录中的声明值已计入两级预算。零字节条目也不能关闭 zlib 的输出上限。
      raw = inflateRawSync(raw, { maxOutputLength: Math.max(1, size), rejectGarbageAfterEnd: true })
    } catch {
      throw new DocExtractError('办公文档 ZIP 解压失败，内容损坏或超过安全上限')
    }
  }
  checkZip(raw.length === size && crc32(raw) === crc, '长度或 CRC 校验失败')
  return raw
}

const ENTITIES = new Map([['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"]])

function unescapeXml(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);/g, (_, code: string) => {
    if (code[0] !== '#') return ENTITIES.get(code)!
    const n = code[1] === 'x' ? Number.parseInt(code.slice(2), 16) : Number(code.slice(1))
    if (!n || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return '\ufffd'
    return String.fromCodePoint(n)
  })
}

type XmlHandlers = {
  open?: (name: string, attrs: Record<string, string>) => void
  text?: (parent: string, value: string) => void
  close?: (name: string) => void
}

function badXml(): never {
  throw new DocExtractError('办公文档 XML 结构无效或包含不支持的声明')
}

// 只扫描 OOXML 所需的 XML 子集。按当前位置读标签和带引号的属性，不构建 DOM，
// 不处理 DTD、外部实体或网络资源。用完整标签名核对嵌套，回调使用本地名。
function walkXml(data: Buffer, handlers: XmlHandlers, root?: string) {
  const xml = decodeText(data)
  const tag = /<(\/?)([a-zA-Z_][\w:.-]*)/y
  const attribute = /\s+([\w:.-]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y
  const endTag = /\s*(\/?)>/y
  const stack: { fullName: string; name: string }[] = []
  let hasRoot = false
  let pos = 0
  function emit(value: string, cdata = false) {
    const parent = stack.at(-1)
    if (parent) handlers.text?.(parent.name, cdata ? value : unescapeXml(value))
    else if (value.trim()) badXml()
  }
  while (pos < xml.length) {
    if (xml[pos] !== '<') {
      const next = xml.indexOf('<', pos)
      const end = next < 0 ? xml.length : next
      emit(xml.slice(pos, end))
      pos = end
      continue
    }
    const terminator = xml.startsWith('<!--', pos) ? '-->' : xml.startsWith('<?', pos) ? '?>'
      : xml.startsWith('<![CDATA[', pos) ? ']]>' : ''
    if (terminator) {
      const end = xml.indexOf(terminator, pos + (terminator === ']]>' ? 9 : 2))
      if (end < 0) badXml()
      if (terminator === ']]>') emit(xml.slice(pos + 9, end), true)
      pos = end + terminator.length
      continue
    }
    tag.lastIndex = pos
    const match = tag.exec(xml)
    if (!match) badXml()
    const [, closing, fullName] = match
    const name = fullName.slice(fullName.lastIndexOf(':') + 1)
    pos = tag.lastIndex
    const attrs = Object.create(null) as Record<string, string>
    if (!closing) {
      attribute.lastIndex = pos
      let attr
      while ((attr = attribute.exec(xml))) {
        if (Object.hasOwn(attrs, attr[1])) badXml()
        attrs[attr[1]] = unescapeXml(attr[2] ?? attr[3])
        pos = attribute.lastIndex
      }
    }
    endTag.lastIndex = pos
    const end = endTag.exec(xml)
    if (!end) badXml()
    pos = endTag.lastIndex
    if (closing) {
      if (end[1] || stack.pop()?.fullName !== fullName) badXml()
      handlers.close?.(name)
    } else {
      if (stack.length >= 256 || (!stack.length && (hasRoot || (root && name !== root)))) badXml()
      hasRoot = true
      handlers.open?.(name, attrs)
      if (end[1]) handlers.close?.(name)
      else stack.push({ fullName, name })
    }
  }
  if (stack.length || !hasRoot) badXml()
}

function extractWord(files: Map<string, Buffer>, out: TextOutput) {
  const document = files.get('word/document.xml')
  if (!document) throw new DocExtractError('Word 文档缺少 word/document.xml 正文')
  appendWordPart(document, out, 'document')
  for (const [path, data] of files) {
    if (out.truncated) break
    if (/^word\/(?:header[^/]*|footer[^/]*|footnotes|comments)\.xml$/.test(path)) appendWordPart(data, out)
  }
}

function appendWordPart(data: Buffer, out: TextOutput, root?: string) {
  let deleted = 0
  let tabStops = 0
  let started = false
  const rows: { cells: number; paragraphs: number }[] = []
  walkXml(data, {
    open(name) {
      if (name === 'del') deleted++
      if (deleted) return
      const row = rows.at(-1)
      // 在下一个段落或行开始时换行，避免文末额外的换行触发截断。
      if (name === 'tr' || (name === 'p' && !row)) {
        if (started || out.text) out.append('\n')
        started = true
      }
      if (name === 'tr') rows.push({ cells: 0, paragraphs: 0 })
      if (name === 'tc' && row) {
        if (row.cells++) out.append(' | ')
        row.paragraphs = 0
      }
      if (name === 'p' && row && row.paragraphs++) out.append(' / ')
      if (name === 'br' || name === 'cr') out.append('\n')
      if (name === 'tabs') tabStops++
      if (name === 'tab' && !tabStops) out.append('\t')
    },
    text(parent, value) {
      if (!deleted && parent === 't') out.append(value)
    },
    close(name) {
      if (name === 'del') deleted--
      else if (!deleted && name === 'tr') rows.pop()
      else if (!deleted && name === 'tabs') tabStops--
    },
  }, root)
}

function sharedStrings(data: Buffer | undefined): string[] {
  const strings: string[] = []
  if (!data) return strings
  let current = ''
  let phonetic = 0
  walkXml(data, {
    open(name) {
      if (name === 'si') current = ''
      if (name === 'rPh') phonetic++
    },
    text(parent, value) {
      if (parent === 't' && !phonetic) current += value
    },
    close(name) {
      if (name === 'si') strings.push(current)
      if (name === 'rPh') phonetic--
    },
  }, 'sst')
  return strings
}

function workbookSheets(files: Map<string, Buffer>) {
  const paths = [...files.keys()].filter(path => /^xl\/worksheets\/sheet[^/]*\.xml$/.test(path))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
  if (!paths.length) throw new DocExtractError('Excel 文档缺少 xl/worksheets/ 工作表')

  // sheetId 不一定等于文件编号。优先解析工作簿关系，只匹配包内已验证的工作表。
  const targets = new Map<string, string>()
  const rels = files.get('xl/_rels/workbook.xml.rels')
  if (rels) walkXml(rels, {
    open(name, attrs) {
      if (name !== 'Relationship' || !attrs.Id || !attrs.Target || attrs.TargetMode === 'External') return
      const path = attrs.Target.startsWith('/') ? attrs.Target.slice(1) : 'xl/' + attrs.Target.replace(/^\.\//, '')
      if (/^xl\/worksheets\/sheet[^/]*\.xml$/.test(path) && files.has(path)) targets.set(attrs.Id, path)
    },
  }, 'Relationships')
  const sheets: { title: string; path: string }[] = []
  const used = new Set<string>()
  const workbook = files.get('xl/workbook.xml')
  if (workbook) walkXml(workbook, {
    open(name, attrs) {
      if (name !== 'sheet' || sheets.length >= MAX_SHEETS) return
      const byId = 'xl/worksheets/sheet' + attrs.sheetId + '.xml'
      const path = rels && attrs['r:id'] ? targets.get(attrs['r:id'])
        : paths.includes(byId) ? byId : paths[sheets.length]
      if (!path || used.has(path)) return
      used.add(path)
      sheets.push({ title: attrs.name || 'Sheet' + (sheets.length + 1), path })
    },
  }, 'workbook')
  if (!sheets.length) {
    for (const path of paths.slice(0, MAX_SHEETS)) sheets.push({ title: 'Sheet' + (sheets.length + 1), path })
  }
  return { sheets, limited: paths.length > MAX_SHEETS }
}

function extractWorkbook(files: Map<string, Buffer>, out: TextOutput) {
  const { sheets, limited } = workbookSheets(files)
  const strings = sharedStrings(files.get('xl/sharedStrings.xml'))
  out.tableLimited = limited
  for (const { title, path } of sheets) {
    if (out.truncated) break
    if (out.text) out.append('\n\n')
    out.append('## ' + title)
    appendWorksheet(files.get(path)!, strings, out)
  }
}

// 处理省略的空单元格，列号限定为 Excel 实际支持的 A 到 XFD。
function columnIndex(ref: string | undefined, fallback: number): number {
  if (!ref) return fallback
  const letters = /^([A-Z]{1,3})\d+$/.exec(ref)?.[1]
  if (!letters) badXml()
  let column = 0
  for (const letter of letters) column = column * 26 + letter.charCodeAt(0) - 64
  if (column > 16384) badXml()
  return column - 1
}

function appendWorksheet(data: Buffer, strings: string[], out: TextOutput) {
  let rows = 0
  let inRow = false
  let nextColumn = 0
  let cell: { type: string; value: string } | undefined
  let phonetic = 0
  walkXml(data, {
    open(name, attrs) {
      if (out.truncated) return
      if (name === 'row') {
        inRow = ++rows <= MAX_ROWS
        if (!inRow) out.tableLimited = true
        else out.append('\n')
        nextColumn = 0
      }
      if (name === 'rPh') phonetic++
      if (inRow && name === 'c') {
        const index = columnIndex(attrs.r, nextColumn)
        out.append('\t'.repeat(Math.max(0, index - nextColumn) + (nextColumn ? 1 : 0)))
        nextColumn = index + 1
        cell = { type: attrs.t, value: '' }
      }
    },
    text(parent, value) {
      if (cell && !phonetic && (parent === 'v' || parent === 't')) cell.value += value
    },
    close(name) {
      if (name === 'row') inRow = false
      if (name === 'rPh') phonetic--
      if (name === 'c' && cell) {
        // 只读取缓存值，绝不计算公式。
        const { type, value } = cell
        if (type !== 's') out.append(value)
        else if (/^\s*\d+\s*$/.test(value)) out.append(strings[Number(value)] ?? '')
        cell = undefined
      }
    },
  }, 'worksheet')
}
