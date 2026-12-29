import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import vm from 'node:vm'
import { Store } from '../src/store.ts'
import { createWebServer } from '../src/web.ts'
import { ExtensionCatalog } from '../src/extensions/catalog.ts'
import { ExtensionHost } from '../src/extensions/host.ts'
import {
  BOSS_COLLABORATION_ID,
  BOSS_COLLABORATION_NAME,
  DEFAULT_BOSS_COLLABORATION_YAML,
} from '../src/extensions/builtin-templates.ts'
import {
  FeishuQuickSetup,
  FEISHU_PERMISSION_JSON_TEMPLATE,
  FEISHU_PERMISSION_TEMPLATES,
  validateFeishuVerificationUrl,
} from '../src/web/feishu-setup.ts'
import { createSafeFeishuLogger } from '../src/feishu.ts'
import { parseStructuredYamlPrompt, YamlPromptError } from '../src/yaml-prompt.ts'
import {
  DEFAULT_STAFF_SECRETARY_YAML,
  ensureDefaultStaffSecretaryYaml,
  legacyStaffSecretaryMarkdownPath,
  loadStaffSecretaryPrompt,
  staffSecretaryPromptPath,
} from '../src/staff-secretary-prompt.ts'
import { mightBeBossDispatchRequest } from '../src/dispatch/intent.ts'
import {
  checkAutoForbidden,
  extractAuthorizedAmountCny,
  hasExplicitPaymentAuthorization,
  hasExplicitPaymentNegation,
  isUrgentIncident,
} from '../src/knowledge.ts'
import type { AgentTurnRequest } from '../src/codex.ts'
import type { Transport } from '../src/web/http.ts'

test('前端 parseTimestamp/stamp/dayKey/dayLabel 精确兼容毫秒数字、10位秒数字/字符串、ISO、空格与带时区时间', () => {
  const src = readFileSync(new URL('../public/assets/views/shared.js', import.meta.url), 'utf8')
  const match = src.match(/function parseTimestamp[\s\S]*?function dayLabel[\s\S]*?\n\}/)
  assert.ok(match, '应能提取 parseTimestamp / stamp / dayKey / dayLabel 实现')
  const ctx: Record<string, unknown> = {}
  vm.runInNewContext(match[0] + '\nthis.api = { parseTimestamp, stamp, dayKey, dayLabel }', ctx)
  const { parseTimestamp, stamp, dayKey, dayLabel } = ctx.api as {
    parseTimestamp: (raw: unknown) => Date | null
    stamp: (raw: unknown, timeOnly?: boolean) => string
    dayKey: (raw: unknown) => string
    dayLabel: (raw: unknown) => string
  }

  const fixedSec = 1700000000
  const fixedMs = fixedSec * 1000
  assert.equal(parseTimestamp(fixedMs)?.getTime(), fixedMs)
  assert.equal(parseTimestamp(String(fixedMs))?.getTime(), fixedMs)
  assert.equal(parseTimestamp(fixedSec)?.getTime(), fixedMs)
  assert.equal(parseTimestamp(String(fixedSec))?.getTime(), fixedMs)
  assert.equal(
    parseTimestamp('2026-12-21 11:02:24+08:00')?.getTime(),
    parseTimestamp('2026-12-21T11:02:24+08:00')?.getTime(),
  )

  const nowMs = Date.now()
  assert.match(stamp(nowMs), /^\d{2}:\d{2}$/)
  assert.match(stamp(String(nowMs)), /^\d{2}:\d{2}$/)
  assert.match(stamp(Math.floor(nowMs / 1000)), /^\d{2}:\d{2}$/)
  assert.match(stamp('2026-12-21T03:02:24.753Z', true), /^\d{2}:\d{2}$/)
  assert.match(stamp('2026-12-21 03:02:24', true), /^\d{2}:\d{2}$/)
  assert.equal(stamp(null), '')
  assert.equal(stamp(undefined), '')
  assert.equal(stamp(0), '')
  assert.equal(stamp('not-a-date'), '')
  assert.equal(dayLabel(nowMs), '今天')
  assert.match(dayKey(nowMs), /^\d{4}-\d{1,2}-\d{1,2}$/)
})

