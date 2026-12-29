import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, uptime } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { FEISHU_HTTP_TIMEOUT_MS, FEISHU_WS_HANDSHAKE_TIMEOUT_MS, FEISHU_WS_PING_TIMEOUT_SEC, LarkSdkTransport } from '../src/feishu.ts'
import { computeBackoffMs, isFatalFeishuAuthError, SleepWakeWatcher } from '../src/health.ts'
import { Store } from '../src/store.ts'
import { acquireInstanceLock, appendCrashLog, CrashBudget, InstanceAlreadyRunningError, readConfiguredPort, waitForHealthy, webPort } from '../src/supervisor.ts'
import { createWebServer } from '../src/web.ts'
import { WeixinApi, WX_BASE } from '../src/weixin-api.ts'
import type { WxApi } from '../src/weixin-api.ts'

async function until(check: () => unknown) {
  for (let i = 0; i < 150; i++) {
    if (await check()) return
    await delay(20)
  }
  assert.fail('等待超时')
}

test('飞书 SDK 启用握手超时、Pong 存活检测与 12s 有界 HTTP 超时；退避与致命鉴权错误分类准确', () => {
  const transport = new LarkSdkTransport('cli_a1b2c3d4e5f60718', 'secret_demo')
  assert.equal(transport.httpTimeoutMs, FEISHU_HTTP_TIMEOUT_MS)
  assert.equal(transport.handshakeTimeoutMs, FEISHU_WS_HANDSHAKE_TIMEOUT_MS)
  assert.equal(transport.pingTimeoutSec, FEISHU_WS_PING_TIMEOUT_SEC)
  assert.equal(typeof transport.getConnectionStatus().state, 'string')
  transport.close()

  assert.equal(computeBackoffMs(0, 0), 2_000)
  assert.equal(computeBackoffMs(1, 0), 5_000)
  assert.equal(computeBackoffMs(5, 0), 60_000)
  assert.equal(computeBackoffMs(99, 0), 60_000)

  assert.equal(isFatalFeishuAuthError(new Error('code 99991663 invalid app_secret')), true)
  assert.equal(isFatalFeishuAuthError(new Error('HTTP 401 Unauthorized')), true)
  assert.equal(isFatalFeishuAuthError(new Error('ETIMEDOUT socket hang up')), false)
})

test('微信长轮询区分客户端超时与正常空响应：连续超时进入降级/重试，恢复响应立即转健康', async t => {
  // 1) WeixinApi.updates 显式标注 timedOut=true
  const timeoutApi = new WeixinApi(async () => {
    const err = new Error('The operation was aborted due to timeout')
    err.name = 'TimeoutError'
    throw err
  })
  const timedOutRes = await timeoutApi.updates(
    { bot: 'bot1', token: 'tok', base: WX_BASE },
    'cur_0',
    new AbortController().signal,
  )
  assert.equal(timedOutRes.timedOut, true)
  assert.equal(timedOutRes.cursor, 'cur_0')
  assert.deepEqual(timedOutRes.messages, [])

  // 2) WeixinChannel 在连续 3 次长轮询超时后绝不假装健康在线，而是切换 retrying/degraded
  const store = new Store(':memory:')
  writeFileSync(join(store.baseDir, '.env'), 'FEISHU_APP_ID=cli_test\nFEISHU_APP_SECRET=sec\nBOSS_OPEN_ID=ou_boss\n')
  let pollMode: 'timeout' | 'ok' = 'timeout'
  let pollCount = 0
  const wxAccount = { user: 'boss_wx', bot: 'kairo_bot', token: 'tok', base: WX_BASE }
  const wxApi: WxApi = {
    async qr() { return { key: 'k', content: 'qr' } },
    async poll() { return { status: 'confirmed', account: wxAccount } },
    async updates(_, cursor) {
      pollCount++
      if (pollMode === 'timeout') return { cursor, messages: [], timedOut: true }
      return { cursor, messages: [] }
    },
    async send() {},
  }
  const web = await createWebServer({ port: 0, store, weixinApi: wxApi })
  t.after(async () => { await web.close(); store.close() })

  await fetch(web.url + '/api/weixin/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ engine: 'default' }),
  })
  await until(() => pollCount >= 3)
  await until(async () => {
    const s = await (await fetch(web.url + '/api/state')).json()
    return s.weixin.status === 'retrying' && s.health.weixin.consecutiveTimeouts >= 3 && s.health.weixin.health === 'degraded'
  })

  // 服务端恢复正常空响应 -> 立即回到 connected + healthy 且 consecutiveTimeouts 清零
  pollMode = 'ok'
  await until(async () => {
    const s = await (await fetch(web.url + '/api/state')).json()
    return s.weixin.status === 'connected' && s.health.weixin.health === 'healthy' && s.health.weixin.consecutiveTimeouts === 0
  })
})

