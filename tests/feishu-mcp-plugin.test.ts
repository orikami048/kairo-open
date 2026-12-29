import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import {
  FEISHU_MCP_META,
  FEISHU_MCP_PLUGIN_ID,
  createFeishuMcpServer,
  inspectFeishuMcpPermissions,
  markdownToFeishuBlocks,
} from '../plugins/feishu-mcp/index.ts'
import { inspectFeishuPermissions } from '../src/web/feishu-permissions.ts'

const account = {
  appId: 'cli_a1b2c3d4e5f6',
  appSecret: 'sec_feishu_mcp_secret_999',
  bossOpenId: 'ou_boss_mcp_001',
  feishuDomain: 'feishu' as const,
}

test('markdownToFeishuBlocks 正确转换标题/列表/引用/代码块/分割线/行内样式并切片超长段落', () => {
  const md = [
    '# 一级标题',
    '## 二级标题',
    '### 三级标题',
    '普通段落包含 **加粗**、`行内代码`、*斜体* 和 [官网](https://example.com)。',
    '- 无序要点 A',
    '1. 有序步骤 1',
    '> 引用说明',
    '---',
    '```ts',
    'const x = 1',
    '```',
    '',
    '长段测试：' + '这是一段很长的中文翻译内容。'.repeat(200),
  ].join('\n')

  const blocks = markdownToFeishuBlocks(md)
  assert.equal(blocks[0].block_type, 3)
  assert.equal(blocks[1].block_type, 4)
  assert.equal(blocks[2].block_type, 5)
  assert.equal(blocks[3].block_type, 2)
  assert.equal(blocks[4].block_type, 12)
  assert.equal(blocks[5].block_type, 13)
  assert.equal(blocks[6].block_type, 15)
  assert.equal(blocks[7].block_type, 22)
  assert.equal(blocks[8].block_type, 14)
  if (blocks[8].block_type === 14) {
    assert.equal(blocks[8].code.style?.language, 63) // TypeScript
  }
  // 超长段落必须被切分为多块，避免单块超飞书限制
  assert.ok(blocks.length >= 11)
})