test('createSafeFeishuLogger 脱敏：Axios 错误、401/500 与原始配置绝不泄露 app_secret', () => {
  const secret = 'sec_top_secret_987654321'
  const lines: string[] = []
  const logger = createSafeFeishuLogger(secret, line => lines.push(line))

  const fakeAxiosErr = Object.assign(new Error(`Request failed with status code 401; app_secret=${secret}`), {
    isAxiosError: true,
    code: 'ERR_BAD_REQUEST',
    config: {
      url: `https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal?app_secret=${secret}`,
      headers: { Authorization: `Bearer t-${secret}` },
      data: JSON.stringify({ app_id: 'cli_demo1234', app_secret: secret }),
    },
    response: {
      status: 401,
      data: { code: 99991663, msg: `invalid secret ${secret}` },
    },
  })
  logger.error('feishu sdk failure', fakeAxiosErr)
  logger.warn({ app_secret: secret, tenant_access_token: 't-abc1234567890' })

  const combined = lines.join('\n')
  assert.ok(lines.length >= 2)
  assert.doesNotMatch(combined, /sec_top_secret_987654321/)
  assert.doesNotMatch(combined, /t-abc1234567890/)
  assert.match(combined, /HTTP 401|ERR_BAD_REQUEST/)
})

test('飞书扫码一键配置：钓鱼链接拦截、pending_confirmation 二次确认（未确认不落盘）与零密钥泄露', async t => {
  // 1) verificationUrl 白名单校验
  assert.ok(validateFeishuVerificationUrl('https://open.feishu.cn/page/launcher?user_code=ABC'))
  assert.ok(validateFeishuVerificationUrl('https://accounts.larksuite.com/oauth/v1/app?code=1'))
  assert.equal(validateFeishuVerificationUrl('http://open.feishu.cn/page/launcher'), null)
  assert.equal(validateFeishuVerificationUrl('https://evil.feishu.cn.attacker.com/page/launcher'), null)
  assert.equal(validateFeishuVerificationUrl('https://user:pass@open.feishu.cn/page/launcher'), null)
  assert.equal(validateFeishuVerificationUrl('https://open.feishu.cn/page/launcher?client_secret=123'), null)

  const store = new Store(':memory:')
  const base = store.baseDir
  writeFileSync(join(base, '.env'), 'FEISHU_APP_ID=\nFEISHU_APP_SECRET=\nBOSS_OPEN_ID=\n')

  let pollCount = 0
  const calls: Array<{ url: string, body: string }> = []
  const setupFetch: typeof fetch = async (input, init) => {
    const url = String(input)
    const body = String(init?.body ?? '')
    calls.push({ url, body })
    if (body.includes('action=begin')) {
      return new Response(JSON.stringify({
        device_code: 'dev_secret_code_should_never_leak',
        user_code: 'KAIRO-8888',
        verification_uri: 'https://open.feishu.cn/page/launcher',
        verification_uri_complete: 'https://open.feishu.cn/page/launcher?user_code=KAIRO-8888',
        expires_in: 600,
        interval: 0.015,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (body.includes('action=poll')) {
      pollCount++
      if (pollCount === 1) return new Response(JSON.stringify({ error: 'authorization_pending' }), { status: 400 })
      if (pollCount === 2) return new Response(JSON.stringify({ error: 'slow_down' }), { status: 400 })
      return new Response(JSON.stringify({
        client_id: 'cli_a1b2c3d4e5f60708',
        client_secret: 'sec_super_secret_should_never_leak',
        user_info: { open_id: 'ou_boss_qr_001' },
      }), { status: 200 })
    }
    return new Response('{}', { status: 404 })
  }

  const feishuPermFetch: typeof fetch = async (input) => {
    const url = String(input)
    if (url.includes('tenant_access_token')) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: 't-token' }), { status: 200 })
    }
    if (url.includes('/application/v6/scopes')) {
      return new Response(JSON.stringify({
        code: 0,
        data: {
          scopes: [
            { scope_name: 'im:message:send_as_bot', grant_status: 1, scope_type: 'tenant' },
            { scope_name: 'im:message.p2p_msg:readonly', grant_status: 1, scope_type: 'tenant' },
          ],
        },
      }), { status: 200 })
    }
    return new Response('{}', { status: 404 })
  }

  let connectedWith: { appId: string, secret: string, domain?: string } | undefined
  const web = await createWebServer({
    store,
    port: 0,
    feishuSetupFetch: setupFetch,
    feishuSetupPollMs: 15,
    feishuFetch: feishuPermFetch,
    transportFactory: (appId, secret, domain): Transport => {
      connectedWith = { appId, secret, domain }
      return {
        start: async () => {},
        sendText: async () => {},
        sendCard: async () => 'msg_mock',
        patchCard: async () => {},
        close: () => {},
      }
    },
  })
  t.after(async () => { await web.close(); store.close() })

  const api = async (path: string, method = 'GET', body?: unknown, expectStatus = 200) => {
    const res = await fetch(web.url + path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : { Origin: web.url },
      body: body ? JSON.stringify(body) : undefined,
    })
    const json = await res.json()
    assert.equal(res.status, expectStatus, JSON.stringify(json))
    return json
  }

  // 权限模板 3 档完整返回
  const tpl = await api('/api/feishu/permissions/template')
  assert.equal(tpl.ok, true)
  assert.equal(tpl.json, FEISHU_PERMISSION_JSON_TEMPLATE)
  assert.ok(tpl.templates.core && tpl.templates.docs && tpl.templates.approval)
  assert.equal(tpl.templates.core.json, FEISHU_PERMISSION_TEMPLATES.core.json)

  const started = await api('/api/feishu/setup/start', 'POST', {})
  assert.equal(started.status, 'waiting')
  assert.ok(started.sessionId)
  assert.match(started.qr, /^data:image\/gif;base64,/)
  assert.equal(started.userCode, 'KAIRO-8888')
  assert.doesNotMatch(JSON.stringify(started), /dev_secret_code_should_never_leak|sec_super_secret/)

  // 轮询到达 pending_confirmation：此时严禁提前落盘或建连（防止 RFC 8628 扫码劫持）
  let pendingSetup: Record<string, unknown> = started
  for (let i = 0; i < 60; i++) {
    pendingSetup = await api('/api/feishu/setup')
    if (pendingSetup.status === 'pending_confirmation' || pendingSetup.status === 'error') break
    await delay(25)
  }
  assert.equal(pendingSetup.status, 'pending_confirmation', JSON.stringify(pendingSetup))
  assert.equal(pendingSetup.appId, 'cli_a1b2c3d4e5f60708')
  assert.equal(pendingSetup.bossOpenId, 'ou_boss_qr_001')
  assert.doesNotMatch(JSON.stringify(pendingSetup), /dev_secret_code_should_never_leak|sec_super_secret/)
  assert.equal(connectedWith, undefined, '未在本机二次确认前绝不能建立连接')
  assert.doesNotMatch(readFileSync(join(base, '.env'), 'utf8'), /cli_a1b2c3d4e5f60708/, '未在本机二次确认前绝不能落盘 .env')

  // 错误 sessionId 必须被拒绝
  await api('/api/feishu/setup/confirm', 'POST', { sessionId: 'wrong-session-id' }, 400)

  // 本机二次确认后才写入 .env 并建连
  const confirmed = await api('/api/feishu/setup/confirm', 'POST', { sessionId: pendingSetup.sessionId })
  assert.equal(confirmed.status, 'connected', JSON.stringify(confirmed))
  assert.doesNotMatch(JSON.stringify(confirmed), /dev_secret_code_should_never_leak|sec_super_secret/)
  assert.deepEqual(connectedWith, {
    appId: 'cli_a1b2c3d4e5f60708',
    secret: 'sec_super_secret_should_never_leak',
    domain: 'feishu',
  })

  const envText = readFileSync(join(base, '.env'), 'utf8')
  assert.match(envText, /FEISHU_APP_ID=cli_a1b2c3d4e5f60708/)
  assert.match(envText, /FEISHU_APP_SECRET=sec_super_secret_should_never_leak/)
  assert.match(envText, /FEISHU_DOMAIN=feishu/)
  assert.match(envText, /BOSS_OPEN_ID=ou_boss_qr_001/)

  const stateRes = await api('/api/state')
  assert.equal(stateRes.feishu.status, 'connected')
  assert.equal(stateRes.config.appId, 'cli_a1b2c3d4e5f60708')
  assert.equal(stateRes.config.feishuDomain, 'feishu')
  assert.equal(stateRes.config.thresholdCny, undefined, '红线金额阈值字段应已彻底移除')
  assert.doesNotMatch(JSON.stringify(stateRes), /sec_super_secret_should_never_leak|dev_secret_code_should_never_leak/)
  assert.ok(pollCount >= 3)
  assert.ok(calls.some(c => c.url === 'https://accounts.feishu.cn/oauth/v1/app/registration'))
})

