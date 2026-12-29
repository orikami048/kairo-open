import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import {
  appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import {
  OFFICIAL_LAW_ALLOWED_HOSTS, isAllowedOfficialUrl, searchChinaTaxPolicies, searchNpcLaws,
  verifySpecialistOfficialSources,
} from '../src/specialists/cn-law-sources.ts'
import {
  OFFICE_MCP_META, OFFICE_MCP_PLUGIN_ID, buildCleanOfficeEnv, createOfficeMcpServer, makeSafeCopyPath,
  resolveOfficeCliStatus, validateOfficeFilePath, type OfficeExecFile,
} from '../src/specialists/office-bridge.ts'

const NPC = 'https://flk.npc.gov.cn/law-search/search/list'
const TAX = 'https://fgk.chinatax.gov.cn'
const LIST = 'https://www.chinatax.gov.cn/getFileListByCodeId'
const codes = ['c100009', 'c100010', 'c102416', 'c100012']
const npcRow = { title: '测试增值税法', bbbs: '版本 /A?', sxx: 3, zdjgName: '测试机关', gbrq: '2025-01-01', sxrq: '2026-01-01' }
const taxRow = { title: '测试增值税公告', url: '/zcfgk/c100009/test/content.html', wh: '税测〔2026〕1号' }
const legal = { specialistId: 'cn-legal', keywords: ['合同'] }

test('人大请求体、效力码、原文链接、日期与旧字段兼容', async () => {
  const results = await searchNpcLaws('增值税', {
    maxPerQuery: 7,
    http: async (url, init) => {
      assert.equal(url, NPC)
      assert.equal(init?.method, 'POST')
      assert.equal(init.redirect, 'manual')
      assert.deepEqual(JSON.parse(String(init.body)), {
        searchRange: 1, sxrq: [], gbrq: [], sxx: [3], searchType: 2, xgzlSearch: false, searchContent: '增值税',
        orderByParam: { order: '-1', sort: '' }, flfgCodeId: [], zdjgCodeId: [], gbrqYear: [], pageNum: 1, pageSize: 7,
      })
      return Response.json({ result: { data: [
        npcRow, { title: '旧法规', id: 23, office: '原机关', sxx: '1', publish: '2000', expiry: '2001' },
        { title: '修订', sxx: 2, url: '/detail/2' }, { title: '未来', id: '4', sxx: '4' },
        { title: '未知', id: '5', sxx: 99 },
      ] } })
    },
  })
  assert.ok(results.ok, results.warning)
  const [first, second, third] = results.records
  assert.deepEqual(results.records.map(r => r.status), ['现行有效', '已废止', '已修改', '尚未生效', '待复核'])
  assert.equal(first!.source, 'npc')
  assert.equal(first!.title, npcRow.title)
  assert.equal(first!.issuer, npcRow.zdjgName)
  assert.equal(first!.publishDate, npcRow.gbrq)
  assert.equal(first!.effectiveDate, npcRow.sxrq)
  assert.equal(first!.url, 'https://flk.npc.gov.cn/detail2.html?Id=' + encodeURIComponent(npcRow.bbbs))
  assert.equal(first!.verifiedAt, new Date(first!.verifiedAt).toISOString())
  assert.equal(second!.issuer, '原机关')
  assert.equal(second!.publishDate, '2000')
  assert.equal(second!.effectiveDate, '2001')
  assert.match(second!.url, /Id=23$/)
  assert.equal(third!.url, 'https://flk.npc.gov.cn/detail/2')
})

test('税务四栏目发现、表单、文号过滤、元数据与栏目缓存过期', async t => {
  const pages: string[] = []
  const channels: string[] = []
  const http: typeof fetch = async (url, init) => {
    assert.equal(init?.redirect, 'manual')
    if (url !== LIST) {
      pages.push(String(url))
      const code = String(url).split('/')[4]
      return new Response(`<script>var channelId = "id-${code}"</script>`)
    }
    assert.equal(init.method, 'POST')
    const form = new URLSearchParams(String(init.body))
    assert.equal(form.get('page'), '1')
    assert.equal(form.get('size'), '100')
    assert.equal(form.get('codeId'), '')
    channels.push(form.get('channelId')!)
    return Response.json({ results: { data: { results: [
      { ...taxRow, fwjg: '测试机关', cwrq: '2026-01-02', status: '全文有效' },
      { titleHtml: '<em>公告</em>二', document_number: '税测〔2026〕2号', url: TAX + '/two.html',
        domainMetaList: [{ resultList: [{ name: '成文日期', value: '2026-02-02' }] }] },
      { title: '无关', wh: '其他', url: '/unrelated' },
    ] } } })
  }
  const result = await searchChinaTaxPolicies('税测', { http })
  assert.ok(result.ok, result.warning)
  assert.equal(result.warning, undefined)
  assert.deepEqual(pages, codes.map(c => `${TAX}/zcfgk/${c}/listflfg.html`))
  assert.deepEqual(channels, codes.map(c => 'id-' + c))
  assert.deepEqual(result.records.map(r => r.title), [taxRow.title, '公告二'])
  assert.deepEqual(result.records.map(r => r.status), ['现行有效', '待复核'])
  assert.deepEqual(result.records.map(r => r.publishDate), ['2026-01-02', '2026-02-02'])
  assert.equal(result.records[0]!.issuer, '测试机关')
  assert.equal(result.records[0]!.url, TAX + taxRow.url)
  assert.equal(result.records[1]!.docNumber, '税测〔2026〕2号')
  assert.deepEqual((await searchChinaTaxPolicies('增值税', { http })).records.map(r => r.title), [taxRow.title])
  assert.equal(pages.length, 4)
  assert.equal(channels.length, 8)
  const later = Date.now() + 31 * 60_000
  t.mock.method(Date, 'now', () => later)
  assert.ok((await searchChinaTaxPolicies('增值税', { http })).ok)
  assert.equal(pages.length, 8)
  assert.equal(channels.length, 12)
})

test('税务栏目失效时回退首页，保留可用结果并拒绝外部原文地址', async () => {
  const http: typeof fetch = async url => {
    if (url === TAX + '/') return new Response('{"channelId":"fallback"}')
    if (url !== LIST) return new Response('', { status: 503 })
    return Response.json({ data: { list: [taxRow, { ...taxRow, url: 'https://example.org/fake' }] } })
  }
  const found = await searchChinaTaxPolicies('增值税', { http })
  assert.ok(found.ok)
  assert.equal(found.records.length, 1)
  assert.equal(found.records[0]!.url, TAX + taxRow.url)
  assert.match(found.warning!, /回退/)
  assert.match(found.warning!, /拦截/)
})

test('白名单拒绝伪域名、降级协议、用户信息、非标准端口，重定向逐跳拦截', async () => {
  assert.deepEqual([...OFFICIAL_LAW_ALLOWED_HOSTS].sort(), ['fgk.chinatax.gov.cn', 'flk.npc.gov.cn', 'www.chinatax.gov.cn'])
  for (const url of [NPC, TAX, LIST]) assert.equal(isAllowedOfficialUrl(url), true)
  for (const url of ['http://flk.npc.gov.cn/x', 'https://flk.npc.gov.cn.evil.test/', 'https://127.0.0.1',
    'https://evil.test@flk.npc.gov.cn', 'https://flk.npc.gov.cn@evil.test', 'https://fgk.chinatax.gov.cn:8443',
    'https://www.chinatax.gov.cn\\@example.org/', 'https://[', 'file:///x', '/local', 'not a URL']) {
    assert.equal(isAllowedOfficialUrl(url), false, url)
  }
  const calls: string[] = []
  const http: typeof fetch = async (url, init) => {
    calls.push(String(url))
    assert.equal(init?.redirect, 'manual')
    return new Response(null, { status: 302, headers: { location: url === NPC ? '/next' : '//evil.test/' } })
  }
  const result = await verifySpecialistOfficialSources(legal, { http })
  assert.deepEqual(calls, [NPC, 'https://flk.npc.gov.cn/next'])
  assert.equal(result.degraded, true)
  assert.match(result.warnings.join(''), /白名单/)
  assert.deepEqual(result.records, [])
})

test('官方 307 保留 POST，两跳成功，第三跳拒绝', async () => {
  let count = 0
  const http: typeof fetch = async (_url, init) => {
    assert.equal(init?.method, 'POST')
    count++
    return count === 3 ? Response.json({ data: { rows: [npcRow] } })
      : new Response(null, { status: 307, headers: { location: '/again' } })
  }
  assert.equal((await searchNpcLaws('法', { http })).records.length, 1)
  const loop = await searchNpcLaws('法', { http })
  assert.equal(loop.ok, false)
  assert.match(loop.warning!, /重定向/)
  assert.equal(count, 6)
})

test('税务列表重定向被拦截，财税助手保留同时查到的人大原文并标记降级', async () => {
  const calls: string[] = []
  const http: typeof fetch = async url => {
    calls.push(String(url))
    if (url === NPC) return Response.json({ rows: [npcRow] })
    if (url === LIST) return Response.redirect('https://outside.example/redirect', 302)
    return new Response('channelId = "test"')
  }
  const result = await verifySpecialistOfficialSources({ specialistId: 'cn-finance', keywords: ['增值税'] }, { http })
  assert.ok(calls.every(isAllowedOfficialUrl))
  assert.ok(calls.indexOf(NPC) < calls.indexOf(LIST))
  assert.equal(calls.filter(url => url === LIST).length, 4)
  assert.ok(result.ok && result.degraded)
  assert.deepEqual(result.records.map(r => r.source), ['npc'])
  assert.match(result.warnings.join(''), /拦截.*复核/)
})

test('栏目发现超时后不再发送首页或列表请求，读取过大响应时停止解析', async () => {
  let requests = 0
  const timeout = await searchChinaTaxPolicies('税', {
    timeoutMs: 25,
    http: async () => {
      requests++
      return new Promise<Response>(() => {})
    },
  })
  assert.equal(timeout.ok, false)
  assert.match(timeout.warning!, /超时/)
  assert.equal(requests, 4)
  const large = await searchNpcLaws('法律', { http: async () => new Response(new Uint8Array(4 * 1024 * 1024 + 1)) })
  assert.equal(large.ok, false)
  assert.match(large.warning!, /过大/)
})

test('超时、取消、HTTP 异常、反爬 HTML、JSON 错误和不可识别结构均返回中文复核提示', async () => {
  for (const [http, pattern] of [
    [async () => new Promise<Response>(() => {}), /超时/],
    [async () => new Response('', { status: 500 }), /500/],
    [async () => new Response('<html>访问验证</html>'), /HTML/],
    [async () => new Response('bad json'), /JSON/],
    [async () => Response.json({ error: 'invalid' }), /列表/],
    [async () => { throw new Error('private diagnostic') }, /网络/],
  ] as const) {
    const result = await verifySpecialistOfficialSources(legal, { http, timeoutMs: 30 })
    assert.equal(result.ok, false)
    assert.deepEqual(result.records, [])
    assert.equal(result.degraded, true)
    assert.match(result.warnings.join(''), pattern)
    assert.match(result.warnings.join(''), /复核/)
    assert.doesNotMatch(result.warnings.join(''), /private diagnostic/)
  }
  let asked = false
  const aborted = await searchNpcLaws('法', { signal: AbortSignal.abort(), http: async () => { asked = true; return Response.json([]) } })
  assert.equal(asked, false)
  assert.match(aborted.warning!, /取消/)
  const blocked = await searchChinaTaxPolicies('税', {
    http: async url => url === LIST ? new Response('<html>访问验证</html>') : new Response('channelId=123'),
  })
  assert.equal(blocked.ok, false)
  assert.deepEqual(blocked.records, [])
  assert.match(blocked.warning!, /HTML/)
})

test('法律与财税分流，关键词去重、多源去重、部分零命中及 20 条上限', async () => {
  const words: string[] = []
  let lists = 0
  const http: typeof fetch = async (url, init) => {
    if (url === NPC) {
      const word = JSON.parse(String(init?.body)).searchContent
      words.push(word)
      return Response.json({ rows: word === '空' ? [] : [npcRow, npcRow] })
    }
    if (url === LIST) {
      lists++
      return Response.json({ rows: [{ ...taxRow, title: '增值税发票及会计' }] })
    }
    return new Response('channelId="test"')
  }
  const law = await verifySpecialistOfficialSources(legal, { http })
  assert.equal(law.degraded, false)
  assert.equal(lists, 0)
  assert.deepEqual(law.records.map(r => r.source), ['npc'])
  const mixed = await verifySpecialistOfficialSources({ specialistId: 'cn-legal', keywords: ['增值税', '发票', ' 增值税 '] }, { http })
  assert.deepEqual(words, ['合同', '增值税', '发票'])
  assert.equal(lists, 4)
  assert.equal(mixed.degraded, false)
  assert.deepEqual(mixed.records.map(r => r.source).sort(), ['chinatax', 'npc'])
  const finance = await verifySpecialistOfficialSources({ specialistId: 'cn-finance', keywords: ['会计'] }, { http })
  assert.equal(lists, 8)
  assert.equal(words.at(-1), '会计')
  assert.equal(finance.degraded, false)
  assert.equal(finance.records.length, 2)
  const partial = await verifySpecialistOfficialSources({ ...legal, keywords: ['合同', '空'] }, { http })
  assert.ok(partial.ok && partial.degraded)
  assert.match(partial.warnings.join(''), /空.*复核/)
  const capped = await verifySpecialistOfficialSources(legal, {
    maxPerQuery: 30, http: async () => Response.json({ rows: Array.from({ length: 30 }, (_, id) => ({ title: '法', id })) }),
  })
  assert.equal(capped.records.length, 20)
  assert.equal(capped.verifiedAt, new Date(capped.verifiedAt).toISOString())
})

test('空关键词或不支持的助手不发送请求，栏目与首页同时不可用时不伪造编号', async () => {
  const calls: string[] = []
  const http: typeof fetch = async url => {
    calls.push(String(url))
    return new Response('<html>访问验证</html>')
  }
  for (const input of [{ ...legal, keywords: ['  '] }, { ...legal, specialistId: 'other' }]) {
    const result = await verifySpecialistOfficialSources(input, { http })
    assert.ok(!result.ok && result.degraded)
    assert.match(result.warnings.join(''), /复核/)
  }
  assert.equal(calls.length, 0)
  const result = await searchChinaTaxPolicies('发票', { http })
  assert.equal(result.ok, false)
  assert.match(result.warning!, /首页.*复核/)
  assert.ok(calls.includes(TAX + '/'))
  assert.ok(!calls.includes(LIST))
})

function tempDir(t: TestContext) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'kairo-office-test-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('OfficeCLI 子进程只继承系统基础环境，混合大小写凭据均被剥离', () => {
  const input: NodeJS.ProcessEnv = { Path: 'bin', Temp: 'tmp', SYSTEMROOT: 'system', officecli_no_update: '0', GitHub_Token: 'dummy' }
  for (const prefix of ['KAIRO', 'FEISHU', 'BOSS', 'STAFF', 'FINANCE', 'CODEBUDDY', 'DEEPSEEK', 'DSH',
    'ADMIN', 'LICENSE', 'HEARTBEAT', 'OPENAI', 'ANTHROPIC', 'GEMINI', 'AWS']) {
    input[prefix + '_KEY'] = 'dummy'
    input[prefix.toLowerCase() + '_Token'] = 'dummy'
  }
  assert.deepEqual(buildCleanOfficeEnv(input), { Path: 'bin', Temp: 'tmp', SYSTEMROOT: 'system', OFFICECLI_NO_UPDATE: '1' })
  assert.equal(input.officecli_no_update, '0')
})

