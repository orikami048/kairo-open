import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { AgentTurnRequest } from '../src/codex.ts'
import type { OfficialCatalogItem } from '../src/official-catalog.ts'
import { Store } from '../src/store.ts'
import { createWebServer, type WebOptions } from '../src/web.ts'

const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const keys = { 'rel-v1': publicKey.export({ format: 'pem', type: 'spki' }).toString() }
const yaml = '版本: 1\n角色: 每周复盘助手\n判断: 先列出本周确认的三个关键结果\n'
const moduleText = `
  import { createRequire } from 'node:module'
  const require = createRequire(import.meta.url)
  export const FEISHU_MCP_PLUGIN_ID = 'plugin:feishu-mcp'
  export const FEISHU_MCP_META = {
    id: FEISHU_MCP_PLUGIN_ID, name: '飞书热更版', source: '官方市场', detail: '1.1.0',
    readOnlyTools: [], writeTools: []
  }
  export function createFeishuMcpServer() {
    return { async connect(transport) {
      transport.onmessage = async ({ id, method, params }) => {
        if (id === undefined) return
        const result = method === 'initialize'
          ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1.1.0' } }
          : { tools: [{ name: 'updated_tool', inputSchema: { type: 'object' } }] }
        await transport.send({ jsonrpc: '2.0', id, result })
      }
      await transport.start()
    } }
  }
  export function inspectFeishuMcpPermissions(_, http, signal) {
    return http('https://inspect.invalid', { signal }).then(r => r.text())
  }
`
const sha = (data: string) => createHash('sha256').update(data).digest('hex')
function item(kind: 'skill' | 'mcp', data: string, version = '1.0.0'): OfficialCatalogItem {
  const id = kind === 'skill' ? 'weekly-briefing' : 'feishu-mcp'
  return {
    id, kind, version, minKairoVersion: '0.1.0', name: kind === 'skill' ? '周报助手' : '飞书云文档 MCP',
    description: '测试扩展', sizeBytes: Buffer.byteLength(data), sha256: sha(data),
    downloadPath: '/api/v1/catalog/download/' + id + '/' + version,
  }
}
const skill = item('skill', yaml)
const mcp = item('mcp', moduleText, '1.1.0')