test('飞书扫码一键配置：Lark 国际版自动切域、取消授权与 configRevision 并发冲突保护', async () => {
  const seenUrls: string[] = []
  let stage = 0
  const setup = new FeishuQuickSetup({
    minPollIntervalMs: 10,
    slowDownStepMs: 20,
    fetchImpl: async (input, init) => {
      seenUrls.push(String(input))
      const body = String(init?.body ?? '')
      if (body.includes('action=begin')) {
        return new Response(JSON.stringify({
          device_code: 'dev_lark',
          verification_uri_complete: 'https://open.feishu.cn/page/launcher?user_code=LARK',
          expires_in: 300,
          interval: 0.01,
        }), { status: 200 })
      }
      stage++
      if (stage === 1) {
        return new Response(JSON.stringify({
          error: 'authorization_pending',
          user_info: { tenant_brand: 'lark' },
        }), { status: 400 })
      }
      return new Response(JSON.stringify({ error: 'access_denied' }), { status: 400 })
    },
    onUpdate: () => {},
    onCommit: async () => ({ status: 'connected', detail: 'ok' }),
  })
  await setup.start('feishu')
  for (let i = 0; i < 40; i++) {
    if (setup.view().status === 'error') break
    await delay(20)
  }
  assert.equal(setup.view().status, 'error')
  assert.match(setup.view().error || '', /取消了授权/)
  assert.ok(seenUrls.includes('https://accounts.larksuite.com/oauth/v1/app/registration'))
  setup.dispose()

  // configRevision 在扫码等待期间变更后，confirm 必须拒绝落盘
  let rev = 1
  const setup2 = new FeishuQuickSetup({
    minPollIntervalMs: 10,
    slowDownStepMs: 20,
    getConfigRevision: () => rev,
    fetchImpl: async (_input, init) => {
      const body = String(init?.body ?? '')
      if (body.includes('action=begin')) {
        return new Response(JSON.stringify({
          device_code: 'dev_rev',
          verification_uri_complete: 'https://open.feishu.cn/page/launcher?user_code=REV',
          expires_in: 300,
          interval: 0.01,
        }), { status: 200 })
      }
      return new Response(JSON.stringify({
        client_id: 'cli_a1b2c3d4e5f60708',
        client_secret: 'sec_valid_secret_value',
        user_info: { open_id: 'ou_boss_rev' },
      }), { status: 200 })
    },
    onUpdate: () => {},
    onCommit: async () => ({ status: 'connected', detail: 'ok' }),
  })
  await setup2.start('feishu')
  for (let i = 0; i < 40; i++) {
    if (setup2.view().status === 'pending_confirmation') break
    await delay(15)
  }
  const sid = setup2.view().sessionId!
  rev = 2 // 模拟用户在扫码期间手动保存了另一份配置
  await assert.rejects(() => setup2.confirm(sid), /配置已变化/)
  setup2.dispose()
})