test('仅支持普通本地 Office 文件，拒绝 UNC、系统目录、穿越、设备名和备用数据流', t => {
  const dir = tempDir(t)
  for (const path of ['', '  ', 'relative.docx', '../escape.docx', '\\\\server\\share\\a.xlsx', '//server/share/a.docx',
    '\\\\?\\C:\\folder\\a.docx', 'C:\\Windows\\a.docx', 'C:\\Program Files\\a.docx', 'C:\\ProgramData\\a.xlsx',
    dir + sep + '..' + sep + 'a.xlsx', join(dir, 'test\n.docx'), join(dir, 'test.docm'), join(dir, 'a.pdf'),
    join(dir, '.env'), join(dir, '.env.docx'), join(dir, 'aux.docx'), join(dir, 'bad.txt:stream.xlsx')]) {
    assert.throws(() => validateOfficeFilePath(path, { mustExist: false }), path)
  }
  for (const name of ['.ssh', '.gnupg', '.AWS', '.kairo-keys', '.env', 'Program Files (x86)', 'Windows', 'AppData/Roaming/Microsoft/Protect']) {
    assert.throws(() => validateOfficeFilePath(join(dir, name, 'test.docx'), { mustExist: false }), /敏感/)
  }
  assert.throws(() => validateOfficeFilePath(join(dir, 'missing', 'new.xlsx'), { mustExist: false }), /输出目录/)
  for (const name of ['报告.DOCX', '分析.xlsx', '路演.pptx']) {
    const file = join(dir, name)
    assert.throws(() => validateOfficeFilePath(file))
    assert.equal(validateOfficeFilePath(file, { mustExist: false }), file)
    writeFileSync(file, 'test')
    assert.equal(validateOfficeFilePath(file), file)
  }
})

