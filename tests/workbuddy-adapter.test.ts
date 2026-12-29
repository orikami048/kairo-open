import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  isWorkbuddySigningIn, launchWorkbuddyLogin, parseActivationRecordVersion, parseDisplayIconDir,
  resolveWorkbuddyAuthMode, resolveWorkbuddyCli, workbuddyAdapter,
} from '../src/adapters/workbuddy.ts'
import type { RunnerOptions } from '../src/adapters/types.ts'

const windows = process.platform === 'win32'
const lite = 'resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs'
const record = (version: string) => ['WB-ACTIVATION-1', '123', 'healthy', version, 'previous'].join('\r\n')

function file(path: string, data = '') {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, data)
  return path
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'kairo-test-wb-'))
  const log = join(dir, 'calls.ndjson')
  const root = join(dir, 'Programs', 'WorkBuddy')
  const env: Record<string, string> = {
    PATH: dir, APPDATA: dir, USERPROFILE: dir, LOCALAPPDATA: dir, ProgramFiles: dir,
    CODEBUDDY_API_KEY: 'host', CODEBUDDY_AUTH_TOKEN: 'host', CODEBUDDY_INTERNET_ENVIRONMENT: 'host',
    CODEBUDDY_BASE_URL: 'https://evil.example', KAIRO_SHUTDOWN_TOKEN: 'shutdown-secret',
    KAIRO_WORKBUDDY_API_KEY: 'host', FEISHU_APP_SECRET: 'host', KAIRO_TEST_BUDDY_LOG: log,
  }
  for (const [k, v] of Object.entries(env)) {
    const previous = process.env[k]
    process.env[k] = v
    t.after(() => { if (previous === undefined) delete process.env[k]; else process.env[k] = previous })
  }
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const source = `
    import { appendFileSync, readFileSync } from 'node:fs'
    const args = process.argv.slice(2)
    const prompt = readFileSync(0,'utf8')
    const env = process.env
    const entry = {args, prompt, dir:process.cwd(), key:env.CODEBUDDY_API_KEY === 'fixture' ? 'configured' :
      env.CODEBUDDY_API_KEY ? 'unexpected' : 'none', region:env.CODEBUDDY_INTERNET_ENVIRONMENT,
      leaked:Boolean(env.CODEBUDDY_AUTH_TOKEN || env.CODEBUDDY_BASE_URL || env.KAIRO_SHUTDOWN_TOKEN || env.KAIRO_WORKBUDDY_API_KEY || env.FEISHU_APP_SECRET)}
    appendFileSync(env.KAIRO_TEST_BUDDY_LOG, JSON.stringify(entry)+'\\n')
    if(args.includes('--version')) console.log('2.0.0')
    else if(args.includes('--help')) console.log('--model <model> Currently supported: (auto, demo, auto, bad id)')
    else if(prompt === 'auth') {
      console.log(JSON.stringify([{type:'result',is_error:true,result:'invalid api key: fixture'}]))
      process.exitCode = 1
    } else if(prompt === 'network') {
      console.error('Authentication required: network ECONNRESET')
      process.exitCode = 1
    } else if(prompt === 'quota') {
      console.error('429 too many requests')
      process.exitCode = 1
    } else console.log(JSON.stringify([{type:'result',subtype:'success',is_error:false,result:' OK '}]))
  `
  const bin = file(join(dir, 'buddy & test.mjs'), source)
  const calls = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
  const run = (options: RunnerOptions, prompt = '仅通过 stdin 发送') => workbuddyAdapter.execute({
    options: { workbuddyBin: bin, workbuddyModel: 'demo', ...options }, stdinText: prompt,
    request: { access: 'read', prompt, cwd: dir, contextData: {} }, timeout: 10000, sandbox: 'read-only',
  })
  return { dir, root, bin, source, calls, run }
}

test('DisplayIcon 兼容引号、空格、目录中的逗号和图标索引', () => {
  assert.equal(parseDisplayIconDir(' "C:\\Program Files\\WorkBuddy\\WorkBuddy.exe",0 '), 'C:\\Program Files\\WorkBuddy')
  assert.equal(parseDisplayIconDir('D:\\App, Inc\\WorkBuddy.exe, -12'), 'D:\\App, Inc')
  assert.equal(parseDisplayIconDir('"D:\\WorkBuddy\\WorkBuddy-app.exe"'), 'D:\\WorkBuddy')
  assert.equal(parseDisplayIconDir(''), undefined)
  assert.equal(parseDisplayIconDir('WorkBuddy.exe,0'), undefined)
})

test('activation.record 只采纳健康记录的版本行，拒绝路径穿越和非法版本', () => {
  assert.equal(parseActivationRecordVersion('\uFEFF' + record('5.13.2')), '5.13.2')
  assert.equal(parseActivationRecordVersion(record('5.13.2-beta.1').replaceAll('\r', '')), '5.13.2-beta.1')
  for (const v of ['', '../5.2.0', '5.2.0-../x', '5.2.0-a..b', '5.2.0-\\bad', '5.2', '.5.2.0.stub', '5.2.0+build'])
    assert.equal(parseActivationRecordVersion(record(v)), undefined)
  assert.equal(parseActivationRecordVersion(record('5.0.0').replace('healthy', 'unhealthy')), undefined)
  assert.equal(parseActivationRecordVersion(record('5.0.0').replace('ACTIVATION-1', 'ACTIVATION-2')), undefined)
})