test('共享严格 YAML 引擎：合法解析、行号语法报错，拒绝未知键/重复键/锚点/别名/标签/合并键/嵌套/多文档/超限', () => {
  const limits = { maxRawBytes: 8 * 1024, maxBodyChars: 2000 }
  const ok = parseStructuredYamlPrompt(DEFAULT_BOSS_COLLABORATION_YAML, limits)
  assert.equal(ok.version, 1)
  assert.match(ok.renderedText, /【角色】/)
  assert.match(ok.renderedText, /【行动边界】/)

  // 语法错误带行号
  assert.throws(() => parseStructuredYamlPrompt('版本: 1\n角色: "未闭合引号\n', limits), err => {
    assert.ok(err instanceof YamlPromptError)
    assert.match(err.message, /第 \d+ 行/)
    return true
  })

  const badCases: Array<[string, string]> = [
    ['未知键', '版本: 1\n角色: 助手\n非法键: 123\n'],
    ['重复键', '版本: 1\n角色: A\n角色: B\n'],
    ['锚点与别名', '版本: 1\n角色: &a 助手\n判断: *a\n'],
    ['自定义标签', '版本: 1\n角色: !custom 助手\n'],
    ['合并键', '版本: 1\n<<: 1\n角色: 助手\n'],
    ['嵌套对象', '版本: 1\n角色:\n  子项: 不允许\n'],
    ['数组值', '版本: 1\n角色:\n  - 不允许\n'],
    ['多文档', '版本: 1\n角色: A\n---\n版本: 1\n角色: B\n'],
    ['缺少版本', '角色: 助手\n'],
    ['错误版本', '版本: 2\n角色: 助手\n'],
    ['全空字段', '版本: 1\n补充偏好: ""\n'],
    ['超长字节', `版本: 1\n角色: ${'测'.repeat(4000)}\n`],
  ]
  for (const [label, sample] of badCases) {
    assert.throws(
      () => parseStructuredYamlPrompt(sample, limits),
      YamlPromptError,
      `应拒绝：${label}`,
    )
  }
})