test('健康探针 (/api/health/live, /api/health/ready)、飞书手动断开 desired=false 持久化与休眠唤醒检测', async t => {
  const store = new Store(':memory:')
  writeFileSync(join(store.baseDir, '.env'), 'FEISHU_APP_ID=cli_test\nFEISHU_APP_SECRET=sec\nBOSS_OPEN_ID=ou_boss\n')
  let startCalls = 0
  let failStart = false
  const web = await createWebServer({
    port: 0,
    store,
    transportFactory: () => ({
      async start() {
        startCalls++
        if (failStart) throw new Error('ENOTFOUND 临时断网')
      },
      async sendText() { return { status: 'accepted' } },
      async sendCard(_, c) { return 'om_' + c.cardId },
      async patchCard() { return { status: 'accepted' } },
      close() {},
    }),
  })
  t.after(async () => { await web.close(); store.close() })

  // 1) 健康探针与 waitForHealthy
  assert.equal(await waitForHealthy(web.url + '/api/health/ready', 3_000), true)
  const live = await (await fetch(web.url + '/api/health/live')).json()
  assert.equal(live.ok, true)
  assert.equal(live.pid, process.pid)

  const ready = await (await fetch(web.url + '/api/health/ready')).json()
  assert.equal(ready.ok, true)
  assert.equal(ready.sqlite.ok, true)
  assert.ok(ready.sqlite.busyTimeoutMs >= 1000)

  // 2) 开机 autoConnectFeishu 遇临时断网 -> 保留 desired=true 并安排外层退避重连
  failStart = true
  await web.autoConnectFeishu()
  assert.equal(startCalls, 1)
  const snapAfterFail = (await (await fetch(web.url + '/api/health/ready')).json())
  assert.equal(snapAfterFail.feishuWs.desired, true)
  assert.ok(snapAfterFail.feishuWs.nextRetryAt > Date.now() - 1000)

  // 3) 老板手动断开飞书 -> 持久化 feishu_desired=0，后续 autoConnectFeishu 绝不擅自恢复
  await fetch(web.url + '/api/feishu/stop', { method: 'POST', headers: { 'Sec-Fetch-Site': 'same-origin' } })
  assert.equal(store.getMeta('feishu_desired'), '0')
  failStart = false
  await web.autoConnectFeishu()
  assert.equal(startCalls, 1, '手动断开后 autoConnectFeishu 严禁擅自重连')

  // 4) SleepWakeWatcher 检测到时间跨度跳变（笔记本休眠 90 秒后唤醒）立即回调
  let tNow = 1_790_000_000_000
  const gaps: number[] = []
  const watcher = new SleepWakeWatcher({
    intervalMs: 10_000,
    jumpThresholdMs: 30_000,
    now: () => tNow,
    onWake: g => gaps.push(g),
  })
  tNow += 10_000
  assert.equal(watcher.check(), 0)
  tNow += 95_000
  assert.ok(watcher.check() >= 80_000)
  assert.equal(gaps.length, 1)
})

