import assert from 'node:assert/strict'
import { test } from 'node:test'
import { crc32, deflateRawSync } from 'node:zlib'
import {
  DEFAULT_MAX_EXTRACT_CHARS, DocExtractError, MAX_SPECIALIST_UPLOAD_BYTES,
  extractSpecialistDocumentText, parseSpecialistAttachmentBase64, sanitizeUploadFileName,
} from '../src/specialists/doc-extract.ts'

const MiB = 1024 * 1024
const types = '[Content_Types].xml'
const main = 'word/document.xml'
const wordNS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const excelNS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
const relNS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const pkgNS = 'http://schemas.openxmlformats.org/package/2006'

type Member = {
  name: string
  data: string | Buffer
  stored?: boolean
  descriptor?: 'signed' | 'unsigned'
}

// 在内存中写标准 ZIP，含 CRC、中央目录和可选的数据描述符，不依赖磁盘或第三方库。
function zip(entries: Member[]): Buffer {
  const locals: Buffer[] = []
  const directory: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name)
    const data = Buffer.from(entry.data)
    const payload = entry.stored ? data : deflateRawSync(data)
    const flags = 0x0800 | (entry.descriptor ? 8 : 0)
    const metadata = Buffer.alloc(12)
    metadata.writeUInt32LE(crc32(data), 0)
    metadata.writeUInt32LE(payload.length, 4)
    metadata.writeUInt32LE(data.length, 8)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(flags, 6)
    local.writeUInt16LE(entry.stored ? 0 : 8, 8)
    local.writeUInt16LE(0x5821, 12) // 2024-01-01
    if (!entry.descriptor) metadata.copy(local, 14)
    local.writeUInt16LE(name.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50)
    central.writeUInt16LE(20, 4)
    local.copy(central, 6, 4, 14)
    metadata.copy(central, 16)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    directory.push(central, name)
    locals.push(local, name, payload)
    offset += local.length + name.length + payload.length
    if (entry.descriptor) {
      if (entry.descriptor === 'signed') {
        locals.push(Buffer.from('504b0708', 'hex'))
        offset += 4
      }
      locals.push(metadata)
      offset += metadata.length
    }
  }
  const index = Buffer.concat(directory)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(index.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, index, end])
}

function manifest(overrides: Record<string, string>): Member {
  const items = Object.entries(overrides).map(([path, type]) =>
    `<Override PartName="/${path}" ContentType="application/vnd.openxmlformats-officedocument.${type}+xml"/>`)
  return {
    name: types, stored: true, descriptor: 'unsigned',
    data: `<Types xmlns="${pkgNS}/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>${items.join('')}</Types>`,
  }
}

function relationships(path: string, links: [string, string][]): Member {
  const items = links.map(([type, target], i) =>
    `<Relationship Id="rId${i + 1}" Type="${relNS}/${type}" Target="${target}"/>`)
  return { name: path, data: `<Relationships xmlns="${pkgNS}/relationships">${items.join('')}</Relationships>` }
}