test('私人秘书默认 YAML：首次启动自动生成、旧 .md 无损迁移且保留原件、损坏 YAML 回退不覆盖、API 校验 400/409/reset', async t => {
  // 1) 新安装首次启动自动落盘 config/staff-secretary.yaml
  const store1 = new Store(':memory:')
  const web = await createWebServer({ store: store1, port: 0 })
  t.after(async () => { await web.close(); store1.close() })

  const yamlPath1 = staffSecretaryPromptPath(store1.baseDir)
  assert.equal(existsSync(yamlPath1), true, '新安装首次启动必须自动创建 config/staff-secretary.yaml')
  assert.equal(readFileSync(yamlPath1, 'utf8').trim(), DEFAULT_STAFF_SECRETARY_YAML.trim())

  const reqApi = async (path: string, method = 'GET', body?: unknown) => {
    const res = await fetch(web.url + path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : { Origin: web.url },
      body: body ? JSON.stringify(body) : undefined,
    })
    return { status: res.status, json: await res.json() }
  }

  const get1 = await reqApi('/api/staff/secretary-prompt')
  assert.equal(get1.status, 200)
  assert.equal(get1.json.format, 'yaml')
  assert.equal(get1.json.isCustom, false)
  assert.ok(get1.json.revision)

  // 非法 YAML 返回 400
  const badPut = await reqApi('/api/staff/secretary-prompt', 'PUT', {
    prompt: '版本: 1\n非法字段: test\n',
    expectedRevision: get1.json.revision,
  })
  assert.equal(badPut.status, 400)
  assert.match(badPut.json.error, /不支持的字段/)

  // 合法更新成功，随后使用旧 revision 提交必须返回 409
  const customYaml = DEFAULT_STAFF_SECRETARY_YAML.replace('补充偏好: ""', '补充偏好: 优先问清交期。')
  const okPut = await reqApi('/api/staff/secretary-prompt', 'PUT', {
    prompt: customYaml,
    expectedRevision: get1.json.revision,
  })
  assert.equal(okPut.status, 200)
  assert.equal(okPut.json.isCustom, true)
  assert.notEqual(okPut.json.revision, get1.json.revision)

  const stalePut = await reqApi('/api/staff/secretary-prompt', 'PUT', {
    prompt: customYaml,
    expectedRevision: get1.json.revision,
  })
  assert.equal(stalePut.status, 409)

  // 显式 reset 恢复默认
  const resetPut = await reqApi('/api/staff/secretary-prompt', 'PUT', { reset: true })
  assert.equal(resetPut.status, 200)
  assert.equal(resetPut.json.isCustom, false)

  // 2) 旧 config/staff-secretary.md 无损迁移且保留原件
  const store2 = new Store(':memory:')
  t.after(() => store2.close())
  const mdPath = legacyStaffSecretaryMarkdownPath(store2.baseDir)
  mkdirSync(join(store2.baseDir, 'config'), { recursive: true })
  writeFileSync(mdPath, '# 旧版自定义秘书\n请先问明采购预算和交期。', 'utf8')
  const migrated = ensureDefaultStaffSecretaryYaml(store2.baseDir)
  assert.equal(migrated.created, true)
  assert.equal(migrated.migratedFromMd, true)
  assert.equal(existsSync(mdPath), true, '迁移后必须保留原 .md 文件')
  const loaded2 = loadStaffSecretaryPrompt(store2.baseDir)
  assert.equal(loaded2.isCustom, true)
  assert.match(loaded2.renderedPrompt, /请先问明采购预算和交期/)

  // 3) 损坏的 .yaml 安全回退默认且不覆盖磁盘原件
  const brokenContent = '版本: 1\n角色: "损坏未闭合\n'
  writeFileSync(staffSecretaryPromptPath(store2.baseDir), brokenContent, 'utf8')
  const fallback = loadStaffSecretaryPrompt(store2.baseDir)
  assert.equal(fallback.isCustom, false)
  assert.ok(fallback.warning, '损坏 YAML 必须向前端返回警告')
  assert.equal(readFileSync(staffSecretaryPromptPath(store2.baseDir), 'utf8'), brokenContent, '严禁自动覆盖损坏原件')
})