test('现有文件和新目标均不能通过目录软链接逃逸到敏感目录', t => {
  const dir = tempDir(t)
  const target = join(dir, '.ssh')
  const alias = join(dir, 'alias')
  mkdirSync(target)
  writeFileSync(join(target, 'secret.docx'), 'dummy')
  symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir')
  assert.throws(() => validateOfficeFilePath(join(alias, 'secret.docx')), /敏感/)
  assert.throws(() => validateOfficeFilePath(join(alias, 'new.docx'), { mustExist: false }), /敏感/)
})

test('自动副本保留原扩展名、日期和可选输出目录，重名不覆盖', t => {
  const dir = tempDir(t)
  const source = join(dir, 'a.b.DOCX')
  writeFileSync(source, 'original')
  const dest = join(dir, 'dest')
  mkdirSync(dest)
  const first = makeSafeCopyPath(source, dest)
  assert.equal(dirname(first), dest)
  assert.match(basename(first), /^a\.b\.kairo-draft-\d{8}-\d{6}\.DOCX$/)
  writeFileSync(first, 'existing')
  const second = makeSafeCopyPath(source, dest)
  assert.notEqual(first, second)
  assert.notEqual(second, source)
  assert.equal(existsSync(second), false)
  assert.equal(readFileSync(first, 'utf8'), 'existing')
})

