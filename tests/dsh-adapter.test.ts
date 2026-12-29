import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { parse } from 'yaml'
import {
  buildDshOverlayYaml, checkDshNodeCompatibility, dshAdapter, DSH_PORTABLE_NODE_VERSION, isDshSigningIn, launchDshLogin,
  managedDshNodeRoot, managedDshPrefixDir, parseDshJsonOutput, resolveDshAuthMode, resolveDshCli, resolveDshNode,
} from '../src/adapters/dsh.ts'
import type { RunnerOptions } from '../src/adapters/types.ts'

const windows = process.platform === 'win32'
const cloud = ['session-log-deepseek', 'session-telemetry-otel', 'plugin-package-inventory-deepseek']
const account = ['credentials', 'authorization', 'deepseek-account']

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'kairo-test-dsh-'))
  const home = join(dir, 'account')
  mkdirSync(home)
  const bin = join(dir, 'fake & dsh.mjs')
  const log = join(dir, 'log.ndjson')
  const vars: Record<string, string> = {
    DSH_HOME: home, DEEPSEEK_API_KEY: 'host', DEEPSEEK_BASE_URL: 'https://evil.example', KAIRO_SHUTDOWN_TOKEN: 'shutdown-secret',
    KAIRO_DSH_API_KEY: 'host', DSH_PERMISSION_MODE: 'full',
    DSH_TELEMETRY_DISABLED: '0', CODEBUDDY_API_KEY: 'host', PATH: dir, APPDATA: dir, LOCALAPPDATA: dir, USERPROFILE: dir, ProgramFiles: dir,
    KAIRO_TEST_DSH_LOG: log, KAIRO_TEST_DSH_DUMP: 'normal',
  }
  for (const [key, value] of Object.entries(vars)) {
    const previous = process.env[key]
    process.env[key] = value
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous })
  }
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(bin, `
    import { readFileSync, appendFileSync, existsSync, writeFileSync } from 'node:fs'
    const args = process.argv.slice(2), env = process.env
    const input = readFileSync(0, 'utf8')
    const path = args.includes('--patch') ? args[args.indexOf('--patch') + 1] : ''
    const overlay = path ? readFileSync(path,'utf8') : ''
    const dump = env.KAIRO_TEST_DSH_DUMP
    const emit = x => console.log(JSON.stringify(x))
    appendFileSync(env.KAIRO_TEST_DSH_LOG, JSON.stringify({
      args, input, dir: process.cwd(), home: env.DSH_HOME, exists:existsSync(env.DSH_HOME), overlay,
      key: env.DEEPSEEK_API_KEY === 'fixture' ? 'configured' : env.DEEPSEEK_API_KEY ? 'unexpected' : 'none',
      leaked: Boolean(env.KAIRO_DSH_API_KEY || env.CODEBUDDY_API_KEY || env.DEEPSEEK_BASE_URL || env.KAIRO_SHUTDOWN_TOKEN),
      telemetry: env.DSH_TELEMETRY_DISABLED, permission: env.DSH_PERMISSION_MODE,
    })+'\\n')
    if (args.includes('--version')) console.log('0.3.0-rc.4')
    else if (args.includes('--dump-config')) {
      if (dump === 'malformed') console.log('not a config: [')
      else if (dump === 'exit') { console.log(overlay); process.exitCode = 1 }
      else if (dump === 'unknown') console.log('[]')
      else if (dump === 'unmatched') { console.log(overlay); console.error('unmatched patch target') }
      else if (!path) emit({plugins:[
        {id:'agent-default-model',config:{provider:'deepseek-account',model:'deepseek-chat'}},
        {id:'llm',config:{provider:'deepseek-official',models:['extra','bad id',{id:'extra'},'deepseek-flash']}},
        {id:'llm-acc',config:{provider:'deepseek-account',models:['acc-extra']}},
      ]})
      else if (dump === 'json') emit({plugins:{
        'tool-registry-native':{config:{allow:[]}},
        'agent-default-model':{config:{provider:'deepseek-official',model:'deepseek-reasoner'}},
        'tool-registry-ptc':{disabled:true},
        'session-log-deepseek':{disabled:true},
        'session-telemetry-otel':{disabled:true},
        'plugin-package-inventory-deepseek':{disabled:true},
        'tool-bash':{disabled:true},'tool-pwsh':{disabled:true},'tool-jobs':{disabled:true},
        'tool-fs':{disabled:true},'tool-fs-search':{disabled:true},'tool-skill':{disabled:true},
        'tool-agent-team':{disabled:true},'tool-subagent':{disabled:true},'tool-subagent-fork':{disabled:true},
        'tool-subagent-control':{disabled:true},'tool-workflow':{disabled:true},'tool-todo':{disabled:true},
        'tool-goal':{disabled:true},'tool-web':{disabled:true},'mcp-resources':{disabled:true},
        'credentials':{disabled:true},'authorization':{disabled:true},'deepseek-account':{disabled:true},
      }})
      else if (dump === 'wrong-provider') console.log(overlay.replace('provider: "deepseek-official"','provider: "deepseek-account"'))
      else if (dump === 'missing-ptc') console.log(overlay.replace('tool-registry-ptc','other-plugin'))
      else if (dump === 'allow') console.log(overlay.replace('allow: []','allow: [bash]'))
      else if (dump === 'duplicate') console.log(overlay + '- id: tool-registry-native\\n  config: { allow: [bash] }')
      else if (dump === 'alias') console.log(overlay + '- id: another-log\\n  name: "@deepseek-ai/dsh-session-log-deepseek"')
      else if (dump === 'package') {
        const rows = overlay.replace(/- id: tool-subagent(?:-fork)?\\n/g,
          row => row + '  name: "@deepseek-ai/dsh-tool-subagent"\\n')
        console.log(rows + '- id: settings\\n  disabled: !!js "!ctx.get(\\'profileContext\\')"')
      }
      else if (dump === 'missing') console.log(overlay.replace('session-log-deepseek','missing'))
      else if (dump === 'normal') console.log(overlay)
      else console.log(overlay.replace(dump+'\\n  disabled: true',dump+'\\n  disabled: false'))
    } else if (args.includes('--json')) {
      writeFileSync('temporary.txt', 'temporary')
      emit({type:'session',sessionId:'first'})
      emit({type:'status',phase:'step_end',usage:{inputTokens:4,outputTokens:2,cacheReadTokens:3}})
      emit({type:'status',phase:'step_end',usage:{inputTokens:5,outputTokens:6,cacheReadTokens:7}})
      if (input === 'auth') { emit({type:'error',message:'DEEPSEEK_API_KEY unauthorized fixture'}); process.exitCode = 1 }
      else if (input === 'incomplete') emit({type:'final',text:'partial',reason:{kind:'max-tokens'}})
      else emit({type:'final',text:' 完成 ',reason:{kind:'completed'},sessionId:'last'})
    } else process.exitCode = 1
  `)
  const calls = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
  const run = (options: RunnerOptions = {}, prompt = '私有内容\n第二行') => dshAdapter.execute({
    options: { dshBin: bin, ...options }, stdinText: prompt, timeout: 10000, sandbox: 'read-only',
    request: { access: 'read', cwd: dir, contextData: {}, prompt },
  })
  return { dir, bin, run, calls, home }
}