function word(body: string): Member {
  return {
    name: main, descriptor: 'signed',
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
      <w:document xmlns:w="${wordNS}"><w:body>${body}</w:body></w:document>`,
  }
}

function para(text: string): string {
  return `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`
}

function sheet(number: number, rows: string): Member {
  return {
    name: `xl/worksheets/sheet${number}.xml`,
    data: `<worksheet xmlns="${excelNS}"><sheetData>${rows}</sheetData></worksheet>`,
  }
}

const wordTypes = manifest({ [main]: 'wordprocessingml.document.main' })
const simpleWord = word(para('采购合同'))

function fails(action: () => unknown, message: RegExp) {
  assert.throws(action, error => {
    assert.ok(error instanceof DocExtractError, String(error))
    assert.match(error.message, message)
    return true
  })
}

test('DOCX 中文合同保留段落、换行、制表符、付款表和插入修订，排除已删除条款', () => {
  const row = (a: string, b: string) => `<w:tr><w:tc>${para(a)}</w:tc><w:tc>${para(b)}</w:tc></w:tr>`
  const doc = zip([
    wordTypes, relationships('_rels/.rels', [['officeDocument', main]]),
    word(`<w:p><w:r><w:t>甲方&amp;乙方 &lt;合同&gt; &quot;A&quot; &apos;B&apos;</w:t></w:r></w:p>
      <w:p><w:r><w:t>&#x4e2d;&#25991;</w:t><w:tab/><w:t>约定</w:t><w:br/><w:t>首款</w:t><w:cr/></w:r>
        <w:del w:id="1" w:author="甲方"><w:r><w:delText>旧条款</w:delText></w:r></w:del>
        <w:ins w:id="2" w:author="乙方"><w:r><w:t>新条款</w:t></w:r></w:ins></w:p>
      <w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid>
        ${row('付款节点', '金额（元）')}${row('验收后', '12,000')}</w:tbl>
      ${para('签字盖章')}<w:sectPr/>`),
  ])
  const result = parseSpecialistAttachmentBase64({ name: '采购合同.DOCX', contentBase64: doc.toString('base64') })
  assert.deepEqual(result, {
    kind: 'text', ext: '.docx', originalBytes: doc.length, fileName: '采购合同.DOCX', truncated: false,
    text: `甲方&乙方 <合同> "A" 'B'\n中文\t约定\n首款\n新条款\n付款节点 | 金额（元）\n验收后 | 12,000\n签字盖章`,
  })
})

test('Word 跳过整个 w:del 子树和 XML 注释，正文优先，补充页眉页脚、脚注与批注', () => {
  const doc = zip([
    wordTypes,
    { name: 'word/header1.xml', data: `<w:hdr>${para('页眉')}</w:hdr>` },
    word(`<w:p><w:del w:author="A > B"><w:r><w:t>删除金额100万</w:t></w:r>
      <w:del><w:r><w:t>旧值</w:t></w:r></w:del><w:r><w:tab/><w:br/><w:t>仍删除</w:t></w:r></w:del>
      <!-- <w:t>注释伪造</w:t> --><w:r><w:t><![CDATA[现款<50万]]></w:t></w:r></w:p>`),
    { name: 'word/footer2.xml', data: `<w:ftr>${para('页脚')}</w:ftr>` },
    { name: 'word/footnotes.xml', data: `<w:footnotes>${para('脚注')}</w:footnotes>` },
    { name: 'word/comments.xml', data: `<w:comments>${para('批注')}</w:comments>` },
    { name: 'word/styles.xml', data: para('不提取样式') },
  ])
  assert.equal(extractSpecialistDocumentText(doc, 'a.docx').text, '现款<50万\n页眉\n页脚\n脚注\n批注')
})

test('段落样式的制表位不产生额外字符，只有删除修订的段落不泄露旧内容', () => {
  const styled = word(`<w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr>
    <w:r><w:t>首款</w:t><w:tab/><w:t>20%</w:t></w:r></w:p>`)
  assert.equal(extractSpecialistDocumentText(zip([wordTypes, styled]), 'a.docx').text, '首款\t20%')
  const deleted = word('<w:p><w:del><w:r><w:t>过期条款</w:t></w:r></w:del></w:p>')
  assert.deepEqual(extractSpecialistDocumentText(zip([wordTypes, deleted]), 'a.docx'), {
    ext: '.docx', text: '', truncated: false,
  })
})

test('XML 数字实体防越界且只解码一次，拒绝 DTD、不配对标签和过深嵌套', () => {
  const read = (body: string) => extractSpecialistDocumentText(zip([wordTypes, word(body)]), 'a.docx')
  assert.equal(read(para('&#x1F600;&#x110000;&#55296;&#0;&amp;lt;')).text, '😀���&lt;')
  for (const body of ['<!DOCTYPE x [<!ENTITY a "abc">]>', '<w:p></w:del>', '<w:p>', '<w:t x="', '<x>'.repeat(257) + '</x>'.repeat(257)]) {
    fails(() => read(body), /XML/)
  }
})

test('XLSX 按工作簿关系排序，提取共享富文本、内联字符串、空列、数值和公式缓存', () => {
  const book = zip([
    manifest({
      'xl/workbook.xml': 'spreadsheetml.sheet.main',
      'xl/sharedStrings.xml': 'spreadsheetml.sharedStrings',
      'xl/worksheets/sheet1.xml': 'spreadsheetml.worksheet',
      'xl/worksheets/sheet2.xml': 'spreadsheetml.worksheet',
    }),
    relationships('_rels/.rels', [['officeDocument', 'xl/workbook.xml']]),
    relationships('xl/_rels/workbook.xml.rels', [
      ['worksheet', 'worksheets/sheet1.xml'], ['worksheet', '/xl/worksheets/sheet2.xml'],
      ['sharedStrings', 'sharedStrings.xml'],
    ]),
    {
      name: 'xl/workbook.xml',
      data: `<workbook xmlns="${excelNS}" xmlns:r="${relNS}"><sheets>
        <sheet name="报价&amp;明细" sheetId="1" r:id="rId2"/>
        <sheet name='汇总' sheetId='2' r:id='rId1'/>
      </sheets></workbook>`,
    },
    {
      name: 'xl/sharedStrings.xml',
      data: `<sst xmlns="${excelNS}" count="2" uniqueCount="2"><si><t>合计</t></si>
        <si><r><t>采购</t></r><r><t>金额</t></r><rPh sb="0" eb="2"><t>CAIGOU</t></rPh></si></sst>`,
    },
    sheet(1, `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><f>125.5*2</f><v>251</v></c></row>`),
    sheet(2, `<row r="1"><c r="A1" t="inlineStr"><is><t>产品</t></is></c><c r="C1" t="s"><v>1</v></c></row>
      <row r="2"><c r="A2" t="inlineStr"><is><r><t>配件</t></r><r><t>&amp;耗材</t></r></is></c>
      <c r="B2"/><c r="C2"><v>125.5</v></c></row>`),
  ])
  assert.deepEqual(extractSpecialistDocumentText(book, '报表.xlsx'), {
    ext: '.xlsx', truncated: false, text: '## 报价&明细\n产品\t\t采购金额\n配件&耗材\t\t125.5\n\n## 汇总\n合计\t251',
  })
})

test('Excel 没有关系表时按数字排序，最多取 12 张表、每张 400 行', () => {
  const sheets = Array.from({ length: 13 }, (_, i) => {
    const rows = Array.from({ length: i === 0 || i === 11 ? 401 : 1 }, (_, r) =>
      `<row><c t="inlineStr"><is><t>表${i + 1}第${r + 1}行</t></is></c></row>`)
    return sheet(i + 1, rows.join(''))
  })
  const result = extractSpecialistDocumentText(zip([manifest({}), ...sheets.reverse()]), 'a.xlsx')
  assert.equal(result.truncated, true)
  assert.equal(result.text.match(/^## /gm)?.length, 12)
  assert.match(result.text, /表1第400行\n\n## Sheet2/)
  assert.match(result.text, /表12第400行/)
  assert.doesNotMatch(result.text, /第401行|表13/)
  assert.match(result.text, /每张最多 400 行/)
})

test('长共享字符串重复引用时按字符上限截断，拒绝 Excel 越界列号', () => {
  const long = '汉'.repeat(30_000)
  const data = zip([
    manifest({}), { name: 'xl/sharedStrings.xml', data: `<sst><si><t>${long}</t></si></sst>` },
    sheet(1, '<row>' + '<c t="s"><v>0</v></c>'.repeat(1000) + '</row>'),
  ])
  const result = extractSpecialistDocumentText(data, 'a.xlsx', { maxChars: 15 })
  assert.deepEqual(result, { ext: '.xlsx', text: '## Sheet1\n汉汉汉汉汉\n\n…（文档较长，已截断前 15 字）', truncated: true })
  const invalid = zip([manifest({}), sheet(1, '<row><c r="XFE1"><v>1</v></c></row>')])
  fails(() => extractSpecialistDocumentText(invalid, 'a.xlsx'), /XML/)
})

test('纯文本格式保留内容和制表符，自动移除 UTF-8、UTF-16LE 和 UTF-16BE 的 BOM', () => {
  const samples = {
    md: '# 合同\n\n条款', txt: '  中文\n', csv: '姓名,金额\r\n李,12', tsv: '品类\t单价', json: '{"金额":10}',
    xml: '<t>&amp;</t>', yaml: '金额: 1', yml: '金额: 2', log: '完成', html: '<div>表</div>', htm: '<p>表</p>',
  }
  for (const [ext, text] of Object.entries(samples)) {
    const bytes = Buffer.from('\ufeff' + text)
    assert.deepEqual(extractSpecialistDocumentText(bytes, '明细.' + ext.toUpperCase()), {
      text, ext: '.' + ext, truncated: false,
    })
  }
  const utf16 = Buffer.from('\ufeff甲方\tABC😀', 'utf16le')
  for (const buf of [utf16, Buffer.from(utf16).swap16()]) {
    assert.equal(extractSpecialistDocumentText(buf, 'a.txt').text, '甲方\tABC😀')
  }
})

test('拒绝伪装文本的 NUL、无效 UTF-8、残缺 UTF-16 和二进制格式', () => {
  for (const data of [
    Buffer.from('合同\0正文'), Buffer.from('\ufeff空\0值', 'utf16le'), Buffer.from([0xff, 0x01]),
    Buffer.from([0xfe, 0xff, 0x41]), Buffer.from('%PDF-1.4'), Buffer.from('GIF89a'),
  ]) {
    fails(() => extractSpecialistDocumentText(data, '合同.md'), /二进制|编码/)
  }
})

test('文件名清理路径、Windows 保留名、非法及隐藏字符，保留中文标点', () => {
  assert.equal(sanitizeUploadFileName('C:\\临时\\../子目录\\采购（甲方）-V2，终稿.txt'), '采购（甲方）-V2，终稿.txt')
  assert.equal(sanitizeUploadFileName('../../甲\0方\n<>:"|?*\u202e合约.md. '), '甲方合约.md')
  assert.equal(sanitizeUploadFileName('NUL.txt'), '_NUL.txt')
  assert.equal(sanitizeUploadFileName('../..'), '附件')
  assert.ok(sanitizeUploadFileName('字'.repeat(500) + '.docx').endsWith('.docx'))
})

test('Base64 支持 data URL 和精确体积边界，返回原始字节数与清理后的文件名', () => {
  const data = Buffer.from('第一笔款\n1')
  const contentBase64 = 'data:text/plain;charset=UTF-8;base64,' + data.toString('base64')
  assert.deepEqual(parseSpecialistAttachmentBase64({ name: '../../收据.TXT', contentBase64 }, { maxBytes: data.length }), {
    kind: 'text', fileName: '收据.TXT', ext: '.txt', text: '第一笔款\n1', originalBytes: data.length, truncated: false,
  })
  assert.equal(MAX_SPECIALIST_UPLOAD_BYTES, 5 * MiB)
  for (const size of [2, 3, 4]) {
    const upload = { name: 'a.txt', contentBase64: Buffer.alloc(size, 65).toString('base64') }
    fails(() => parseSpecialistAttachmentBase64(upload, { maxBytes: 1 }), /上限/)
  }
  const large = 'A'.repeat(Math.ceil((5 * MiB + 1) / 3) * 4)
  fails(() => parseSpecialistAttachmentBase64({ name: 'a.txt', contentBase64: large }), /上限/)
})

test('严格拒绝空附件、非法字符、错误补位、非零尾位和非法上限', () => {
  for (const contentBase64 of ['', 'data:;base64,', 'abc', 'A===', '====', 'YW=J', 'Y Q=', 'YQ==\n', '%%!!', 'Ym-_', 'YR==', 'YWJ=', 'data:text/plain,YQ==']) {
    fails(() => parseSpecialistAttachmentBase64({ name: 'a.txt', contentBase64 }), /Base64|为空/)
  }
  for (const limit of [NaN, -1, Infinity, 1.5]) {
    fails(() => parseSpecialistAttachmentBase64({ name: 'a.txt', contentBase64: 'YQ==' }, { maxBytes: limit }), /上限/)
    fails(() => extractSpecialistDocumentText(Buffer.from('A'), 'a.txt', { maxChars: limit }), /上限/)
  }
})

test('图片只在显式允许时按魔数识别，忽略错误的 MIME 或扩展名', () => {
  for (const [name, ext, hex] of [
    ['拍照.png', '.png', '89504e470d0a1a0a0000000d49484452'],
    ['手机.JPEG', '.jpg', 'ffd8ffe000104a4649460001'],
    ['改名.jpg', '.webp', '524946460e0000005745425056503820'],
    ['动图.gif', '.gif', '47494638396101000100'],
    ['无后缀', '.gif', '47494638376101000100'],
  ]) {
    const buffer = Buffer.from(hex, 'hex')
    const upload = { name, contentBase64: 'data:text/plain;base64,' + buffer.toString('base64') }
    assert.deepEqual(parseSpecialistAttachmentBase64(upload, { allowImages: true }), {
      kind: 'image', fileName: name, ext, buffer, originalBytes: buffer.length,
    })
    fails(() => parseSpecialistAttachmentBase64(upload), /图片/)
    fails(() => parseSpecialistAttachmentBase64(upload, { allowImages: false }), /图片/)
  }
})

test('拒绝伪装成 PNG 的文本、截短的魔数、错误的 RIFF 类型和未知二进制', () => {
  for (const buffer of [Buffer.from('不是图片'), Buffer.from('89504e47', 'hex'), Buffer.from('RIFF....WAVE'), Buffer.from('GIF89x')]) {
    const upload = { name: '伪造.png', contentBase64: 'data:image/png;base64,' + buffer.toString('base64') }
    fails(() => parseSpecialistAttachmentBase64(upload, { allowImages: true }), /图片格式无效/)
  }
  fails(() => parseSpecialistAttachmentBase64({ name: '未知.bin', contentBase64: 'AAEC' }, { allowImages: true }), /暂不支持/)
})

test('PDF、旧版 Office 和其他不支持格式提供中文转换建议', () => {
  const read = (ext: string) => extractSpecialistDocumentText(Buffer.from('file'), '资料.' + ext)
  fails(() => read('PDF'), /^暂不支持直接解析 PDF 文件，建议将 PDF 另存为 Word（\.docx）或直接复制文本\/截图粘贴发送$/)
  for (const ext of ['doc', 'xls']) {
    fails(() => read(ext), /^暂不支持老旧二进制 \.doc\/\.xls 格式，请另存为 \.docx\/\.xlsx 后上传$/)
  }
  fails(() => read('pptx'), /\.docx.*\.xlsx.*\.md.*\.txt.*\.csv.*\.json.*\.png.*\.jpg.*\.webp/)
})

test('默认 32000 字符、精确边界、Unicode 码点和自定义截断附注', () => {
  assert.equal(DEFAULT_MAX_EXTRACT_CHARS, 32_000)
  const full = '甲'.repeat(32_000)
  assert.equal(extractSpecialistDocumentText(Buffer.from(full), 'a.txt').truncated, false)
  const result = extractSpecialistDocumentText(Buffer.from(full + '乙'), 'a.txt')
  assert.equal(result.truncated, true)
  assert.equal(result.text, full + '\n\n…（文档较长，已截断前 32000 字）')
  const data = Buffer.from('中😀文')
  const upload = { name: 'a.md', contentBase64: data.toString('base64') }
  assert.deepEqual(parseSpecialistAttachmentBase64(upload, { maxChars: 2 }), {
    kind: 'text', fileName: 'a.md', ext: '.md', originalBytes: data.length, truncated: true,
    text: '中😀\n\n…（文档较长，已截断前 2 字）',
  })
  assert.equal(extractSpecialistDocumentText(zip([wordTypes, simpleWord]), 'a.docx', { maxChars: 4 }).truncated, false)
})

test('拒绝伪造 ZIP、缺少内容类型清单、缺少正文或工作表、跨格式改名', () => {
  for (const ext of ['.docx', '.xlsx']) {
    for (const buf of [Buffer.from('PK\x03\x04'), Buffer.alloc(100), zip([]), zip([simpleWord, sheet(1, '')])]) {
      fails(() => extractSpecialistDocumentText(buf, 'a' + ext), /ZIP/)
    }
  }
  fails(() => extractSpecialistDocumentText(zip([wordTypes, sheet(1, '')]), 'a.docx'), /document\.xml/)
  fails(() => extractSpecialistDocumentText(zip([wordTypes, simpleWord]), 'a.xlsx'), /xl\//)
  fails(() => extractSpecialistDocumentText(zip([wordTypes, { name: 'xl/workbook.xml', data: '<workbook/>' }]), 'a.xlsx'), /工作表/)
})

test('只有 Office 路径但内容为无关 XML 的压缩包无法通过验证', () => {
  const fake = '<unrelated><t>伪造内容</t></unrelated>'
  for (const entries of [
    [{ name: types, data: fake }, simpleWord],
    [wordTypes, { name: main, data: fake }],
  ]) {
    fails(() => extractSpecialistDocumentText(zip(entries), '伪造.docx'), /XML/)
  }
  const invalid = zip([manifest({}), { name: 'xl/worksheets/sheet1.xml', data: fake }])
  fails(() => extractSpecialistDocumentText(invalid, '伪造.xlsx'), /XML/)
})

test('ZIP 拒绝路径穿越、重复条目、越界偏移、分卷、加密和不支持的压缩方式', () => {
  const read = (buf: Buffer) => extractSpecialistDocumentText(buf, 'a.docx')
  for (const name of ['word/../document.xml', '/word/image.png', 'word\\document.xml', 'word/DOCUMENT.xml', main]) {
    fails(() => read(zip([wordTypes, simpleWord, { name, data: 'x' }])), /路径|重名/)
  }
  const original = zip([wordTypes, simpleWord])
  const end = original.length - 22
  const cd = original.readUInt32LE(end + 16)
  for (const [pos, value] of [
    [0, 0], [end + 4, 1], [end + 8, 1], [end + 12, 0], [end + 20, 30],
    [cd, 0], [cd + 8, 1], [cd + 10, 12], [cd + 28, 65535], [cd + 42, 65535],
    [8, 8], [28, 65535], [30, 0], [30 + types.length + Buffer.byteLength(wordTypes.data), 0],
  ]) {
    const bad = Buffer.from(original)
    bad.writeUInt16LE(value, pos)
    fails(() => read(bad), /ZIP/)
  }
  const corrupt = Buffer.from(original)
  corrupt[30 + types.length] ^= 1
  fails(() => read(corrupt), /CRC/)
})

test('ZIP 条目数上限包含 500，拒绝第 501 个', () => {
  const entries: Member[] = [wordTypes, simpleWord]
  for (let i = 0; i < 498; i++) entries.push({ name: 'media/' + i, data: '', stored: true })
  assert.equal(extractSpecialistDocumentText(zip(entries), 'a.docx').text, '采购合同')
  entries.push({ name: 'media/extra', data: '' })
  fails(() => extractSpecialistDocumentText(zip(entries), 'a.docx'), /条目数/)
})

test('ZIP 炸弹防护覆盖无关成员，单条目最多 4 MiB，合计最多 10 MiB', () => {
  const block = Buffer.alloc(4 * MiB)
  const extras = [
    { name: 'xl/media/a.bin', data: block },
    { name: 'xl/media/b.bin', data: block },
  ]
  const base = [manifest({}), sheet(1, '<row><c><v>42</v></c></row>')]
  const remaining = 2 * MiB - base.reduce((n, entry) => n + Buffer.byteLength(entry.data), 0)
  const read = (n: number) => extractSpecialistDocumentText(zip([...base, ...extras,
    { name: 'xl/media/c.bin', data: Buffer.alloc(n) },
  ]), 'a.xlsx')
  assert.match(read(remaining).text, /42/)
  fails(() => read(remaining + 1), /解压体积/)
  const bomb = zip([wordTypes, simpleWord, { name: 'image.bin', data: Buffer.alloc(4 * MiB + 1) }])
  fails(() => extractSpecialistDocumentText(bomb, 'a.docx'), /解压体积/)
})

test('同时伪造本地头和中央目录的解压长度也不能绕过 zlib 输出限制', () => {
  const buf = zip([{ name: 'media.bin', data: Buffer.alloc(4 * MiB + 1) }, wordTypes, simpleWord])
  const cd = buf.readUInt32LE(buf.length - 6)
  for (const claimed of [0, 1, 1024]) {
    buf.writeUInt32LE(claimed, 22)
    buf.writeUInt32LE(claimed, cd + 24)
    fails(() => extractSpecialistDocumentText(buf, 'a.docx'), /ZIP 解压失败/)
  }
})