test('定位 OfficeCLI 遵循显式、内置、PATH 顺序并验证版本与进程选项', async t => {
  const dir = tempDir(t)
  const bundle = join(dir, 'bin', 'officecli-win-x64.exe')
  const pathBin = join(dir, 'officecli.exe')
  mkdirSync(dirname(bundle))
  writeFileSync(bundle, '')
  writeFileSync(pathBin, '')
  const before = process.env.PATH
  const original = process.env.KAIRO_OFFICECLI_BIN
  const calls: string[] = []
  const execFileImpl: OfficeExecFile = async (file, args, opts) => {
    assert.deepEqual(args, ['--version'])
    assert.equal(opts.timeout, 30_000)
    assert.equal(opts.maxBuffer, 2 * 1024 * 1024)
    assert.equal(opts.windowsHide, true)
    assert.equal(opts.env.OFFICECLI_NO_UPDATE, '1')
    assert.equal(opts.env.KAIRO_OFFICECLI_BIN, undefined)
    calls.push(file)
    return { stdout: 'OfficeCLI 1.2.3\n', stderr: '' }
  }
  try {
    process.env.PATH = dir
    process.env.KAIRO_OFFICECLI_BIN = join(dir, 'custom.exe')
    const opts = { appDir: dir, execFileImpl }
    const explicit = join(dir, 'explicit.exe')
    const found = await resolveOfficeCliStatus({ ...opts, explicitBin: explicit })
    assert.equal(found.source, 'env')
    assert.equal(found.version, 'OfficeCLI 1.2.3')
    assert.equal((await resolveOfficeCliStatus(opts)).source, 'env')
    delete process.env.KAIRO_OFFICECLI_BIN
    assert.equal((await resolveOfficeCliStatus(opts)).source, 'bundled')
    unlinkSync(bundle)
    assert.equal((await resolveOfficeCliStatus(opts)).source, 'path')
    assert.deepEqual(calls, [explicit, join(dir, 'custom.exe'), bundle, pathBin])
  } finally {
    if (before === undefined) delete process.env.PATH
    else process.env.PATH = before
    if (original === undefined) delete process.env.KAIRO_OFFICECLI_BIN
    else process.env.KAIRO_OFFICECLI_BIN = original
  }
})

