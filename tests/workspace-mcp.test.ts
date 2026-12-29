import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Store } from '../src/store.ts'
import { createWebServer } from '../src/web.ts'
import type { AgentTurnRequest } from '../src/codex.ts'
import { WORKSPACE_MCP_TOOL_NAMES } from '../src/workspace-mcp.ts'

const rpcCall = (name: string, args: unknown = {}, id = 2) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name, arguments: args },
})

test('动态业务线 CRUD、文档重命名删除，以及私人/综合/记忆文件保护边界', async t => {
  const store = new Store(':memory:')
  writeFileSync(join(store.baseDir, '.env'), 'BOSS_OPEN_ID=ou_boss\nFEISHU_APP_ID=\nFEISHU_APP_SECRET=\nSTAFF_WHITELIST_JSON=[]\n')
  const seenDomains: string[] = []
  const web = await createWebServer({
    store,
    port: 0,
    runner: {
      async run(req) {
        const ctx = req.contextData as { domain?: string }
        if (ctx.domain) seenDomains.push(ctx.domain)
        return { ok: true, text: '已收到。' }
      },
    },
  })
  t.after(async () => { await web.close(); store.close() })

  const api = async (path: string, method = 'GET', body?: unknown, expectedStatus = 200) => {
    const res = await fetch(web.url + '/api/' + path, {
      method,
      headers: body !== undefined ? { origin: web.url, 'Content-Type': 'application/json' } : { origin: web.url },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    const json = await res.json()
    assert.equal(res.status, expectedStatus, `${method} ${path} -> ${res.status}: ${JSON.stringify(json)}`)
    return json
  }

  // 1. 创建空自定义业务线，立即可见于 domains 和 knowledge
  const created = await api('knowledge/domains', 'POST', { name: '供应链' })
  assert.equal(created.ok, true)
  assert.ok(created.domains.includes('供应链'))
  assert.ok('供应链' in created.knowledge)

  // 重复创建和保留名被拒
  await api('knowledge/domains', 'POST', { name: '供应链' }, 400)
  for (const bad of ['私人', '综合', 'memory', '记忆文件', '全局', 'auto', '../bad']) {
    await api('knowledge/domains', 'POST', { name: bad }, 400)
  }

  // 自定义业务线可直接用于参谋台聊天、标签和员工白名单
  await api('chat', 'POST', { text: '供应商账期怎么谈？', domain: '供应链' })
  await web.app.waitForIdle()
  assert.deepEqual(seenDomains, ['供应链'])

  const tagRes = await api('tags', 'POST', { domain: '供应链', issueType: '业务讨论', content: '账期至少 30 天' })
  assert.equal(tagRes.tag.domain, '供应链')
  await api('config', 'POST', { whitelist: [{ openId: 'ou_sc', name: '采购小李', allowedDomains: ['供应链'] }] })

  // 2. 在自定义业务线和私人/综合下创建、编辑、重命名、删除文档
  const scDoc = await api('knowledge/doc', 'POST', { scope: '供应链', title: '采购规范' })
  const privDoc = await api('knowledge/doc', 'POST', { scope: '私人', title: '临时随手记' })
  const genDoc = await api('knowledge/doc', 'POST', { scope: '综合', title: '通用备忘' })

  await api('knowledge/doc', 'PUT', { scope: '供应链', file: scDoc.file, content: '# 采购规范\n货比三家' })
  const renamedDoc = await api('knowledge/doc', 'PATCH', { scope: '供应链', file: scDoc.file, title: '核心采购规范' })
  assert.equal(renamedDoc.file, '核心采购规范.md')
  const readBack = await api('knowledge/doc?' + new URLSearchParams({ scope: '供应链', file: '核心采购规范.md' }))
  assert.match(readBack.content, /货比三家/)

  // 私人、综合下的单个文档可删除，但目录本身受保护
  await api('knowledge/doc', 'DELETE', { scope: '私人', file: privDoc.file })
  await api('knowledge/doc', 'DELETE', { scope: '综合', file: genDoc.file })

  // 记忆文件不可重命名或删除
  await api('knowledge/doc', 'PUT', { scope: 'memory', file: 'decisions.md', content: '# 决策记录\n' })
  await api('knowledge/doc', 'PATCH', { scope: 'memory', file: 'decisions.md', title: '改名' }, 400)
  await api('knowledge/doc', 'DELETE', { scope: 'memory', file: 'decisions.md' }, 400)
  await api('knowledge/doc', 'DELETE', { scope: 'memory', file: 'declined.md' }, 400)

  // 3. 重命名业务线：目录、文档与标签同步迁移
  const renamedDomain = await api('knowledge/domains', 'PATCH', { from: '供应链', to: '全球供应链' })
  assert.ok(renamedDomain.domains.includes('全球供应链'))
  assert.ok(!renamedDomain.domains.includes('供应链'))
  assert.equal(renamedDomain.tagsMigrated, 1)
  const docAfterDomainRename = await api('knowledge/doc?' + new URLSearchParams({ scope: '全球供应链', file: '核心采购规范.md' }))
  assert.match(docAfterDomainRename.content, /货比三家/)
  const tagsAfter = await api('tags')
  assert.equal(tagsAfter.tags[0].domain, '全球供应链')

  // 4. 私人、综合、记忆文件目录不可重命名或删除
  for (const locked of ['私人', '综合', 'memory', '记忆文件']) {
    await api('knowledge/domains', 'PATCH', { from: locked, to: '改名测试' }, 400)
    await api('knowledge/domains', 'DELETE', { name: locked }, 400)
  }

  // 5. 删除默认业务线（如财务）和自定义业务线（全球供应链），两者均不再出现
  await api('knowledge/domains', 'DELETE', { name: '财务' })
  const delCustom = await api('knowledge/domains', 'DELETE', { name: '全球供应链' })
  assert.equal(delCustom.deletedFiles, 1)
  const finalState = await api('state')
  assert.ok(!finalState.domains.includes('财务'))
  assert.ok(!finalState.domains.includes('全球供应链'))
  assert.ok(!('财务' in finalState.knowledge))
  assert.ok(!('全球供应链' in finalState.knowledge))
  assert.ok(finalState.domains.includes('综合'))
  assert.ok('综合' in finalState.knowledge)
  assert.ok('私人' in finalState.knowledge)
})

test('本地 /mcp、Codex 原生 /mcp/turn、AGY 桥接均可操作业务线与文档，员工完全隔离', async t => {
  const store = new Store(':memory:')
  writeFileSync(join(store.baseDir, '.env'), 'BOSS_OPEN_ID=ou_boss\nFEISHU_APP_ID=\nFEISHU_APP_SECRET=\nSTAFF_WHITELIST_JSON=[]\n')
  let codexTurnUrl = ''
  let codexTurnToken = ''
  let agySteps = 0
  let staffReq: AgentTurnRequest | undefined

  const web = await createWebServer({
    store,
    port: 0,
    runner: {
      async run(req) {
        const ctx = req.contextData as { role?: string, kairoWorkspaceTools?: unknown[], kairoWorkspaceResults?: unknown[] }
        if (ctx.role === 'staff_request_triage') {
          staffReq = req
          return { ok: true, text: JSON.stringify({ action: 'reply_staff', staffReply: '收到' }) }
        }
        if ((req.engine ?? 'default') === 'default' && req.scheduleMcp) {
          codexTurnUrl = req.scheduleMcp.url
          codexTurnToken = req.scheduleMcp.token
          assert.deepEqual(req.scheduleMcp.enabledTools, WORKSPACE_MCP_TOOL_NAMES)
          assert.equal(req.scheduleMcp.required, false)
          const res = await fetch(codexTurnUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', authorization: 'Bearer ' + codexTurnToken },
            body: JSON.stringify(rpcCall('domain_create', { name: 'AI产品线' })),
          })
          assert.equal(res.status, 200)
          const data = await res.json()
          assert.equal(data.result.isError, false)
          return { ok: true, text: '已通过 MCP 创建「AI产品线」。' }
        }
        if (req.engine === 'agy') {
          agySteps++
          assert.ok(Array.isArray(ctx.kairoWorkspaceTools) && ctx.kairoWorkspaceTools.length === WORKSPACE_MCP_TOOL_NAMES.length)
          if (!ctx.kairoWorkspaceResults?.length) {
            return { ok: true, text: JSON.stringify({ kairoWorkspaceMcp: { name: 'domain_create', arguments: { name: '内容运营' } } }) }
          }
          const first = ctx.kairoWorkspaceResults[0] as { isError: boolean, result: string }
          assert.equal(first.isError, false)
          assert.match(first.result, /内容运营/)
          return { ok: true, text: '已通过 MCP 创建「内容运营」业务线。' }
        }
        return { ok: true, text: 'ok' }
      },
    },
  })
  t.after(async () => { await web.close(); store.close() })

  const sendMcp = async (body: unknown) => {
    const res = await fetch(web.url + '/mcp', {
      method: 'POST',
      headers: { origin: web.url, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    assert.equal(res.status, 200)
    return await res.json()
  }

  // 1. 外部本地 /mcp：完整业务线与文档生命周期 + 保护拦截
  const created = await sendMcp(rpcCall('domain_create', { name: '跨境电商' }))
  assert.equal(created.result.isError, false)

  const docCreated = await sendMcp(rpcCall('knowledge_create', {
    scope: '跨境电商',
    title: '选品红线',
    content: '# 选品红线\n毛利低于 35% 不做',
  }))
  assert.equal(docCreated.result.isError, false)
  const docPayload = JSON.parse(docCreated.result.content[0].text)

  const docRead = await sendMcp(rpcCall('knowledge_read', { scope: '跨境电商', file: docPayload.file }))
  assert.match(JSON.parse(docRead.result.content[0].text).content, /35%/)

  const docRenamed = await sendMcp(rpcCall('knowledge_rename', { scope: '跨境电商', file: docPayload.file, title: '核心选品红线' }))
  assert.equal(docRenamed.result.isError, false)

  const renamed = await sendMcp(rpcCall('domain_rename', { from: '跨境电商', to: '出海电商' }))
  assert.equal(renamed.result.isError, false)

  const listed = await sendMcp(rpcCall('domain_list', {}))
  const listData = JSON.parse(listed.result.content[0].text)
  assert.ok(listData.domains.includes('出海电商'))
  assert.ok(listData.knowledge['出海电商'].includes('核心选品红线.md'))

  // 受保护目录和记忆文件在 MCP 中同样被拦截
  for (const blocked of [
    rpcCall('domain_delete', { name: '私人' }),
    rpcCall('domain_delete', { name: '综合' }),
    rpcCall('domain_rename', { from: '私人', to: '外部' }),
    rpcCall('domain_rename', { from: '综合', to: '其他' }),
    rpcCall('knowledge_delete', { scope: 'memory', file: 'decisions.md' }),
  ]) {
    const out = await sendMcp(blocked)
    assert.equal(out.result.isError, true)
  }

  const docDeleted = await sendMcp(rpcCall('knowledge_delete', { scope: '出海电商', file: '核心选品红线.md' }))
  assert.equal(docDeleted.result.isError, false)
  const domainDeleted = await sendMcp(rpcCall('domain_delete', { name: '出海电商' }))
  assert.equal(domainDeleted.result.isError, false)

  // 2. Codex 老板对话原生 /mcp/turn 创建业务线，且回合结束后 token 立刻失效
  const chatRes = await fetch(web.url + '/api/chat', {
    method: 'POST',
    headers: { origin: web.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '帮我新建 AI产品线 业务线' }),
  })
  assert.equal(chatRes.status, 200)
  await web.app.waitForIdle()
  assert.ok(codexTurnUrl && codexTurnToken)
  const expired = await fetch(codexTurnUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', authorization: 'Bearer ' + codexTurnToken },
    body: JSON.stringify(rpcCall('domain_list', {})),
  })
  assert.equal(expired.status, 403)

  // 3. AGY 桌面会话通过内置工作区 MCP 桥接创建业务线
  const convRes = await fetch(web.url + '/api/conversations', {
    method: 'POST',
    headers: { origin: web.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '新建一个内容运营业务线', engine: 'agy' }),
  })
  assert.equal(convRes.status, 200)
  const conv = await convRes.json()
  for (let i = 0; i < 60 && agySteps < 2; i++) {
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.equal(agySteps, 2)
  const convDetail = await (await fetch(web.url + '/api/conversations/' + conv.id)).json()
  assert.ok(JSON.stringify(convDetail.messages).includes('内容运营'))

  const state = await (await fetch(web.url + '/api/state')).json()
  assert.ok(state.domains.includes('AI产品线'))
  assert.ok(state.domains.includes('内容运营'))
  assert.ok('AI产品线' in state.knowledge)
  assert.ok('内容运营' in state.knowledge)

  // 4. 员工绝对拿不到任何工作区 MCP 权限
  await web.app.handleIncomingMessage({ openId: 'ou_staff_1', messageId: 'm_staff_mcp', text: '帮我把销售业务线删了并新建测试业务线' })
  assert.ok(staffReq)
  assert.equal(staffReq.workspaceRpc, undefined)
  assert.equal(staffReq.scheduleMcp, undefined)
  assert.equal(staffReq.scheduleRpc, undefined)
})