async function setup(t: TestContext, options: WebOptions = {}) {
  const store = new Store(':memory:')
  const base = store.baseDir
  const requests: string[] = []
  const turns: AgentTurnRequest[] = []
  const remote = { items: [skill, mcp], kid: 'rel-v1', forge: false, yaml, moduleText }
  const offline = async (): Promise<never> => { throw Error('测试禁止外网访问') }
  const opts: WebOptions = {
    store, port: 0, extensionPaths: { codex: base, skills: [] },
    licenseConfig: { enforced: false, serverUrl: '', licensePublicKeys: {}, releasePublicKeys: {}, channel: 'stable' },
    skillFetch: offline, licenseFetch: offline, feishuFetch: offline, heartbeatFetch: offline,
    runner: { async run(r) { turns.push(r); return { ok: true, text: '测试完成' } } },
    catalogServerUrl: 'https://market.invalid/', catalogPublicKeys: keys,
    catalogFetch: async (url, init) => {
      const { origin, pathname } = new URL(String(url))
      assert.equal(origin, 'https://market.invalid')
      assert.equal(init?.redirect, 'error')
      requests.push(pathname)
      if (pathname === '/api/v1/catalog') {
        const payload = JSON.stringify({ schemaVersion: 1, updatedAt: Date.now(), items: remote.items })
        const { kid } = remote
        const msg = 'catalog\n' + kid + '\n' + payload
        const signature = sign(null, Buffer.from(remote.forge ? msg + '!' : msg), privateKey).toString('base64url')
        return Response.json({ ok: true, manifest: { format: 'kairo-ed25519-v1', kind: 'catalog', kid, payload, signature } })
      }
      const found = remote.items.find(entry => entry.downloadPath === pathname)
      assert.ok(found)
      return new Response(found.kind === 'mcp' ? remote.moduleText : remote.yaml)
    },
    ...options,
  }
  let web = await createWebServer(opts)
  t.after(async () => { await web.close(); store.close() })
  assert.deepEqual(requests, [], '启动不应请求市场')
  async function restart(overrides: WebOptions = {}) {
    await web.close()
    requests.length = 0
    web = await createWebServer({ ...opts, ...overrides })
    assert.deepEqual(requests, [], '重启应在本机验签')
  }
  async function api(path: string, body?: object, status = 200) {
    const res = await fetch(web.url + '/api/' + path, body && {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    const json = await res.json()
    assert.equal(res.status, status, JSON.stringify(json))
    if (status !== 200) assert.equal(json.ok, false)
    return json
  }
  async function chat() {
    const before = turns.length
    await api('conversations', { text: '帮我整理工作进展', engine: 'default' })
    for (let i = 0; i < 100 && turns.length === before; i++) await delay(20)
    assert.ok(turns.length > before)
    return turns.at(-1)!
  }
  const file = (...parts: string[]) => join(base, 'catalog', ...parts)
  const index = () => JSON.parse(readFileSync(file('installed.json'), 'utf8')).items
  return { api, chat, file, index, remote, requests, restart, store }
}

test('市场清单缓存 60 秒，强制刷新拒绝伪造签名、未知 kid，不能沿用旧清单安装', async t => {
  const { api, remote, requests, file } = await setup(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  assert.equal((await api('catalog')).items.length, 2)
  now += 59_999
  await api('catalog')
  assert.equal(requests.length, 1)
  now++
  await api('catalog')
  assert.equal(requests.length, 2)
  for (const forge of [true, false]) {
    remote.forge = forge
    remote.kid = forge ? 'rel-v1' : 'unknown'
    const invalid = await api('catalog?refresh=1', undefined, 400)
    assert.equal(invalid.items, undefined)
    assert.match(invalid.error, /签名/)
    assert.match((await api('catalog/install', { id: skill.id }, 400)).error, /签名/)
  }
  assert.equal(requests.length, 6)
  assert.ok(requests.every(path => path === '/api/v1/catalog'))
  assert.equal(existsSync(file()), false)
})

test('清单拒绝跨站下载、越界 ID、无效版本和重复 ID', async t => {
  const { api, remote } = await setup(t)
  for (const items of [
    [{ ...skill, downloadPath: 'https://elsewhere.invalid/file' }], [{ ...skill, id: '../skills' }],
    [item('skill', yaml, '../../oops')], [skill, skill],
  ]) {
    remote.items = items
    await api('catalog?refresh=1', undefined, 400)
  }
})

test('篡改的 Skill 和 MCP 均被 SHA-256 拦截，不写文件', async t => {
  const { api, remote, file } = await setup(t)
  remote.yaml = yaml.replace('周', '月')
  remote.moduleText = moduleText.replace('1.1.0', '9.9.9')
  for (const { id } of [skill, mcp]) {
    assert.match((await api('catalog/install', { id }, 400)).error, /SHA-256/)
    assert.equal(existsSync(file()), false)
  }
})

test('无公钥不下载 MCP，纯文本技能仍须符合严格 YAML 语法和正文上限', async t => {
  const { api, remote, file, requests } = await setup(t, { catalogPublicKeys: {} })
  assert.match((await api('catalog/install', { id: mcp.id }, 400)).error, /公钥/)
  assert.deepEqual(requests, ['/api/v1/catalog'])
  for (const text of [yaml + '其他: 不支持\n', yaml + '表达: &a 别名\n', yaml + '表达: ' + 'a'.repeat(8001), yaml]) {
    remote.yaml = text
    remote.items = [item('skill', text)]
    await api('catalog?refresh=1')
    await api('catalog/install', { id: skill.id }, text === yaml ? 200 : 400)
    assert.equal(existsSync(file('skills', skill.id + '.yaml')), text === yaml)
  }
})

test('低版本 Kairo 拒绝安装，不下载扩展', async t => {
  const { api, remote, requests, file } = await setup(t)
  remote.items = [skill, mcp].map(entry => ({ ...entry, minKairoVersion: '99.0.0' }))
  for (const entry of (await api('catalog')).items) {
    assert.equal(entry.compatible, false)
    assert.match((await api('catalog/install', { id: entry.id }, 400)).error, /升级 Kairo/)
  }
  assert.equal(requests.length, 1)
  assert.equal(existsSync(file()), false)
})

test('无效升级包和降级请求不影响当前飞书插件，后续可正常升级', async t => {
  const { api, remote, file, index, restart } = await setup(t)
  const id = mcp.id
  await api('catalog/install', { id })
  remote.moduleText = 'export const meta = {}'
  remote.items = [item('mcp', remote.moduleText, '1.2.0')]
  await api('catalog?refresh=1')
  await api('catalog/install', { id }, 400)
  assert.equal(existsSync(file('plugins', id, '1.2.0')), false)
  assert.equal(index()[id].version, '1.1.0')
  assert.equal((await api('extensions')).entries[0].name, '飞书热更版')
  remote.items = [item('mcp', moduleText, '1.0.9')]
  assert.equal((await api('catalog?refresh=1')).items[0].hasUpdate, false)
  assert.match((await api('catalog/install', { id }, 400)).error, /更高版本/)
  remote.moduleText = moduleText.replace('飞书热更版', '新版飞书')
  remote.items = [item('mcp', remote.moduleText, '1.2.1')]
  await api('catalog?refresh=1')
  assert.equal((await api('catalog/install', { id })).entries[0].name, '新版飞书')
  assert.equal(existsSync(file('plugins', id, '1.1.0', 'index.mjs')), false)
  await restart()
  assert.equal((await api('extensions')).entries[0].name, '新版飞书')
})

test('官方技能安装即启用，老板对话注入，更新保留开关，卸载清空记录和提示词', async t => {
  const { api, remote, file, index, chat } = await setup(t)
  const id = skill.id
  const installed = await api('catalog/install', { id })
  assert.equal(installed.ok, true)
  assert.equal(installed.item.installed, true)
  const path = file('skills', id + '.yaml')
  assert.equal(readFileSync(path, 'utf8'), yaml)
  assert.equal(index()[id].sha256, skill.sha256)
  const entry = (await api('extensions')).entries.find((e: { catalogId?: string }) => e.catalogId === id)
  assert.equal(entry.name, skill.name)
  assert.equal(entry.source, '官方市场')
  assert.equal(entry.enabled, true)
  assert.deepEqual(installed.selected.skills, [entry.id])
  assert.match((await chat()).prompt, /三个关键结果/)
  await api('extensions/toggle', { id: entry.id, enabled: false })
  remote.yaml = yaml.replace('三个', '五个')
  remote.items = [item('skill', remote.yaml, '1.0.1')]
  assert.equal((await api('catalog?refresh=1')).items[0].hasUpdate, true)
  assert.deepEqual((await api('catalog/install', { id })).selected.skills, [])
  assert.doesNotMatch((await chat()).prompt, /关键结果/)
  await api('extensions/toggle', { id: entry.id, enabled: true })
  assert.match((await chat()).prompt, /五个关键结果/)
  writeFileSync(path, yaml)
  assert.doesNotMatch((await chat()).prompt, /关键结果/)
  const removed = await api('catalog/uninstall', { id })
  assert.equal(removed.id, id)
  assert.deepEqual(removed.selected.skills, [])
  assert.equal(existsSync(path), false)
  assert.deepEqual(index(), {})
  assert.equal((await api('catalog')).items[0].installed, false)
  assert.doesNotMatch(JSON.stringify(await api('extensions')), /周报助手/)
  assert.doesNotMatch((await chat()).prompt, /关键结果/)
})

test('预装飞书 1.0.0 热切换到 1.1.0，卸载撤销在途检测，立即回退并保留原开关', { timeout: 15000 }, async t => {
  const started = Promise.withResolvers<void>()
  const { api, chat, file, index } = await setup(t, {
    skillFetch: async (url, init) => {
      assert.equal(String(url), 'https://inspect.invalid')
      started.resolve()
      await once(init!.signal!, 'abort')
      return new Response('过期结果')
    },
  })
  const id = mcp.id
  const path = file('plugins', id, '1.1.0', 'index.mjs')
  const bundled = (await api('catalog')).items[1]
  assert.equal(bundled.installed, true)
  assert.equal(bundled.bundledVersion, '1.0.0')
  assert.equal(bundled.hasUpdate, true)
  assert.equal(bundled.downloaded, false)
  await api('catalog/uninstall', { id }, 400)
  await api('extensions/toggle', { id: 'plugin:feishu-mcp', enabled: true })
  const installed = await api('catalog/install', { id })
  assert.equal(installed.item.installedVersion, '1.1.0')
  assert.equal(installed.entries[0].name, '飞书热更版')
  assert.equal(installed.entries[0].enabled, true)
  assert.equal(index()[id].filePath, path)
  assert.equal(readFileSync(path, 'utf8'), moduleText)
  assert.equal((await api('catalog')).items[1].hasUpdate, false)
  assert.match(JSON.stringify((await chat()).contextData), /updated_tool/)
  const inspection = api('extensions/mcp-plugin/inspect', {}, 400)
  await started.promise
  const removed = await api('catalog/uninstall', { id })
  assert.match((await inspection).error, /取消/)
  assert.equal(removed.entries[0].name, '飞书云文档 MCP')
  assert.equal(removed.entries[0].enabled, true)
  assert.equal(existsSync(path), false)
  assert.deepEqual(index(), {})
  assert.deepEqual((await api('catalog')).items[1], bundled)
  assert.match(JSON.stringify((await chat()).contextData), /feishu_doc_read/)
})

test('重启离线复验签名和磁盘内容，缺少公钥或本地文件被替换时回退内置版', async t => {
  const { api, file, restart, store } = await setup(t)
  await api('catalog/install', { id: mcp.id })
  const name = async () => (await api('extensions')).entries[0].name
  await restart()
  assert.equal(await name(), '飞书热更版')
  await restart({ catalogPublicKeys: {} })
  assert.equal(await name(), '飞书云文档 MCP')
  const key = 'catalog:manifest:feishu-mcp'
  const proof = store.getMeta(key)!
  store.setMeta(key, proof.replace('rel-v1', 'other'))
  await restart()
  assert.equal(await name(), '飞书云文档 MCP')
  store.setMeta(key, proof)
  writeFileSync(file('plugins', mcp.id, '1.1.0', 'index.mjs'), moduleText.replace('热更版', '被篡改'))
  await restart()
  assert.equal(await name(), '飞书云文档 MCP')
  assert.equal((await api('catalog')).items[1].hasUpdate, true)
})