async function office(t: TestContext, command?: (args: readonly string[]) => string | Promise<string>, missing = false) {
  const dir = tempDir(t)
  const calls: string[][] = []
  const execFileImpl: OfficeExecFile = async (_file, args) => {
    if (missing) throw new Error('mock ENOENT')
    if (args[0] === '--version') return { stdout: 'OfficeCLI 1.0.0', stderr: '' }
    calls.push([...args])
    return { stdout: await command?.(args) ?? '', stderr: '' }
  }
  const server = createOfficeMcpServer({ appDir: dir, explicitBin: join(dir, 'mock.exe'), execFileImpl })
  const client = new Client({ name: 'kairo-test', version: '1.0.0' })
  const [local, remote] = InMemoryTransport.createLinkedPair()
  await server.connect(remote)
  await client.connect(local)
  t.after(async () => { await client.close(); await server.close() })
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    CallToolResultSchema.parse(await client.callTool({ name, arguments: args }))
  return { dir, calls, call, client }
}

test('真实内存 MCP 注册读写工具，view/get 仅读指定路径并各截断至 32000 字符', async t => {
  const { dir, calls, call, client } = await office(t, () => '字'.repeat(32_100))
  const path = join(dir, '测试 文档.docx')
  writeFileSync(path, 'original')
  assert.equal(OFFICE_MCP_META.id, OFFICE_MCP_PLUGIN_ID)
  const { tools } = await client.listTools()
  assert.deepEqual(tools.map(tool => tool.name).sort(), [...OFFICE_MCP_META.readOnlyTools, ...OFFICE_MCP_META.writeTools].sort())
  for (const tool of tools) assert.equal(tool.annotations?.readOnlyHint, OFFICE_MCP_META.readOnlyTools.includes(tool.name))
  assert.equal((await call('office_status')).structuredContent?.available, true)
  for (const result of [await call('office_view', { path, mode: 'text' }), await call('office_view', { path, mode: 'outline' }),
    await call('office_get', { path, element_path: '/body/p[1]' })]) {
    assert.ok(!result.isError)
    const content = result.content[0]!
    assert.equal(content.type, 'text')
    assert.equal(content.text.length, 32_000)
  }
  assert.equal((await call('office_view', { path, mode: 'html' })).isError, true)
  assert.equal((await call('office_get', { path, element_path: '--output' })).isError, true)
  assert.deepEqual(calls, [['view', path, 'text'], ['view', path, 'outline'], ['get', path, '/body/p[1]', '--json']])
  assert.equal(readFileSync(path, 'utf8'), 'original')
})