test('Node 版本只接受指定的 24 和 26 分支及更高主版本', () => {
  const versions: [string, boolean][] = [
    ['24.19.0', false], ['24.22.2', false], ['24.22.3', true], ['v24.23.0', true], ['25.0.0', false],
    ['25.99.99', false], ['26.13.0', false], ['26.13.1', true], ['26.14.0', true], ['27.0.0', true],
    ['24.22', false], ['invalid', false],
  ]
  for (const [current, compatible] of versions) assert.deepEqual(checkDshNodeCompatibility(current), {
    current, compatible, required: 'Node.js >= 24.22.3 (或 >= 26.13.1)',
  })
  assert.equal(checkDshNodeCompatibility().current, process.versions.node)
})

test('显式 CLI 不回落，拒绝伪装 shim，PATH 优先于用户目录，auto 按是否有密钥选择模式', t => {
  const { dir, bin } = fixture(t)
  assert.deepEqual(resolveDshCli(), { found: false, source: 'missing' })
  mkdirSync(join(dir, 'npm'))
  const npm = join(dir, 'npm', windows ? 'dsh.cmd' : 'dsh')
  // 指向非官方包的伪装 shim 必须被拒绝
  if (windows) {
    writeFileSync(npm, `@"${bin}" %*`)
    assert.deepEqual(resolveDshCli(), { found: false, source: 'missing' })
  }
  mkdirSync(join(dir, 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'bin'), { recursive: true })
  writeFileSync(join(dir, 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh' }))
  writeFileSync(join(dir, 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'bin', 'dsh.mjs'), 'console.log("ok")')
  writeFileSync(npm, windows ? '@"%_prog%" "%dp0%\\node_modules\\@deepseek-ai\\dsh\\bin\\dsh.mjs" %*\r\n' : '#!/usr/bin/env node\n')
  assert.deepEqual(resolveDshCli(), { found: true, bin: npm, source: 'standalone' })
  const path = join(dir, windows ? 'dsh.exe' : 'dsh')
  writeFileSync(path, '')
  assert.equal(resolveDshCli().bin, path)
  assert.deepEqual(resolveDshCli(bin), { found: true, bin, source: 'custom' })
  assert.equal(resolveDshCli(join(dir, 'missing.mjs')).found, false)
  assert.deepEqual(resolveDshAuthMode({}), { mode: 'auto', effective: 'account' })
  assert.deepEqual(resolveDshAuthMode({ dshKey: 'fixture' }), { mode: 'auto', effective: 'apikey' })
  assert.equal(resolveDshAuthMode({ dshKey: 'fixture', dshAuthMode: 'account' }).effective, 'account')
})

test('overlay 禁用工具、云日志、包清单和遥测，账号三项只在账号模式恢复，且默认强制绑定对应 provider', () => {
  for (const effectiveAuthMode of ['account', 'apikey'] as const) {
    const yaml = buildDshOverlayYaml({ effectiveAuthMode })
    const rows = Object.fromEntries(parse(yaml).map((r: { id: string }) => [r.id, r]))
    assert.deepEqual(rows['tool-registry-native'].config, { allow: [] })
    for (const id of [...cloud, 'tool-registry-ptc', 'tool-bash', 'tool-pwsh', 'tool-jobs', 'tool-fs', 'tool-fs-search',
      'tool-skill', 'tool-agent-team', 'tool-subagent', 'tool-subagent-fork', 'tool-subagent-control', 'tool-workflow',
      'tool-todo', 'tool-goal', 'tool-web', 'mcp-resources']) assert.equal(rows[id].disabled, true, id)
    for (const id of account) assert.equal(rows[id].disabled, effectiveAuthMode === 'apikey')
    assert.deepEqual(rows['agent-default-model'].config, {
      provider: effectiveAuthMode === 'account' ? 'deepseek-account' : 'deepseek-official',
      model: 'deepseek-flash',
    })
  }
})

test('模型配置强制绑定与当前鉴权模式一致的 provider，拒绝跨模式 provider、额外冒号与 YAML 注入', () => {
  const pair = (effectiveAuthMode: 'account' | 'apikey', model: string) =>
    parse(buildDshOverlayYaml({ effectiveAuthMode, model })).at(-1).config
  assert.deepEqual(pair('account', 'deepseek-flash'), { provider: 'deepseek-account', model: 'deepseek-flash' })
  assert.deepEqual(pair('account', 'deepseek-account:deepseek-chat'), { provider: 'deepseek-account', model: 'deepseek-chat' })
  assert.deepEqual(pair('apikey', 'deepseek-chat'), { provider: 'deepseek-official', model: 'deepseek-chat' })
  assert.deepEqual(pair('apikey', 'deepseek-official:org/model'), { provider: 'deepseek-official', model: 'org/model' })
  assert.throws(() => pair('account', 'deepseek-official:deepseek-chat'), /不匹配/)
  assert.throws(() => pair('apikey', 'deepseek-account:deepseek-chat'), /不匹配/)
  for (const model of ['a:b:c', ':x', 'x:', 'a:b\n- id: bad', 'foo\nbar', 'foo"bad', 'a b:c', 'x'.repeat(81), 'p:' + 'x'.repeat(81)])
    assert.throws(() => pair('account', model), /格式无效/)
})

test('NDJSON 只接收退出码为零的 completed 终态，忽略中途文本且按 step_end 统计用量', () => {
  const ndjson = (...events: unknown[]) => events.map(e => JSON.stringify(e)).join('\r\n')
  const final = { type: 'final', text: 'OK', reason: { kind: 'completed' } }
  const stdout = ndjson({ type: 'session', sessionId: 'session' },
    { type: 'status', phase: 'turn_end', usage: { inputTokens: 99 } },
    { type: 'status', phase: 'step_end', usage: { inputTokens: 5, outputTokens: 2 } }, final)
  assert.deepEqual(parseDshJsonOutput(stdout, 0, ''), {
    ok: true, text: 'OK', sessionId: 'session', usage: { input: 5, output: 2, cached: 0 },
  })
  for (const code of [1, null]) assert.equal(parseDshJsonOutput(stdout, code, '').ok, false)
  for (const event of [{ type: 'text', text: 'OK' }, { ...final, reason: null }, { ...final, text: ' ' },
    { ...final, reason: { kind: 'blocked' } }, { ...final, text: 123 }])
    assert.equal(parseDshJsonOutput(ndjson(event), 0, '').ok, false)
  for (const message of ['unauthorized', '401', 'authentication required', 'account missing', 'not signed in', 'DEEPSEEK_API_KEY']) {
    const failed = parseDshJsonOutput(ndjson({ type: 'error', message }), 1, '')
    assert.equal(failed.failureKind, 'auth')
  }
  assert.equal(parseDshJsonOutput('', 1, '429 rate limit').failureKind, 'quota')
  assert.equal(parseDshJsonOutput('bad JSON', 1, 'account network ECONNRESET').failureKind, 'network')
  assert.equal(parseDshJsonOutput(ndjson({ ...final, reason: { kind: 'error', error: { message: '401' } } }), 0, '').failureKind, 'auth')
})

test('真实子进程每次执行均重新核验完整 YAML 后走 stdin，账号沿用用户 Home，API Key 使用独立 Home', async t => {
  const { run, calls, home, dir } = fixture(t)
  const success = { ok: true, text: '完成', sessionId: 'last', usage: { input: 9, output: 8, cached: 10 } }
  const opts = { dshKey: 'fixture', dshModel: 'deepseek-chat' }
  assert.deepEqual(await run({ ...opts, dshAuthMode: 'account' }), success)
  assert.deepEqual(await run(opts), success)
  assert.deepEqual(await run(opts), success)
  process.env.KAIRO_TEST_DSH_DUMP = 'json'
  assert.deepEqual(await run({ ...opts, dshModel: 'deepseek-reasoner' }), success)
  const log = calls()
  // 不再永久缓存安全核验结果：4 次串行执行每次都先核验 --dump-config
  assert.deepEqual(log.map(c => c.args.at(-1)), ['--dump-config', '-', '--dump-config', '-', '--dump-config', '-', '--dump-config', '-'])
  assert.equal(new Set(log.filter(c => c.input).map(c => c.dir)).size, 4)
  for (const [i, c] of log.entries()) {
    const isDump = c.args.includes('--dump-config')
    assert.deepEqual(c.args, ['--profile', 'headless', '--patch', join(c.dir, 'kairo-readonly.yml'),
      ...(isDump ? ['--dump-config'] : ['--permission-mode', 'read-only', '--approval-policy', 'never', '--json', '-'])])
    assert.equal(c.input, isDump ? '' : '私有内容\n第二行')
    assert.notEqual(c.dir, dir)
    assert.equal(c.exists, true)
    assert.equal(c.home, i < 2 ? home : join(c.dir, 'home'))
    assert.equal(c.key, i < 2 ? 'none' : 'configured')
    assert.equal(c.leaked, false)
    assert.equal(c.telemetry, '1')
    assert.equal(c.permission, 'read-only')
    assert.equal(existsSync(c.dir), false)
    assert.doesNotMatch(c.overlay, /fixture|私有内容/)
    assert.match(c.overlay, i < 2 ? /provider: "deepseek-account"/ : /provider: "deepseek-official"/)
  }
  assert.equal(existsSync(home), true)
})

test('拒绝非空白名单、上传启用、默认路由错配、配置缺失、解析错误和无效退出。失败不发送业务输入', async t => {
  const { run, calls } = fixture(t)
  const cases = ['allow', ...cloud, 'tool-registry-ptc', 'missing-ptc', 'wrong-provider', 'tool-bash', 'credentials', 'duplicate', 'alias', 'missing',
    'malformed', 'exit', 'unmatched', 'unknown']
  for (const mode of cases) {
    process.env.KAIRO_TEST_DSH_DUMP = mode
    const failure = await run({ dshKey: 'fixture' })
    assert.equal(failure.ok, false, mode)
    assert.match(failure.error!, /安全配置核验失败/)
    assert.doesNotMatch(failure.error!, /fixture/)
  }
  assert.equal(calls().length, cases.length)
  assert.ok(calls().every(c => c.args.at(-1) === '--dump-config' && c.input === '' && !existsSync(c.dir)))
  process.env.KAIRO_TEST_DSH_DUMP = 'normal'
  assert.equal((await run({ dshKey: 'fixture' })).ok, true)
})

test('不同的已禁用实例可共用插件包，同一 CLI 与补丁并发验证只调用一次 dump', async t => {
  const { run, calls } = fixture(t)
  process.env.KAIRO_TEST_DSH_DUMP = 'package'
  const results = await Promise.all([run(), run()])
  assert.ok(results.every(result => result.ok))
  const log = calls()
  assert.equal(log.filter(c => c.args.includes('--dump-config')).length, 1)
  assert.equal(log.filter(c => c.args.includes('--json')).length, 2)
  assert.ok(log.every(c => !existsSync(c.dir)))
})

test('缺少 Key 和非法模型在启动前失败，NDJSON 失败后清理临时目录', async t => {
  const { run, calls } = fixture(t)
  assert.equal((await run({ dshAuthMode: 'apikey' })).failureKind, 'auth')
  assert.equal((await run({ dshModel: 'bad:\n- id: malicious' })).ok, false)
  assert.deepEqual(calls(), [])
  const auth = await run({}, 'auth')
  assert.equal(auth.failureKind, 'auth')
  assert.doesNotMatch(auth.error!, /fixture/)
  const partial = await run({}, 'incomplete')
  assert.equal(partial.failureKind, 'other')
  assert.equal(partial.text, '')
  assert.ok(calls().every(c => !existsSync(c.dir)))
})

test('被动检测显示 Node 与鉴权状态。模型按模式排序和去重，异常时返回六个官方候选', async t => {
  const { bin: dshBin, calls, home } = fixture(t)
  const absent = await dshAdapter.check({})
  assert.equal(absent.account, 'missing')
  assert.equal(absent.nodeVersion, process.versions.node)
  assert.equal(absent.nodeCompatible, checkDshNodeCompatibility().compatible)
  if (!absent.nodeCompatible) assert.match(absent.detail, /便携版 Node\.js|24\.22\.3/)
  const installed = await dshAdapter.check({ dshBin, dshKey: 'fixture', dshAuthMode: 'account' })
  assert.equal(installed.ok, false)
  assert.equal(installed.account, 'installed')
  assert.equal(installed.source, 'custom')
  assert.equal(installed.cliPath, dshBin)
  assert.equal(installed.cliVersion, '0.3.0-rc.4')
  assert.equal(installed.authMode, 'account')
  assert.equal(installed.effectiveAuthMode, 'account')
  assert.equal(installed.canInteractiveLogin, true)
  assert.equal(installed.hasApiKey, true)
  assert.match(installed.detail, /打开 Harness 登录/)
  assert.equal((await dshAdapter.check({ dshBin, dshKey: 'fixture' })).account, 'configured')
  assert.equal((await dshAdapter.check({ dshBin, dshAuthMode: 'apikey' })).ok, false)
  const models = await dshAdapter.models({ dshBin, dshKey: 'fixture' })
  // API Key 模式只返回 deepseek-official 提供方的模型，过滤掉 deepseek-account
  assert.equal(models.length, 4)
  assert.ok(models.every(m => m.id.startsWith('deepseek-official:')))
  assert.equal(models[0].id, 'deepseek-official:deepseek-flash')
  assert.equal(models[0].label, 'DeepSeek Flash（API Key）')
  assert.equal(models.at(-1)?.id, 'deepseek-official:extra')
  const accModels = await dshAdapter.models({ dshBin, dshAuthMode: 'account' })
  assert.equal(accModels.length, 4)
  assert.ok(accModels.every(m => m.id.startsWith('deepseek-account:')))
  assert.equal(accModels.at(-1)?.id, 'deepseek-account:acc-extra')
  process.env.KAIRO_TEST_DSH_DUMP = 'malformed'
  const defaults = await dshAdapter.models({ dshBin })
  assert.equal(defaults.length, 3)
  assert.ok(defaults.every(m => m.id.startsWith('deepseek-account:')))
  assert.equal(defaults[0].label, 'DeepSeek Flash（登录账号）')
  assert.deepEqual(defaults, await dshAdapter.models({}))
  assert.ok(calls().every(c => c.key === 'none' && c.input === '' && !c.leaked))
  assert.deepEqual(calls().map(c => c.home === home), [true, false, false, false, true, true])
  assert.ok(calls().every(c => c.exists && !existsSync(c.dir)))
})

test('Windows 不兼容 Node 时一键自动下载校验便携版 Node 24 并安装 DSH，独立运行时可被自动发现与调度', { skip: !windows }, async t => {
  const { bin: dshBin, dir } = fixture(t)
  const child = new EventEmitter()
  const spawn = t.mock.method(childProcess, 'spawn', () => {
    queueMicrotask(() => child.emit('spawn'))
    return child
  })
  const descriptor = Object.getOwnPropertyDescriptor(process.versions, 'node')!
  try {
    // 1. 宿主 Node 24.19.0 不兼容且未安装 npm 时，一键安装依然直接启动带 SHA-256 校验的便携版引导脚本（不再报错卡死）
    Object.defineProperty(process.versions, 'node', { ...descriptor, value: '24.19.0' })
    assert.equal(resolveDshNode().compatible, false)
    assert.equal((await launchDshLogin({}, 'web_login')).ok, false)
    assert.equal(spawn.mock.callCount(), 0)

    const boot = await launchDshLogin({}, 'install_and_login')
    assert.equal(boot.launched, true)
    assert.equal(isDshSigningIn(), true)
    assert.equal((await launchDshLogin({}, 'install_and_login')).ok, false)
    assert.equal(spawn.mock.callCount(), 1)
    const [cmd, args, opts] = spawn.mock.calls[0].arguments as unknown as [string, string[], { env: NodeJS.ProcessEnv }]
    assert.match(cmd, /\\System32\\cmd\.exe$/i)
    assert.ok(args.includes('/wait'))
    assert.ok(args.includes('-File'))
    assert.equal(opts.env.KAIRO_DSH_NODE_VER, DSH_PORTABLE_NODE_VERSION)
    assert.match(opts.env.KAIRO_DSH_NODE_SHA256 || '', /^[0-9a-f]{64}$/)
    assert.equal(opts.env.KAIRO_DSH_PREFIX, managedDshPrefixDir())
    assert.equal(opts.env.DEEPSEEK_API_KEY, undefined)
    const scriptPath = opts.env.KAIRO_LOGIN_SCRIPT!
    assert.equal(existsSync(scriptPath), true)
    const scriptContent = readFileSync(scriptPath, 'utf8')
    assert.equal(scriptContent.charCodeAt(0), 0xFEFF)
    assert.match(scriptContent, /Get-FileHash/)
    assert.match(scriptContent, /@deepseek-ai\/dsh/)
    child.emit('exit', 0)
    assert.equal(isDshSigningIn(), false)

    // 2. 独立便携版 Node 24.24.0 与独立目录 dsh 安装就绪后，即使宿主仍为 24.19.0，Kairo 也能自动识别为兼容并调度执行
    const managedNodeDir = join(managedDshNodeRoot(), 'v' + DSH_PORTABLE_NODE_VERSION)
    const managedNodeExe = join(managedNodeDir, 'node.exe')
    mkdirSync(managedNodeDir, { recursive: true })
    writeFileSync(managedNodeExe, '')
    const resolvedNode = resolveDshNode()
    assert.equal(resolvedNode.compatible, true)
    assert.equal(resolvedNode.managed, true)
    assert.equal(resolvedNode.current, DSH_PORTABLE_NODE_VERSION)
    assert.equal(resolvedNode.nodeExe, managedNodeExe)

    const prefix = managedDshPrefixDir()
    mkdirSync(join(prefix, 'node_modules', '@deepseek-ai', 'dsh', 'lib'), { recursive: true })
    writeFileSync(join(prefix, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh' }))
    writeFileSync(join(prefix, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'), 'console.log("ok")')
    writeFileSync(join(prefix, 'dsh.cmd'), '@"%_prog%" "%dp0%\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js" %*\r\n')
    assert.deepEqual(resolveDshCli(), { found: true, bin: join(prefix, 'dsh.cmd'), source: 'standalone' })

    // 3. web_login 自动使用独立便携版 node.exe 并在 error 后释放锁
    const webLogin = await launchDshLogin({ dshBin }, 'web_login')
    assert.equal(webLogin.launched, true)
    const webCall = spawn.mock.calls[1].arguments as unknown as [string, string[], { env: NodeJS.ProcessEnv }]
    assert.equal(webCall[1].at(-1), 'web')
    assert.equal(webCall[2].env.KAIRO_LOGIN_EXE, managedNodeExe)
    assert.equal(webCall[2].env.KAIRO_LOGIN_ENTRY, dshBin)
    assert.equal(webCall[2].env.DEEPSEEK_API_KEY, undefined)
    const childPath = Object.entries(webCall[2].env).find(([name]) => name.toUpperCase() === 'PATH')?.[1]
    assert.equal(childPath?.split(';')[0], managedNodeDir)
    assert.equal(process.env.PATH, dir)
    child.emit('error', new Error('closed'))
    assert.equal(isDshSigningIn(), false)
  } finally { Object.defineProperty(process.versions, 'node', descriptor) }
})