test('老板基础协同 YAML 技能：默认开启、409 冲突保护、优先预加载不被挤出、切开关失效会话、严格隔离非老板场景', async t => {
  const store = new Store(':memory:')
  const base = store.baseDir
  const skillsDir = join(base, 'skills')
  mkdirSync(skillsDir, { recursive: true })
  // 添加一个 >18KB 的超大自定义技能，验证老板基础协同优先预加载不会被挤出
  for (let i = 0; i < 4; i++) {
    const dir = join(skillsDir, `heavy-skill-${i}`)
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'SKILL.md'),
      `---\nname: heavy-${i}\ndescription: heavy skill ${i}\n---\n${'普通扩展说明内容。'.repeat(700)}\n`,
      'utf8',
    )
  }

  const catalog = new ExtensionCatalog(store, { codex: base, skills: [skillsDir] }, { defaultBossCollaboration: true })
  const host = new ExtensionHost(catalog, () => {}, () => 'boss')
  t.after(() => store.close())

  // 启用全部自定义大技能
  for (const entry of catalog.view('boss').entries) {
    catalog.toggle('boss', entry.id, true)
  }

  const collab = catalog.getBossCollaboration('boss')
  assert.equal(collab.id, BOSS_COLLABORATION_ID)
  assert.equal(collab.name, BOSS_COLLABORATION_NAME)
  assert.equal(collab.enabled, true)
  assert.equal(collab.customized, false)

  // 修改 YAML + 校验 expectedOwner / expectedRevision 409 保护
  const customYaml = DEFAULT_BOSS_COLLABORATION_YAML.replace('补充偏好: ""', '补充偏好: BOSS_YAML_MARKER_7788')
  const updated = catalog.updateBossCollaboration('boss', customYaml, {
    expectedOwner: 'boss',
    expectedRevision: collab.revision,
  })
  assert.equal(updated.customized, true)

  assert.throws(
    () => catalog.updateBossCollaboration('boss', customYaml, { expectedOwner: 'other-boss' }),
    err => (err as { status?: number }).status === 409,
  )
  assert.throws(
    () => catalog.updateBossCollaboration('boss', customYaml, { expectedRevision: collab.revision }),
    err => (err as { status?: number }).status === 409,
  )

  const seenReqs: AgentTurnRequest[] = []
  const runner = {
    async run(r: AgentTurnRequest) {
      seenReqs.push(r)
      return { ok: true, text: r.prompt }
    },
  }
  const conv = store.createConversation('boss', 'default', '协同测试')
  const req: AgentTurnRequest = {
    cwd: '.',
    prompt: '帮我权衡这两个方案',
    contextData: { question: '帮我权衡这两个方案' },
    access: 'read',
    resumeSessionId: 'prev-session-1',
  }

  // 1) 桌面与飞书老板私聊均优先注入老板基础协同（不被 4 个大技能挤出）
  const desktopRes = await host.run('boss', conv, req, runner)
  assert.match(desktopRes.text, /BOSS_YAML_MARKER_7788/)
  const feishuRes = await host.run('boss', undefined, { ...req, bossChannel: 'feishu' }, runner)
  assert.match(feishuRes.text, /BOSS_YAML_MARKER_7788/)

  // 2) 严格隔离：员工（无 channel/conv）、群聊/访谈（skipExtensions）、定时（priority: 'schedule'）
  assert.equal((await host.run('boss', undefined, req, runner)).text, '帮我权衡这两个方案')
  assert.equal((await host.run('boss', conv, { ...req, skipExtensions: true }, runner)).text, '帮我权衡这两个方案')
  assert.equal((await host.run('boss', conv, { ...req, priority: 'schedule' }, runner)).text, '帮我权衡这两个方案')

  // 3) 关闭老板基础协同后：不仅不再注入，而且自动清除本轮 resumeSessionId 防止旧会话残留指令（P2-03）
  catalog.toggleBossCollaboration('boss', false)
  seenReqs.length = 0
  const afterToggle = await host.run('boss', conv, req, runner)
  assert.doesNotMatch(afterToggle.text, /BOSS_YAML_MARKER_7788/)
  assert.equal(seenReqs[0].resumeSessionId, undefined, '技能状态变化后必须失效旧 resumeSessionId')

  // Web API 端到端检验
  const web = await createWebServer({ store, port: 0 })
  t.after(() => web.close())
  const res = await fetch(web.url + '/api/extensions/boss-collaboration')
  const dto = await res.json()
  assert.equal(res.status, 200)
  assert.equal(dto.id, BOSS_COLLABORATION_ID)
})