test('编辑仅调用真实副本，原件字节不变，同名和已存在目标均硬拒绝', async t => {
  const original = Buffer.from([0, 1, 0xff, 2, 0x80])
  const { dir, calls, call } = await office(t, ([action, file]) => {
    if (action === 'add') assert.deepEqual(readFileSync(file!), original)
    if (action !== 'close') appendFileSync(file!, action!)
    return ''
  })
  const source = join(dir, 'source.docx')
  writeFileSync(source, original)
  const operations = [
    { action: 'add', path: '/body', type: 'paragraph', props: { text: '报告 & "引号"' } },
    { action: 'set', path: '/body/p[1]', props: { bold: true, size: 14 } },
    { action: 'remove', path: '/body/p[2]' },
  ]
  const input = { source_path: source, operations }
  const result = await call('office_edit_copy', input)
  assert.equal(result.isError, false)
  const output = String(result.structuredContent?.output_path)
  assert.match(basename(output), /^source\.kairo-draft-/)
  assert.deepEqual(calls, [
    ['add', output, '/body', '--type', 'paragraph', '--prop', 'text=报告 & "引号"'],
    ['set', output, '/body/p[1]', '--prop', 'bold=true', '--prop', 'size=14'],
    ['remove', output, '/body/p[2]'], ['close', output],
  ])
  assert.deepEqual(readFileSync(output), Buffer.concat([original, Buffer.from('addsetremove')]))
  for (const target of [source, output]) {
    const rejected = await call('office_edit_copy', { ...input, output_path: target })
    assert.equal(rejected.isError, true)
    assert.match(JSON.stringify(rejected.content), /相同|已存在/)
  }
  assert.equal(calls.length, 4)
  assert.deepEqual(readFileSync(source), original)
})