test('数据库路径级单实例锁、死锁自动清理、崩溃熔断预算、脱敏崩溃日志与 PORT 解析', t => {
  const dir = mkdtempSync(join(tmpdir(), 'kairo-sup-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const lockPath = join(dir, 'data', 'boss-agent.db.lock')

  // 1) 正常加锁 -> 模拟另一个存活 PID 冲突拒绝 -> 释放锁后可重新获取
  const lock1 = acquireInstanceLock(lockPath, { mode: 'web', port: 3188 })
  assert.ok(existsSync(lockPath))
  // 模拟另一活跃进程持有该锁文件
  writeFileSync(lockPath, JSON.stringify({ pid: 999991, mode: 'cli', startedAt: new Date().toISOString() }))
  assert.throws(
    () => acquireInstanceLock(lockPath, { mode: 'web', port: 3188 }, pid => pid === 999991),
    InstanceAlreadyRunningError,
  )

  // 模拟旧进程已死亡（残留死锁） -> 自动清理并成功接管
  const lock2 = acquireInstanceLock(lockPath, { mode: 'web', port: 3188 }, () => false)
  assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).pid, process.pid)
  lock2.release()
  assert.equal(existsSync(lockPath), false)
  lock1.release()

  // 2) CrashBudget：2 分钟内允许最多 6 次递增退避重启，第 7 次熔断；窗口滚动后恢复
  let now = 1_790_000_000_000
  const budget = new CrashBudget({ maxCrashes: 6, windowMs: 120_000, now: () => now })
  for (let i = 1; i <= 6; i++) {
    const r = budget.recordCrash()
    assert.equal(r.allowed, true)
    assert.equal(r.count, i)
  }
  assert.equal(budget.recordCrash().allowed, false, '第 7 次连续崩溃必须触发熔断防止死循环')
  now += 125_000
  assert.equal(budget.recordCrash().allowed, true, '时间窗口滚过后允许恢复')

  // 3) .env PORT 读取 + 崩溃日志脱敏（绝不泄漏凭证）
  writeFileSync(join(dir, '.env'), 'PORT=3299\nFEISHU_APP_SECRET=topsecret\n')
  assert.equal(readConfiguredPort(dir), 3299)
  appendCrashLog(dir, 'testCrash', new Error('failed with Bearer secret_token_xyz and cli_0123456789abcdef'))
  const log = readFileSync(join(dir, 'data', 'crash.log'), 'utf8')
  assert.doesNotMatch(log, /secret_token_xyz|cli_0123456789abcdef/)
  assert.match(log, /\*\*\*/)
})

test('开机前的锁即使 PID 被复用也能接管，同一进程仍不能重复加锁或释放别人的锁', t => {
  const dir = mkdtempSync(join(tmpdir(), 'kairo-reboot-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'supervisor.lock')
  const info = { mode: 'supervisor' as const, port: 3188 }
  const beforeBoot = new Date(Date.now() - (uptime() + 60) * 1000).toISOString()
  writeFileSync(path, JSON.stringify({ ...info, pid: process.pid, startedAt: beforeBoot }))
  const lock = acquireInstanceLock(path, info)
  assert.notEqual(JSON.parse(readFileSync(path, 'utf8')).startedAt, beforeBoot)
  assert.throws(() => acquireInstanceLock(path, info), InstanceAlreadyRunningError)
  lock.setPort(13188)
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).port, 13188)
  const replacement = JSON.stringify({ ...info, pid: process.pid, startedAt: new Date(Date.now() + 1_000).toISOString() })
  writeFileSync(path, replacement)
  assert.throws(() => lock.setPort(13189), InstanceAlreadyRunningError)
  lock.release()
  assert.equal(readFileSync(path, 'utf8'), replacement)
})

test('首选端口被占用时切换本机端口，启动器只认本数据库的 PID 和就绪探针', async t => {
  const otherStore = new Store(':memory:')
  const other = await createWebServer({ store: otherStore, port: 0 })
  t.after(async () => { await other.close(); otherStore.close() })
  const store = new Store(':memory:')
  const dir = store.baseDir
  const lock = acquireInstanceLock(join(dir, 'data', 'boss-agent.db.lock'), { mode: 'web', port: other.port })
  const web = await createWebServer({ store, port: other.port, allowPortFallback: true })
  t.after(async () => { lock.release(); await web.close(); store.close() })
  assert.notEqual(web.port, other.port)
  assert.equal(web.url, 'http://127.0.0.1:' + web.port)
  lock.setPort(web.port)
  assert.equal(await webPort(dir), web.port)
  assert.equal(await webPort(dir, true), web.port)
  assert.equal(await webPort(dir, false, process.pid + 1), undefined)
  const wrong = { ...JSON.parse(readFileSync(lock.path, 'utf8')), pid: process.pid + 1 }
  writeFileSync(lock.path, JSON.stringify(wrong))
  assert.equal(await webPort(dir), undefined)
  assert.equal(await webPort(dir, true), undefined)
  assert.equal((await fetch(other.url + '/api/health/live')).ok, true)
})