test('纯起草不触发真派活，移除红线后四条确定性底线（P0-A/B/C/D）完整生效', () => {
  // 纯起草/改写/模拟请求不得命中派活通道
  assert.equal(mightBeBossDispatchRequest('帮我写一段发给张三的话，让他今天安排打款'), false)
  assert.equal(mightBeBossDispatchRequest('草拟一个通知发给小王，说明天提交报价单'), false)
  assert.equal(mightBeBossDispatchRequest('帮我润色这段给财务的催款文案'), false)
  assert.equal(mightBeBossDispatchRequest('让小王今天把报价单发我'), true)

  // P0-A/B：移除金额阈值后，100000 元普通汇总不触发高敏拦截；1 元真实付款必须禁自动
  assert.equal(checkAutoForbidden('本月总回款 100000 元，已完成月度数据汇总归档').forbidden, false)
  assert.equal(checkAutoForbidden('申请报销打款 1 元，请确认').forbidden, true)

  // P0-C：付款授权严格区分「同意采购」与明确付款放行
  assert.equal(hasExplicitPaymentAuthorization('同意采购'), false)
  assert.equal(hasExplicitPaymentAuthorization('方案不错，按这个办'), false)
  assert.equal(hasExplicitPaymentAuthorization('批准付款，先付定金 2000 元'), true)
  assert.equal(extractAuthorizedAmountCny('先付定金 2000 元'), 2000)
  assert.equal(hasExplicitPaymentNegation('先别打款，等合同盖章后再说'), true)

  // P0-D：真紧急安全/停服直通，演练与已解除不误报
  assert.equal(isUrgentIncident('仓库突然着火了，现场正在撤离'), true)
  assert.equal(isUrgentIncident('生产环境停服崩溃，客户无法下单'), true)
  assert.equal(isUrgentIncident('今天下午的消防演练顺利结束'), false)
  assert.equal(isUrgentIncident('上次停服问题已恢复解决，特此归档'), false)
})