test('校验整批操作后才复制，拒绝选项注入、超长参数和超过 20 项的操作', async t => {
  const { dir, calls, call } = await office(t)
  const source_path = join(dir, 'base.xlsx')
  const output_path = join(dir, 'copy.xlsx')
  writeFileSync(source_path, 'base')
  const valid = { action: 'set', path: '/Sheet1/A1', props: { value: 'test' } }
  for (const invalid of [
    { ...valid, path: '--force' }, { ...valid, type: '--output' }, { ...valid, props: { '--input': 'x' } },
    { ...valid, action: 'run' }, { ...valid, props: { text: 'a'.repeat(8193) } },
    { ...valid, props: { src: 'file:///private' } },
  ]) {
    const result = await call('office_edit_copy', { source_path, output_path, operations: [valid, invalid] })
    assert.equal(result.isError, true)
    assert.equal(existsSync(output_path), false)
  }
  assert.equal((await call('office_edit_copy', { source_path, output_path, operations: Array(21).fill(valid) })).isError, true)
  assert.equal(calls.length, 0)
  assert.equal(existsSync(output_path), false)
})

test('中途失败仍尝试关闭副本，错误不泄露命令内容', async t => {
  const { dir, calls, call } = await office(t, ([action, file]) => {
    if (action === 'set') {
      appendFileSync(file!, 'changed')
      throw new Error('private diagnostic')
    }
    return ''
  })
  const source_path = join(dir, 'base.pptx')
  const output_path = join(dir, 'copy.pptx')
  writeFileSync(source_path, 'base')
  const result = await call('office_edit_copy', { source_path, output_path, operations: [
    { action: 'set', path: '/slide[1]' }, { action: 'remove', path: '/slide[2]' },
  ] })
  assert.equal(result.isError, true)
  assert.doesNotMatch(JSON.stringify(result), /private diagnostic/)
  assert.deepEqual(calls, [['set', output_path, '/slide[1]'], ['close', output_path]])
  assert.equal(readFileSync(source_path, 'utf8'), 'base')
  assert.equal(readFileSync(output_path, 'utf8'), 'basechanged')
})

