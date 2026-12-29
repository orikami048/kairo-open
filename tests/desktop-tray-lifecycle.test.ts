import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { appendCrashLog, webPort } from '../src/supervisor.ts'
import { createWebServer, type WebOptions } from '../src/web.ts'

const token = 'ed9178a3b6dc04ff'
const wrong = 'ed9178a3b6dc04fe'

async function startWeb(t: TestContext, options: WebOptions = {}) {
  const baseDir = mkdtempSync(join(tmpdir(), 'kairo-web-test-'))
  const web = await createWebServer({ baseDir, port: 0, ...options })
  t.after(async () => {
    await web.close()
    rmSync(baseDir, { recursive: true, force: true, maxRetries: 5 })
  })
  return web
}

function shutdown(url: string, candidate: unknown, origin = url) {
  return fetch(url + '/api/system/shutdown', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ token: candidate }),
  })
}

test('未启用受控停机时拒绝请求，服务继续运行', async t => {
  const web = await startWeb(t, { shutdownToken: '' })
  const res = await shutdown(web.url, token)
  assert.equal(res.status, 403)
  assert.match((await res.json()).error, /未启用受控停机/)
  assert.ok(web.server.listening && web.store.db.isOpen)
})

test('停机令牌和来源须完全匹配，先确认再关闭 SSE、HTTP 和 SQLite，重复指令只执行一次', async t => {
  let calls = 0
  const web = await startWeb(t, { shutdownToken: token, onShutdown: () => { calls++ } })
  for (const value of [undefined, 123, wrong, token + ' ', '无效']) {
    assert.equal((await shutdown(web.url, value)).status, 403)
  }
  assert.equal((await shutdown(web.url, token, 'http://localhost:1')).status, 403)
  assert.equal(calls, 0)
  const stream = await fetch(web.url + '/api/stream')
  const responses = await Promise.all([shutdown(web.url, token), shutdown(web.url, token)])
  for (const res of responses) {
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { ok: true, shuttingDown: true })
  }
  await t.waitFor(() => assert.equal(calls, 1), { timeout: 4_000 })
  assert.equal(await stream.text(), '')
  assert.equal(web.server.listening, false)
  assert.equal(web.store.db.isOpen, false)
})

test('商业版未激活且升级尚未晋升时也能受控停机', async t => {
  const web = await startWeb(t, {
    shutdownToken: token, pendingUpgrade: true,
    licenseConfig: { enforced: true, channel: 'stable', serverUrl: '', licensePublicKeys: {}, releasePublicKeys: {} },
  })
  assert.equal((await shutdown(web.url, wrong)).status, 403)
  assert.equal((await shutdown(web.url, token)).status, 200)
  await t.waitFor(() => assert.equal(web.store.db.isOpen, false))
})

test('日志仅可读取指定文件，支持缺失文件、行数限制、CRLF 和无换行结尾', async t => {
  const web = await startWeb(t)
  const url = web.url + '/api/system/logs'
  const dir = join(web.store.baseDir, 'data')
  assert.deepEqual(await (await fetch(url)).json(), {
    ok: true, source: 'server', exists: false, sizeBytes: 0, updatedAt: null, lines: [], text: '',
  })
  for (const invalid of ['source=', 'source=../.env', 'source=..%5Ccrash.log', 'source=__proto__', 'source=server&source=other', 'lines=0', 'lines=501', 'lines=1.5', 'lines=x']) {
    assert.equal((await fetch(url + '?' + invalid)).status, 400, invalid)
  }
  for (const source of ['server', 'crash']) {
    const value = ['旧消息', source, '服务已启动'].join('\r\n') + (source === 'server' ? '\r\n' : '')
    const file = join(dir, source + '.log')
    writeFileSync(file, value)
    const log = await (await fetch(url + '?source=' + source + '&lines=2')).json()
    assert.deepEqual(log, {
      ok: true, source, exists: true, sizeBytes: Buffer.byteLength(value), updatedAt: statSync(file).mtime.toISOString(),
      lines: [source, '服务已启动'], text: source + '\n服务已启动',
    })
  }
  const rows = Array.from({ length: 510 }, (_, n) => String(n))
  const file = join(dir, 'server.log')
  writeFileSync(file, rows.join('\n'))
  assert.deepEqual((await (await fetch(url)).json()).lines, rows.slice(-200))
  assert.deepEqual((await (await fetch(url + '?lines=500')).json()).lines, rows.slice(-500))
  linkSync(file, join(dir, 'linked.log'))
  assert.equal((await fetch(url)).status, 403)
})

const sensitive = [
  'FEISHU_APP_SECRET=sampleSecret1', '"app_secret": "sampleSecret2 with spaces"', 'appSecret: sampleSecret3',
  'Authorization: Bearer sampleBearer+/==', 'cli_sampleClient', 'sk-sampleKey', 't-sampleTenant',
  'KAIRO_SHUTDOWN_TOKEN=sampleStop', 'KAIRO_SHUTDOWN sampleCommand', 'tenant_access_token=sampleAccess',
].join(' ')

test('两类日志仅读末尾 128 KiB，丢弃截断的敏感首行，lines 与 text 同步脱敏', async t => {
  const web = await startWeb(t, { shutdownToken: token })
  for (const source of ['server', 'crash']) {
    const data = '旧行\napp_secret=' + 'x'.repeat(140_000) + 'samplePartial\n' + sensitive + '\n' + token + '\n正常行'
    writeFileSync(join(web.store.baseDir, 'data', source + '.log'), data)
    const log = await (await fetch(web.url + '/api/system/logs?source=' + source)).json()
    assert.equal(log.sizeBytes, Buffer.byteLength(data))
    assert.equal(log.lines.length, 3)
    assert.equal(log.lines.at(-1), '正常行')
    assert.equal(log.text, log.lines.join('\n'))
    assert.match(log.text, /\*\*\*/)
    assert.doesNotMatch(JSON.stringify(log), /旧行|sample|with spaces|Bearer|cli_|sk-|t-/i)
    assert.ok(!JSON.stringify(log).includes(token))
  }
})