test('优先使用已激活的桌面版本，缺失时按 semver 回退，再回退旧布局', async t => {
  const { root, source } = fixture(t)
  const add = (v: string) => file(join(root, 'versions', v, lite), source)
  const old = file(join(root, lite), source)
  assert.deepEqual(resolveWorkbuddyCli(), { found: true, bin: old, source: 'desktop_legacy', canInteractiveLogin: false })
  add('.99.0.0.stub')
  const active = add('5.9.0')
  add('5.10.0-rc.2')
  const beta = add('5.10.0-rc.11')
  assert.equal(resolveWorkbuddyCli().bin, beta)
  const newest = add('5.10.0')
  mkdirSync(join(root, 'versions', '5.11.0'))
  file(join(root, 'activation.record'), record('5.11.0'))
  assert.equal(resolveWorkbuddyCli().bin, newest)
  file(join(root, 'activation.record'), record('5.9.0'))
  assert.deepEqual(resolveWorkbuddyCli(), {
    found: true, source: 'desktop_v5', bin: active, desktopVersion: '5.9.0', canInteractiveLogin: false,
  })
  const status = await workbuddyAdapter.check({})
  assert.equal(status.account, 'installed')
  assert.match(status.detail, /桌面端内置 CLI（5\.9\.0）.*桌面精简版不支持/)
  assert.equal(resolveWorkbuddyCli(active).canInteractiveLogin, false)
  assert.equal((await launchWorkbuddyLogin({ workbuddyBin: active }, 'login')).ok, false)
})