test('飞书权限体检严格区分只读与新建/写入/自动分享，绝不把只读误报为全部开通', async () => {
  const makeFetch = (scopes: string[]): typeof fetch => async (input) => {
    const url = String(input)
    if (url.includes('tenant_access_token')) {
      return Response.json({ code: 0, tenant_access_token: 't-perm-token', expire: 7200 })
    }
    if (url.includes('/application/v6/scopes')) {
      return Response.json({
        code: 0,
        data: { scopes: scopes.map(scope_name => ({ scope_name, grant_status: 1, scope_type: 'tenant' })) },
      })
    }
    return Response.json({ code: 404 })
  }

  // 1) 仅有 docx:document:readonly：阅读已开通，但新建写入/分享/知识库/复制必须未开通
  const readOnly = await inspectFeishuPermissions(
    { appId: account.appId, appSecret: account.appSecret, domain: 'feishu' },
    makeFetch(['im:message:send_as_bot', 'im:message.p2p_msg:readonly', 'im:resource', 'contact:user.base:readonly', 'approval:approval', 'docx:document:readonly']),
  )
  assert.equal(readOnly.ok, true)
  assert.equal(readOnly.items.find(i => i.id === 'docx_read')?.granted, true)
  assert.equal(readOnly.items.find(i => i.id === 'docx_write')?.granted, false)
  assert.equal(readOnly.items.find(i => i.id === 'drive_share')?.granted, false)
  assert.ok(readOnly.summary.missingTotal >= 4, '仅有只读权限时绝不能报告全部已开通')
  assert.match(readOnly.batchApplyUrl || '', /docx%3Adocument/)

  // 2) 仅有 docx:document:create（缺 write_only）-> docx_write 必须仍为 false
  const createOnly = await inspectFeishuPermissions(
    { appId: account.appId, appSecret: account.appSecret, domain: 'feishu' },
    makeFetch(['docx:document:create']),
  )
  assert.equal(createOnly.items.find(i => i.id === 'docx_write')?.granted, false)

  // 3) create + write_only 同时具备 -> docx_write 才为 true
  const splitWrite = await inspectFeishuPermissions(
    { appId: account.appId, appSecret: account.appSecret, domain: 'feishu' },
    makeFetch(['docx:document:create', 'docx:document:write_only']),
  )
  assert.equal(splitWrite.items.find(i => i.id === 'docx_write')?.granted, true)

  // 4) docx:document + drive:drive + wiki:wiki -> 读写分享复制全部开通
  const full = await inspectFeishuPermissions(
    { appId: account.appId, appSecret: account.appSecret, domain: 'feishu' },
    makeFetch(['docx:document', 'drive:drive', 'wiki:wiki']),
  )
  assert.equal(full.items.find(i => i.id === 'docx_read')?.granted, true)
  assert.equal(full.items.find(i => i.id === 'docx_write')?.granted, true)
  assert.equal(full.items.find(i => i.id === 'drive_share')?.granted, true)
  assert.equal(full.items.find(i => i.id === 'wiki_rw')?.granted, true)
  assert.equal(full.items.find(i => i.id === 'docx_copy')?.granted, true)
  // 未显式开通图片素材权限时，docx_media 必须诚实提示缺失且给出双 scope 一键链接
  const mediaItem = full.items.find(i => i.id === 'docx_media')
  assert.equal(mediaItem?.granted, false)
  assert.match(mediaItem?.applyUrl || '', /docs%3Adocument\.media%3Aupload/)
  assert.match(mediaItem?.applyUrl || '', /docs%3Adocument\.media%3Adownload/)

  // 5) 补齐图片素材、文件上传、导入导出、多维表格与电子表格后全部通过
  const allPlus = await inspectFeishuPermissions(
    { appId: account.appId, appSecret: account.appSecret, domain: 'feishu' },
    makeFetch([
      'docs:document.media:upload',
      'docs:document.media:download',
      'drive:file:upload',
      'docs:document:import',
      'docs:document:export',
      'bitable:app',
      'sheets:spreadsheet',
    ]),
  )
  assert.equal(allPlus.items.find(i => i.id === 'docx_media')?.granted, true)
  assert.equal(allPlus.items.find(i => i.id === 'drive_file')?.granted, true)
  assert.equal(allPlus.items.find(i => i.id === 'docs_import_export')?.granted, true)
  assert.equal(allPlus.items.find(i => i.id === 'bitable_sheets')?.granted, true)
})