test('异常日志超过 5 MiB 时依次轮转四份备份，标签与异常内容均脱敏', t => {
  const base = mkdtempSync(join(tmpdir(), 'kairo-rotate-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const dir = join(base, 'data')
  mkdirSync(dir)
  const file = join(dir, 'crash.log')
  writeFileSync(file, 'x'.repeat(5 * 1024 * 1024 + 1))
  for (let i = 1; i <= 4; i++) writeFileSync(file + '.' + i, 'old-' + i)
  appendCrashLog(base, '测试异常 app_secret=sampleLabel', new Error(sensitive))
  assert.equal(statSync(file + '.1').size, 5 * 1024 * 1024 + 1)
  for (let i = 2; i <= 4; i++) assert.equal(readFileSync(file + '.' + i, 'utf8'), 'old-' + (i - 1))
  assert.equal(readdirSync(dir).length, 5)
  const log = readFileSync(file, 'utf8')
  assert.match(log, /测试异常 \*\*\*/)
  assert.doesNotMatch(log, /sample|with spaces|Bearer|cli_|sk-sample|t-sample/i)
})

// 让一个无关 HTTP 服务占用首选端口，真实 Web 必须切换端口。全程使用独立数据目录。
for (const scenario of ['托盘指令', '托盘 EOF', '控制台 EOF']) {
  test('真实 supervisor + Web：' + scenario + '，不重拉、不向占位服务发送令牌、释放两把锁', async t => {
    const base = mkdtempSync(join(tmpdir(), 'kairo-tray-test-'))
    const dir = join(base, 'data')
    const lock = join(dir, 'supervisor.lock')
    const webLock = join(dir, 'boss-agent.db.lock')
    const mode = scenario === '控制台 EOF' ? 'console' : 'tray'
    let strayPosts = 0
    const other = createServer((req, res) => {
      if (req.method === 'POST') strayPosts++
      res.writeHead(404).end()
    })
    await once(other.listen(0, '127.0.0.1'), 'listening')
    const address = other.address()
    assert.ok(address && typeof address !== 'string')
    const root = join(import.meta.dirname, '..')
    const sup = spawn(process.execPath, [join(root, 'src', 'supervisor.ts')], {
      cwd: base, stdio: 'pipe', windowsHide: true,
      env: {
        ...process.env, PORT: String(address.port), KAIRO_HOST_MODE: mode, KAIRO_SHUTDOWN_TOKEN: token,
        KAIRO_DATA_DIR: base, KAIRO_APP_DIR: root, KAIRO_APP_ROOT: '',
      },
    })
    let stdout = ''
    let stderr = ''
    let url = ''
    sup.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
    sup.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
    const closed = once(sup, 'close')
    t.after(async () => {
      other.close()
      if (sup.exitCode === null && sup.signalCode === null) {
        if (sup.stdin.writable) sup.stdin.end('KAIRO_SHUTDOWN ' + token + '\n')
        else if (url) await shutdown(url, token).catch(() => {})
        await closed
      }
      rmSync(base, { recursive: true, force: true, maxRetries: 5 })
    })
    const port = await t.waitFor(async () => {
      const current = await webPort(base)
      assert.ok(current, stdout + stderr)
      return current
    }, { timeout: 10_000 })
    assert.notEqual(port, address.port)
    url = 'http://127.0.0.1:' + port
    const state = await (await fetch(url + '/api/state')).json()
    assert.equal(state.server.hostMode, mode)
    assert.equal(state.server.supervised, true)
    assert.ok(!JSON.stringify(state).includes(token))
    assert.equal(JSON.parse(readFileSync(lock, 'utf8')).pid, sup.pid)

    if (scenario === '托盘指令') {
      sup.stdin.write('KAIRO_SHUTDOWN ' + wrong + '\r\nKAIRO_SHUTDOWN ' + token + ' \n')
      await delay(300)
      assert.equal(await webPort(base), port, '错误令牌或额外空格不能触发停机')
      sup.stdin.write('KAIRO_SHUT')
      sup.stdin.write('DOWN ' + token + '\r\n')
    } else {
      sup.stdin.end()
      if (mode === 'console') {
        await delay(300)
        assert.equal(await webPort(base), port, '非托盘模式应忽略 stdin EOF')
        assert.equal((await shutdown(url, token)).status, 200)
      }
    }
    await t.waitFor(() => assert.ok(sup.exitCode !== null || sup.signalCode !== null), { timeout: 10_000 })
    assert.deepEqual(await closed, [0, null])
    assert.equal(strayPosts, 0)
    assert.equal(stdout.match(/Kairo 已启动/g)?.length, 1)
    assert.match(stderr, /正在尝试其他本机端口/)
    assert.ok(!(stdout + stderr).includes(token))
    assert.equal(existsSync(lock), false)
    assert.equal(existsSync(webLock), false)
    assert.equal(existsSync(join(dir, 'crash.log')), false)
    // Web 只会在正常停机或运行 30 秒后写入此标记，强杀不会通过。
    const db = new DatabaseSync(join(dir, 'boss-agent.db'), { readOnly: true })
    try {
      assert.ok(db.prepare("SELECT value FROM runtime_meta WHERE key='last_alive_at'").get()?.value)
    } finally {
      db.close()
    }
  })
}