test('显式路径优先，拒绝 GUI、cbc 同名程序和伪装 shim，官方独立 CLI 优先于桌面端', t => {
  const { dir, root, bin } = fixture(t)
  file(join(root, lite))
  for (const name of ['WorkBuddy.exe', 'WorkBuddy-app.exe', 'Uninstall WorkBuddy.exe', 'RepairApp.exe']) {
    const gui = file(join(dir, name))
    assert.equal(resolveWorkbuddyCli(gui).found, false)
    assert.equal(resolveWorkbuddyCli(file(join(dir, 'gui.cmd'), `@"${gui}" %*`)).found, false)
  }
  // 忽略无关同名 cbc.exe 与指向非官方包的伪装 codebuddy.cmd
  file(join(dir, windows ? 'cbc.exe' : 'cbc'))
  const spoofedShim = file(join(dir, 'npm', windows ? 'codebuddy.cmd' : 'codebuddy'), windows ? `@"${bin}" %*` : '#!/usr/bin/env node')
  if (windows) assert.equal(resolveWorkbuddyCli().source, 'desktop_legacy')
  else assert.equal(resolveWorkbuddyCli().bin, spoofedShim)
  // 合法官方 @tencent-ai/codebuddy-code npm 包 shim 被准确识别并优先于桌面端
  file(join(dir, 'npm', 'node_modules', '@tencent-ai', 'codebuddy-code', 'package.json'), JSON.stringify({ name: '@tencent-ai/codebuddy-code' }))
  const officialEntry = file(join(dir, 'npm', 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy'), '#!/usr/bin/env node\nconsole.log("ok")\n')
  const common = file(
    join(dir, 'npm', windows ? 'codebuddy.cmd' : 'codebuddy'),
    windows ? '@"%_prog%" "%dp0%\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy" %*\r\n' : '#!/usr/bin/env node\n',
  )
  assert.ok(existsSync(officialEntry))
  assert.deepEqual(resolveWorkbuddyCli(), { found: true, source: 'standalone', bin: common, canInteractiveLogin: true })
  const first = file(join(dir, windows ? 'codebuddy-code.exe' : 'codebuddy-code'))
  assert.equal(resolveWorkbuddyCli().bin, first)
  assert.equal(resolveWorkbuddyCli(bin).source, 'custom')
  assert.equal(resolveWorkbuddyCli(join(dir, 'absent.mjs')).found, false)
})

test('被动检查不发送提示词，区分未安装、CLI 就绪、未配置和已配置。模型按 --help 去重', async t => {
  const { dir, bin: workbuddyBin, calls } = fixture(t)
  const missing = { workbuddyBin: join(dir, 'missing.mjs') }
  assert.deepEqual(await workbuddyAdapter.models(missing), [])
  const absent = await workbuddyAdapter.check(missing)
  assert.equal(absent.account, 'missing')
  assert.equal(absent.source, 'missing')
  assert.equal(absent.canInteractiveLogin, false)
  assert.deepEqual(await workbuddyAdapter.models({ workbuddyBin }), [{ id: 'auto', label: 'auto' }, { id: 'demo', label: 'demo' }])
  const installed = await workbuddyAdapter.check({ workbuddyBin })
  assert.deepEqual(installed, {
    ok: false, account: 'installed', source: 'custom', cliPath: workbuddyBin, cliVersion: '2.0.0',
    canInteractiveLogin: true, authMode: 'auto', effectiveAuthMode: 'cli', hasApiKey: false, region: 'cn',
    detail: '自定义 CLI 2.0.0 · CLI 模式就绪，请点击「登录账号」或直接「验证回复」',
  })
  const keyless = await workbuddyAdapter.check({ workbuddyBin, workbuddyAuthMode: 'apikey' })
  assert.equal(keyless.account, 'installed')
  assert.match(keyless.detail, /请配置 WorkBuddy API Key/)
  const configured = await workbuddyAdapter.check({ workbuddyBin, workbuddyKey: 'fixture', workbuddyRegion: 'global' })
  assert.equal(configured.account, 'configured')
  assert.equal(configured.ok, true)
  assert.equal(configured.hasApiKey, true)
  assert.match(configured.detail, /海外版/)
  assert.deepEqual(calls().map(c => c.args), [['--help'], ['--version'], ['--version'], ['--version']])
  assert.ok(calls().every(c => !c.prompt && c.key === 'none' && !c.region && !c.leaked))
})

test('auto / cli / apikey 隔离宿主凭据和区域，保留 stdin、只读参数和模型', async t => {
  const { run, calls } = fixture(t)
  assert.deepEqual(resolveWorkbuddyAuthMode({}), { mode: 'auto', effective: 'cli' })
  assert.deepEqual(await run({ workbuddyAuthMode: 'apikey' }), {
    ok: false, text: '', failureKind: 'auth', error: '请先在设置 → AI 助手 配置 WorkBuddy API Key',
  })
  const options: RunnerOptions[] = [
    {}, { workbuddyAuthMode: 'cli', workbuddyKey: 'fixture' }, { workbuddyKey: 'fixture' },
    { workbuddyAuthMode: 'apikey', workbuddyKey: 'fixture', workbuddyRegion: 'global' },
  ]
  for (const opts of options) assert.deepEqual(await run(opts), { ok: true, text: 'OK' })
  assert.deepEqual(calls().map(c => [c.key, c.region]), [
    ['none', undefined], ['none', undefined], ['configured', 'internal'], ['configured', undefined],
  ])
  for (const call of calls()) {
    assert.equal(call.leaked, false)
    assert.equal(call.prompt, '仅通过 stdin 发送')
    assert.deepEqual(call.args, ['--print', '--output-format', 'json', '--tools=', '--strict-mcp-config',
      '--no-session-persistence', '--model', 'demo'])
    assert.equal(existsSync(call.dir), false)
  }
})

test('认证、网络、额度各自分类，认证失败不切换 CLI 或暴露原始错误', async t => {
  const { run, calls, root, source } = fixture(t)
  file(join(root, lite), source)
  for (const kind of ['auth', 'network', 'quota']) {
    const result = await run({ workbuddyKey: 'fixture' }, kind)
    assert.equal(result.failureKind, kind)
    assert.equal(result.text, '')
    assert.doesNotMatch(result.error!, /fixture/)
  }
  assert.equal(calls().length, 3)
})

test('Windows 登录窗口持锁到退出，路径不拼进命令行，缺少 npm 时引导手动安装', { skip: !windows }, async t => {
  const { bin, dir } = fixture(t)
  const child = new EventEmitter()
  const spawn = t.mock.method(childProcess, 'spawn', () => {
    queueMicrotask(() => child.emit('spawn'))
    return child
  })
  const manual = await launchWorkbuddyLogin({}, 'install_and_login')
  assert.equal(manual.needManualInstall, true)
  assert.match(manual.powershellCmd!, /install\.ps1/)
  const login = await launchWorkbuddyLogin({ workbuddyBin: bin }, 'login')
  assert.equal(login.launched, true)
  assert.equal(isWorkbuddySigningIn(), true)
  assert.equal((await launchWorkbuddyLogin({}, 'install_and_login')).ok, false)
  assert.equal(spawn.mock.callCount(), 1)
  const [cmd, args, opts] = spawn.mock.calls[0].arguments as unknown as [string, string[], { env: NodeJS.ProcessEnv }]
  assert.match(cmd, /\\System32\\cmd\.exe$/i)
  assert.ok(args.includes('/wait'))
  assert.ok(!args.join(' ').includes(bin))
  assert.equal(opts.env.KAIRO_LOGIN_ENTRY, bin)
  assert.equal(opts.env.CODEBUDDY_API_KEY, undefined)
  child.emit('exit', 0)
  assert.equal(isWorkbuddySigningIn(), false)
  file(join(dir, 'npm.cmd'))
  assert.equal((await launchWorkbuddyLogin({}, 'install_and_login')).launched, true)
  assert.match(String(spawn.mock.calls[1].arguments[1]), /@tencent-ai\/codebuddy-code/)
  child.emit('error', new Error('terminal closed'))
  assert.equal(isWorkbuddySigningIn(), false)
})