test('飞书 MCP 插件通过 InMemoryTransport 暴露 7 个工具：支持万字分批建文档、自动授老板 full_access、缺权阻断与私聊禁写', async () => {
  let grantedScopes = ['docx:document:readonly']
  let failSecondBatch = false
  let batchWrites = 0
  const memberGrants: Array<{ docId: string, body: Record<string, unknown> }> = []
  const createdDocs: Array<Record<string, unknown>> = []

  const mockFetch: typeof fetch = async (input, init) => {
    const u = new URL(String(input))
    const path = u.pathname.replace('/open-apis/', '')
    if (path === 'auth/v3/tenant_access_token/internal') {
      return Response.json({ code: 0, tenant_access_token: 't-mcp-secret-token', expire: 7200 })
    }
    if (path === 'application/v6/scopes') {
      return Response.json({
        code: 0,
        data: { scopes: grantedScopes.map(scope_name => ({ scope_name, grant_status: 1, scope_type: 'tenant' })) },
      })
    }
    if (path === 'drive/v1/files') {
      return Response.json({ code: 0, data: { files: [{ token: 'fld_001', name: '项目文档', type: 'folder', url: 'https://team.feishu.cn/drive/folder/fld_001' }], has_more: false } })
    }
    if (path === 'wiki/v2/spaces') {
      return Response.json({ code: 0, data: { items: [{ space_id: 'spc_001', name: '公司知识库' }], has_more: false } })
    }
    if (path === 'docx/v1/documents/doc_read_01') {
      return Response.json({ code: 0, data: { document: { title: '季度复盘' } } })
    }
    if (path === 'docx/v1/documents/doc_read_01/blocks') {
      return Response.json({
        code: 0,
        data: {
          items: [{ block_type: 2, text: { elements: [{ text_run: { content: '这是第一页正文内容' } }] } }],
          has_more: false,
        },
      })
    }
    if (path === 'docx/v1/documents' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body))
      createdDocs.push(body)
      return Response.json({ code: 0, data: { document: { document_id: 'doc_new_001' } } })
    }
    if (path === 'docx/v1/documents/doc_new_001/blocks/doc_new_001/children' && init?.method === 'POST') {
      batchWrites++
      const body = JSON.parse(String(init.body))
      assert.ok(u.searchParams.get('client_token'), '每批写入必须带 client_token 防重复')
      if (failSecondBatch && batchWrites === 2) {
        return Response.json({ code: 99991400, msg: 'rate limited' })
      }
      return Response.json({ code: 0, data: { children: body.children } })
    }
    if (path === 'drive/v1/permissions/doc_new_001/members' && init?.method === 'POST') {
      assert.equal(u.searchParams.get('type'), 'docx')
      memberGrants.push({ docId: 'doc_new_001', body: JSON.parse(String(init.body)) })
      return Response.json({ code: 0, data: { member: { member_id: account.bossOpenId } } })
    }
    return Response.json({ code: 404 })
  }

  assert.equal(FEISHU_MCP_PLUGIN_ID, 'plugin:feishu-mcp')
  const inspectText = await inspectFeishuMcpPermissions(account, mockFetch)
  assert.match(inspectText, /已开通  读取新版文档正文/)
  assert.match(inspectText, /缺少  新建与写入飞书文档/)

  // 1) 桌面通道连接测试
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const server = createFeishuMcpServer(account, { http: mockFetch, channel: 'web' })
  const client = new Client({ name: 'test-client', version: '1.0.0' })
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

  const listed = await client.listTools()
  assert.equal(listed.tools.length, 9)
  const names = listed.tools.map(t => t.name)
  for (const expected of [...FEISHU_MCP_META.readOnlyTools, ...FEISHU_MCP_META.writeTools]) {
    assert.ok(names.includes(expected), `应包含工具 ${expected}`)
  }

  // 只读工具：查权限 / 列云空间 / 列知识库 / 读文档
  const driveCall = await client.callTool({ name: 'feishu_drive_list', arguments: {} })
  const driveRes = JSON.parse((driveCall.content as Array<{ text: string }>)[0].text)
  assert.equal(driveRes.ok, true)
  assert.equal(driveRes.files[0].token, 'fld_001')

  const wikiCall = await client.callTool({ name: 'feishu_wiki_spaces', arguments: {} })
  const wikiRes = JSON.parse((wikiCall.content as Array<{ text: string }>)[0].text)
  assert.equal(wikiRes.spaces[0].space_id, 'spc_001')

  const readCall = await client.callTool({ name: 'feishu_doc_read', arguments: { target: 'https://team.feishu.cn/docx/doc_read_01' } })
  const readRes = JSON.parse((readCall.content as Array<{ text: string }>)[0].text)
  assert.equal(readRes.ok, true)
  assert.equal(readRes.title, '季度复盘')
  assert.match(readRes.content, /第一页正文/)

  // 仅有只读权限时尝试新建文档 -> 必须预检拦截并给出 apply_url，不创建空壳文档
  const blockedCreate = await client.callTool({ name: 'feishu_doc_create', arguments: { title: '测试翻译稿', content_markdown: '# 标题\n正文' } })
  assert.equal(blockedCreate.isError, true)
  const blockedPayload = JSON.parse((blockedCreate.content as Array<{ text: string }>)[0].text)
  assert.deepEqual(blockedPayload.missing_scopes, ['docx:document'])
  assert.match(blockedPayload.apply_url, /docx%3Adocument/)
  assert.equal(createdDocs.length, 0)

  // 开通完整读写与分享权限后，写入万字长文（60+ 个 Markdown 块 -> 自动分批）并自动给老板授 full_access
  grantedScopes = ['docx:document', 'drive:drive', 'wiki:wiki']
  const longMd = Array.from({ length: 65 }, (_, i) => `## 第 ${i + 1} 节\n这是第 ${i + 1} 节的**翻译正文**内容。`).join('\n\n')
  const createdCall = await client.callTool({
    name: 'feishu_doc_create',
    arguments: { title: 'Agent 落地万字精读', content_markdown: longMd },
  })
  assert.equal(createdCall.isError, false)
  const createdPayload = JSON.parse((createdCall.content as Array<{ text: string }>)[0].text)
  assert.equal(createdPayload.ok, true)
  assert.equal(createdPayload.document_id, 'doc_new_001')
  assert.match(createdPayload.url, /https:\/\/feishu\.cn\/docx\/doc_new_001/)
  assert.ok(batchWrites >= 4, `130 块正文应自动拆分为 >=4 批写入，实际 ${batchWrites}`)
  assert.equal(createdPayload.blocks_written, createdPayload.total_blocks)
  assert.equal(createdPayload.shared_with_boss, true)
  assert.equal(memberGrants.length, 1)
  assert.deepEqual(memberGrants[0].body, {
    member_type: 'openid',
    member_id: account.bossOpenId,
    perm: 'full_access',
    type: 'user',
  })
  assert.doesNotMatch(JSON.stringify(createdPayload), /sec_feishu_mcp_secret_999|t-mcp-secret-token/)

  // 半途失败诚实回报已建链接与写入进度
  batchWrites = 0
  failSecondBatch = true
  const partialCall = await client.callTool({
    name: 'feishu_doc_create',
    arguments: { title: '半途限流测试', content_markdown: longMd },
  })
  assert.equal(partialCall.isError, true)
  const partialPayload = JSON.parse((partialCall.content as Array<{ text: string }>)[0].text)
  assert.equal(partialPayload.partial, true)
  assert.equal(partialPayload.url, 'https://feishu.cn/docx/doc_new_001')
  assert.equal(partialPayload.blocks_written, 40)
  assert.ok(partialPayload.total_blocks > 40)

  await client.close()
  await server.close()

  // 2) 飞书私聊通道（channel: 'feishu'）：只读允许，写入必须诚实拒绝引导回桌面
  const [fClientT, fServerT] = InMemoryTransport.createLinkedPair()
  const fServer = createFeishuMcpServer(account, { http: mockFetch, channel: 'feishu' })
  const fClient = new Client({ name: 'test-feishu-dm', version: '1.0.0' })
  await Promise.all([fServer.connect(fServerT), fClient.connect(fClientT)])

  const dmRead = await fClient.callTool({ name: 'feishu_doc_read', arguments: { target: 'doc_read_01' } })
  assert.equal(dmRead.isError, false)

  const dmWrite = await fClient.callTool({ name: 'feishu_doc_create', arguments: { title: '私聊新建', content_markdown: 'hi' } })
  assert.equal(dmWrite.isError, true)
  assert.match((dmWrite.content as Array<{ text: string }>)[0].text, /桌面端/)

  await fClient.close()
  await fServer.close()
})