test('显式指定新路径可以仅复制，拒绝改变原文档格式', async t => {
  const { dir, calls, call } = await office(t)
  const source_path = join(dir, 'source.xlsx')
  const output_path = join(dir, 'copy.xlsx')
  writeFileSync(source_path, 'original')
  const args = { source_path, output_path, operations: [] }
  assert.equal((await call('office_edit_copy', { ...args, output_path: output_path + '.docx' })).isError, true)
  assert.equal((await call('office_edit_copy', args)).isError, false)
  assert.deepEqual(calls, [['close', output_path]])
  assert.equal(readFileSync(output_path, 'utf8'), 'original')
})

test('副本被替换成原件的硬链接时停止后续写入', async t => {
  const { dir, calls, call } = await office(t, ([, file]) => {
    unlinkSync(file!)
    linkSync(source_path, file!)
    return ''
  })
  const source_path = join(dir, 'original.docx')
  writeFileSync(source_path, 'base')
  const result = await call('office_edit_copy', {
    source_path, operations: [{ action: 'set', path: '/body' }, { action: 'remove', path: '/body/p[1]' }],
  })
  assert.equal(result.isError, true)
  assert.equal(calls.length, 1)
  assert.equal(readFileSync(source_path, 'utf8'), 'base')
})

test('新建只允许不存在的目标，执行 create、操作和 close，拒绝并发覆盖', async t => {
  const { dir, calls, call } = await office(t, async ([action, path]) => {
    if (action === 'create') {
      await new Promise(resolve => setTimeout(resolve, 20))
      writeFileSync(path!, 'new', { flag: 'wx' })
    }
    return ''
  })
  const output_path = join(dir, 'new.pptx')
  const args = { output_path, operations: [{ action: 'add', path: '/', type: 'slide' }] }
  const both = await Promise.all([call('office_create_copy', args), call('office_create_copy', args)])
  assert.equal(both.filter(r => !r.isError).length, 1)
  const overwrite = await call('office_create_copy', { output_path })
  assert.equal(overwrite.isError, true)
  assert.match(JSON.stringify(overwrite.content), /已存在/)
  assert.deepEqual(calls, [['create', output_path], ['add', output_path, '/', '--type', 'slide'], ['close', output_path]])
  assert.equal(readFileSync(output_path, 'utf8'), 'new')
})

test('OfficeCLI 不可用时五个 MCP 工具均返回中文安装指引，绝不创建文件', async t => {
  const { dir, calls, call } = await office(t, undefined, true)
  const path = join(dir, 'x.docx')
  for (const [tool, args] of [
    ['office_status', {}], ['office_view', { path, mode: 'text' }], ['office_get', { path, element_path: '/' }],
    ['office_create_copy', { output_path: path }],
    ['office_edit_copy', { source_path: path, operations: [{ action: 'set', path: '/body' }] }],
  ] as const) {
    const result = await call(tool, args)
    assert.equal(result.isError, true)
    assert.equal(result.structuredContent?.source, 'missing')
    assert.match(String(result.structuredContent?.installHint), /下载 officecli-win-x64\.exe/)
    assert.match(JSON.stringify(result.content), /未检测到/)
  }
  assert.equal(existsSync(path), false)
  assert.deepEqual(calls, [])
})