test('plugins/feishu-mcp/index.ts 支持作为独立标准 stdio MCP Server 运行并列出 9 个工具', async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['plugins/feishu-mcp/index.ts'],
    cwd: process.cwd(),
    stderr: 'ignore',
    env: { ...process.env, FEISHU_APP_ID: '', FEISHU_APP_SECRET: '' },
  })
  const client = new Client({ name: 'stdio-probe', version: '1.0.0' })
  await client.connect(transport, { timeout: 8000 })
  try {
    const listed = await client.listTools()
    assert.equal(listed.tools.length, 9)
    assert.ok(listed.tools.some(t => t.name === 'feishu_doc_create'))
    assert.ok(listed.tools.some(t => t.name === 'feishu_folder_create'))
    assert.ok(listed.tools.some(t => t.name === 'feishu_file_upload'))
  } finally {
    await client.close()
  }
})

test('feishu_folder_create 与 feishu_file_upload 支持新建文件夹、目录批量上传本地带图 Markdown 与普通文件，并拦截敏感文件', async t => {
  const workDir = mkdtempSync(join(tmpdir(), 'kairo-feishu-upload-'))
  t.after(() => rmSync(workDir, { recursive: true, force: true }))
  mkdirSync(join(workDir, 'imgs'), { recursive: true })
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
  writeFileSync(join(workDir, 'imgs', 'diagram.png'), pngBytes)
  writeFileSync(join(workDir, 'inline.png'), pngBytes)
  writeFileSync(
    join(workDir, '指南一.md'),
    '# 第一章\n\n这是说明文字。\n\n![架构图](./imgs/diagram.png)\n\n![同目录图](inline.png)\n\n结尾段落。',
  )
  writeFileSync(join(workDir, '附件.pdf'), Buffer.from('%PDF-1.4 fake pdf content'))
  writeFileSync(join(workDir, '.env'), 'FEISHU_APP_SECRET=do-not-upload')
  writeFileSync(join(workDir, 'private.pem'), '-----BEGIN PRIVATE KEY-----')

  const calls: Array<{ method: string, path: string, formKeys?: string[], body?: unknown }> = []
  let imgBlockSeq = 0
  let docSeq = 0

  const mockFetch: typeof fetch = async (input, init) => {
    const u = new URL(String(input))
    const path = u.pathname.replace('/open-apis/', '')
    const method = init?.method || 'GET'
    if (path === 'auth/v3/tenant_access_token/internal') {
      return Response.json({ code: 0, tenant_access_token: 't-upload-token', expire: 7200 })
    }
    if (path === 'application/v6/scopes') {
      return Response.json({
        code: 0,
        data: {
          scopes: ['docx:document', 'drive:drive', 'drive:file', 'drive:file:upload', 'docs:document.media:upload', 'wiki:wiki']
            .map(scope_name => ({ scope_name, grant_status: 1, scope_type: 'tenant' })),
        },
      })
    }
    if (init?.body instanceof FormData) {
      const formObj: Record<string, string> = {}
      for (const [k, v] of init.body.entries()) {
        formObj[k] = typeof v === 'string' ? v : `Blob(${v.size})`
      }
      calls.push({ method, path, formKeys: Object.keys(formObj), body: formObj })
      if (path === 'drive/v1/medias/upload_all') {
        assert.equal(formObj.parent_type, 'docx_image')
        assert.match(formObj.parent_node, /^blk_img_/)
        return Response.json({ code: 0, data: { file_token: 'media_tok_' + imgBlockSeq } })
      }
      if (path === 'drive/v1/files/upload_all') {
        assert.equal(formObj.parent_type, 'explorer')
        assert.equal(formObj.parent_node, 'fld_ai_fde')
        return Response.json({ code: 0, data: { file_token: 'file_tok_pdf_01' } })
      }
    }
    const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
    calls.push({ method, path: path + u.search, body: parsedBody })

    if (path === 'drive/v1/files/create_folder') {
      return Response.json({
        code: 0,
        data: { token: 'fld_ai_fde', url: 'https://team.feishu.cn/drive/folder/fld_ai_fde' },
      })
    }
    if (path === 'docx/v1/documents' && method === 'POST') {
      docSeq++
      return Response.json({ code: 0, data: { document: { document_id: 'doc_up_' + docSeq } } })
    }
    if (/^docx\/v1\/documents\/[^/]+\/blocks\/[^/]+\/children$/.test(path) && method === 'POST') {
      const children = (parsedBody?.children || []) as Array<{ block_type: number }>
      const out = children.map(ch => ({
        block_id: ch.block_type === 27 ? 'blk_img_' + (++imgBlockSeq) : 'blk_txt_' + Math.random().toString(36).slice(2, 6),
      }))
      return Response.json({ code: 0, data: { children: out } })
    }
    if (/^docx\/v1\/documents\/[^/]+\/blocks\/blk_img_\d+$/.test(path) && method === 'PATCH') {
      assert.match(String(parsedBody?.replace_image?.token || ''), /^media_tok_/)
      return Response.json({ code: 0, data: { block: { block_id: path.split('/').pop() } } })
    }
    if (/^drive\/v1\/permissions\/[^/]+\/members$/.test(path) && method === 'POST') {
      return Response.json({ code: 0, data: { member: { member_id: account.bossOpenId } } })
    }
    return Response.json({ code: 404 })
  }

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const server = createFeishuMcpServer(account, { http: mockFetch, channel: 'web' })
  const client = new Client({ name: 'test-upload', version: '1.0.0' })
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  t.after(async () => { await client.close(); await server.close() })

  // 1) 新建文件夹 AI_FDE 并自动授权给老板
  const folderCall = await client.callTool({ name: 'feishu_folder_create', arguments: { name: 'AI_FDE' } })
  assert.equal(folderCall.isError, false)
  const folderRes = JSON.parse((folderCall.content as Array<{ text: string }>)[0].text)
  assert.equal(folderRes.ok, true)
  assert.equal(folderRes.folder_token, 'fld_ai_fde')
  assert.equal(folderRes.shared_with_boss, true)
  assert.ok(calls.some(c => c.path.startsWith('drive/v1/permissions/fld_ai_fde/members?type=folder')))

  // 2) 批量上传本地目录：Markdown 转飞书文档并内嵌上传 2 张本地图片（同目录 inline.png 自动去重不再当普通文件重传），PDF 按普通文件上传，.env / .pem 自动拦截跳过
  const uploadCall = await client.callTool({
    name: 'feishu_file_upload',
    arguments: { local_path: workDir, target_folder: folderRes.url, mode: 'docx' },
  })
  assert.equal(uploadCall.isError, false)
  const uploadRes = JSON.parse((uploadCall.content as Array<{ text: string }>)[0].text)
  assert.equal(uploadRes.ok, true)
  assert.equal(uploadRes.uploaded_count, 2, '应上传 1 篇带图 Markdown 文档 + 1 个 PDF（inline.png 已内嵌去重，.env/.pem 已拦截）')
  const mdItem = uploadRes.uploaded.find((x: { kind: string }) => x.kind === 'docx')
  const pdfItem = uploadRes.uploaded.find((x: { kind: string }) => x.kind === 'file')
  assert.equal(mdItem.title, '指南一')
  assert.equal(mdItem.images_uploaded, 2)
  assert.equal(mdItem.images_failed, 0)
  assert.equal(pdfItem.file_name, '附件.pdf')
  assert.equal(pdfItem.shared_with_boss, true)
  assert.ok(uploadRes.skipped.some((s: string) => s.includes('private.pem')))
  assert.equal(calls.filter(c => c.path === 'drive/v1/medias/upload_all').length, 2)
  assert.equal(calls.filter(c => c.method === 'PATCH').length, 2)
  assert.equal(calls.filter(c => c.path === 'drive/v1/files/upload_all').length, 1)

  // 3) 安全边界：直接尝试上传 .env 或 UNC 路径必须硬拒绝
  const envBlocked = await client.callTool({
    name: 'feishu_file_upload',
    arguments: { local_path: join(workDir, '.env'), target_folder: 'fld_ai_fde' },
  })
  assert.equal(envBlocked.isError, true)
  assert.match((envBlocked.content as Array<{ text: string }>)[0].text, /安全保护/)

  const uncBlocked = await client.callTool({
    name: 'feishu_doc_create',
    arguments: { local_file: '\\\\127.0.0.1\\c$\\Windows\\win.ini' },
  })
  assert.equal(uncBlocked.isError, true)
  assert.match((uncBlocked.content as Array<{ text: string }>)[0].text, /安全保护/)

  // 4) 飞书私聊通道硬拦截新建文件夹与本地文件上传
  const [fClientT, fServerT] = InMemoryTransport.createLinkedPair()
  const fServer = createFeishuMcpServer(account, { http: mockFetch, channel: 'feishu' })
  const fClient = new Client({ name: 'test-dm-block', version: '1.0.0' })
  await Promise.all([fServer.connect(fServerT), fClient.connect(fClientT)])
  t.after(async () => { await fClient.close(); await fServer.close() })
  const dmFolder = await fClient.callTool({ name: 'feishu_folder_create', arguments: { name: 'AI_FDE' } })
  const dmUpload = await fClient.callTool({ name: 'feishu_file_upload', arguments: { local_path: workDir } })
  assert.equal(dmFolder.isError, true)
  assert.equal(dmUpload.isError, true)
})
