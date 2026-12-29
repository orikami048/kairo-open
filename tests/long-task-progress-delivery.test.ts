import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  CodexRunner,
  LEGACY_DEFAULT_CODEX_TIMEOUT_MS,
  READ_IDLE_TIMEOUT_MS,
  READ_MAX_WALL_MS,
  WRITE_IDLE_TIMEOUT_MS,
  WRITE_MAX_WALL_MS,
  WRITE_TOOL_IDLE_TIMEOUT_MS,
  resolveTimeoutPolicy,
  sanitizeProgressSnippet,
} from '../src/codex.ts'
import type { AgentProgress, AgentRunner } from '../src/codex.ts'
import type { FeishuTransport } from '../src/feishu.ts'
import { Inbox } from '../src/inbox.ts'
import { BossAgentApp } from '../src/main.ts'
import { Outbox } from '../src/outbox.ts'
import { runStartupRecovery } from '../src/recovery.ts'
import { RunnerPool } from '../src/runner-pool.ts'
import { Store } from '../src/store.ts'
import {
  createTurnArtifactDir,
  parseBossDelivery,
  validateAndSnapshotArtifacts,
  wantsBossFileDelivery,
} from '../src/app/artifacts.ts'

function writeMockCodexCli(dir: string, name: string, scriptBody: string): string {
  const file = join(dir, name + '.mjs')
  writeFileSync(file, scriptBody, 'utf8')
  return file
}

test('超时策略分级与 .env 兼容：旧默认 120000 自动升级、自定义值与显式短超时严格生效', () => {
  // 1) .env 遗留 CODEX_TIMEOUT_MS=120000 -> 自动按读写分级升级
  const readLegacy = resolveTimeoutPolicy({ access: 'read', runnerTimeoutMs: LEGACY_DEFAULT_CODEX_TIMEOUT_MS, timeoutFromEnv: true })
  assert.equal(readLegacy.idleMs, READ_IDLE_TIMEOUT_MS)
  assert.equal(readLegacy.maxWallMs, READ_MAX_WALL_MS)
  assert.equal(readLegacy.sharedBudget, false)

  const fullLegacy = resolveTimeoutPolicy({ access: 'full', runnerTimeoutMs: LEGACY_DEFAULT_CODEX_TIMEOUT_MS, timeoutFromEnv: true })
  assert.equal(fullLegacy.idleMs, WRITE_IDLE_TIMEOUT_MS)
  assert.equal(fullLegacy.toolIdleMs, WRITE_TOOL_IDLE_TIMEOUT_MS)
  assert.equal(fullLegacy.maxWallMs, WRITE_MAX_WALL_MS)
  assert.equal(fullLegacy.sharedBudget, false)

  // 2) 用户显式配置自定义值 CODEX_TIMEOUT_MS=43210 -> 原样保留
  const customEnv = resolveTimeoutPolicy({ access: 'full', runnerTimeoutMs: 43_210, timeoutFromEnv: true })
  assert.equal(customEnv.maxWallMs, 43_210)
  assert.equal(customEnv.idleMs, 43_210)
  assert.equal(customEnv.sharedBudget, true)

  // 3) 请求级显式 timeoutMs: 50 -> 严格遵守 50ms，不被拉长
  const shortExplicit = resolveTimeoutPolicy({ access: 'full', explicitRequestTimeoutMs: 50, runnerTimeoutMs: 120_000, timeoutFromEnv: true })
  assert.equal(shortExplicit.maxWallMs, 50)
  assert.equal(shortExplicit.queueMs, 50)
  assert.equal(shortExplicit.sharedBudget, true)
})

test('双计时器与实时活动续命：活跃长任务不误杀、静默空闲超时、垃圾/错误刷屏不续命、硬上限保留进度元数据', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'kairo-dual-timer-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  // 1) 活跃长任务：idleTimeoutMs=700ms, maxWallMs=5000ms，每 300ms 吐一次有效事件，总耗时 1250ms > 700ms 仍顺利完成
  const activeCli = writeMockCodexCli(dir, 'active-cli', `
    const emit = o => process.stdout.write(JSON.stringify(o) + '\\n');
    emit({ type: 'thread.started', thread_id: 'th_active_1' });
    emit({ type: 'turn.started' });
    setTimeout(() => emit({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: '我按可旋转的 3D 球体来做，打包成离线网页。' } }), 250);
    setTimeout(() => emit({ type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'node -v; Get-Location' } }), 550);
    setTimeout(() => emit({ type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'node -v; Get-Location' } }), 750);
    setTimeout(() => emit({ type: 'item.completed', item: { id: 'f1', type: 'file_change', changes: { 'data/artifacts/t1/index.html': { type: 'add' } } } }), 950);
    setTimeout(() => {
      emit({ type: 'item.completed', item: { id: 'm2', type: 'agent_message', phase: 'final_answer', text: '原型已完成' } });
      emit({ type: 'turn.completed' });
      process.exit(0);
    }, 1150);
  `)
  const events: AgentProgress[] = []
  const activeRunner = new CodexRunner({ bin: activeCli, timeoutMs: LEGACY_DEFAULT_CODEX_TIMEOUT_MS, timeoutFromEnv: true })
  const resActive = await activeRunner.run({
    prompt: '做原型', contextData: {}, cwd: dir, access: 'full',
    idleTimeoutMs: 700, maxWallMs: 5_000,
    onProgress: ev => events.push(ev),
  })
  assert.equal(resActive.ok, true)
  assert.equal(resActive.text, '原型已完成')
  assert.equal(resActive.sessionId, 'th_active_1')
  assert.ok(events.some(e => e.note?.includes('3D 球体')), '必须实时收到中文阶段播报')
  assert.equal(events.at(-1)!.note, '我按可旋转的 3D 球体来做，打包成离线网页。', '后续命令执行绝不能覆盖掉 Codex 亲口说的人话播报')
  assert.ok(events.some(e => e.steps?.some(s => s.includes('检查完本机运行环境'))), '命令应翻译成人类可读步骤而非机械第N步')
  assert.ok(events.some(e => e.steps?.some(s => s.includes('index.html'))), '文件变更应展示安全文件名')
  assert.ok(events.some(e => e.completedSteps >= 2), '必须实时累计已完成步数')

  // 2) 持续活动但达到硬上限 maxWallMs=1100ms -> wall_timeout 且保留 sessionId 和 completedSteps
  const wallCli = writeMockCodexCli(dir, 'wall-cli', `
    const emit = o => process.stdout.write(JSON.stringify(o) + '\\n');
    emit({ type: 'thread.started', thread_id: 'th_wall_1' });
    emit({ type: 'turn.started' });
    let n = 0;
    setInterval(() => {
      n++;
      emit({ type: 'item.completed', item: { id: 'step_' + n, type: 'command_execution' } });
    }, 150);
  `)
  const wallRunner = new CodexRunner({ bin: wallCli, timeoutMs: LEGACY_DEFAULT_CODEX_TIMEOUT_MS, timeoutFromEnv: true })
  const resWall = await wallRunner.run({
    prompt: '长任务', contextData: {}, cwd: dir, access: 'full',
    idleTimeoutMs: 700, maxWallMs: 1_100,
  })
  assert.equal(resWall.ok, false)
  assert.equal(resWall.failureKind, 'wall_timeout')
  assert.equal(resWall.sessionId, 'th_wall_1')
  assert.ok((resWall.progress?.completedSteps ?? 0) >= 2, '硬上限超时必须保留已执行步数')

  // 3) 持续输出 stderr、非法 JSON 和重复 error 事件 -> 绝不能续命空闲超时，必须触发 idle_timeout
  const noiseCli = writeMockCodexCli(dir, 'noise-cli', `
    process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'th_noise' }) + '\\n');
    setInterval(() => {
      process.stderr.write('reconnecting...\\n');
      process.stdout.write('not-json-line\\n');
      process.stdout.write(JSON.stringify({ type: 'error', message: 'retrying' }) + '\\n');
    }, 100);
  `)
  const noiseRunner = new CodexRunner({ bin: noiseCli, timeoutMs: LEGACY_DEFAULT_CODEX_TIMEOUT_MS, timeoutFromEnv: true })
  const t0 = Date.now()
  const resNoise = await noiseRunner.run({
    prompt: '卡住任务', contextData: {}, cwd: dir, access: 'full',
    idleTimeoutMs: 550, maxWallMs: 10_000,
  })
  assert.equal(resNoise.ok, false)
  assert.equal(resNoise.failureKind, 'idle_timeout')
  assert.ok(Date.now() - t0 < 6_000, '垃圾输出绝不能把空闲超时无限续命到硬上限')
})

test('RunnerPool 熔断隔离、显式短超时与写任务期间员工读槽并发不卡死', async () => {
  // 1) 连续 3 次 wall_timeout / idle_timeout 不触发网络熔断；连续 3 次 network 正常熔断
  let mode: 'wall' | 'network' = 'wall'
  const pool = new RunnerPool({
    getRunner: () => ({
      async run() {
        if (mode === 'wall') return { ok: false, text: '', error: '执行超时', failureKind: 'wall_timeout' as const }
        return { ok: false, text: '', error: 'fetch failed', failureKind: 'network' as const }
      },
    }),
    failureThreshold: 3,
    cooldownMs: 60_000,
  })
  for (let i = 0; i < 4; i++) {
    const r = await pool.run({ prompt: 'p', contextData: {}, cwd: '.', access: 'full' })
    assert.equal(r.failureKind, 'wall_timeout')
  }
  assert.equal(pool.snapshot().engines.default.state, 'closed', '写任务硬上限超时绝不能误触网络熔断')

  mode = 'network'
  for (let i = 0; i < 3; i++) {
    await pool.run({ prompt: 'p', contextData: {}, cwd: '.', access: 'read' })
  }
  assert.equal(pool.snapshot().engines.default.state, 'open', '明确网络错误仍应正常熔断')

  // 2) 写任务占用槽位 1 期间，员工紧急读任务立刻占用槽位 2 完成；显式 timeoutMs: 50 实际执行不被 100ms 队列门槛误拒
  const writeGate = Promise.withResolvers<void>()
  let writeStarted = false
  let shortRan = false
  const pool2 = new RunnerPool({
    maxGlobal: 2,
    maxWrite: 1,
    getRunner: () => ({
      async run(req) {
        if (req.access === 'full') {
          writeStarted = true
          await writeGate.promise
          return { ok: true, text: 'write-done' }
        }
        if (req.timeoutMs !== undefined && req.timeoutMs <= 80) {
          shortRan = true
          return { ok: false, text: '', error: '执行超时', failureKind: 'wall_timeout' as const }
        }
        return { ok: true, text: 'urgent-read-done' }
      },
    }),
  })
  const wJob = pool2.run({ prompt: 'build', contextData: {}, cwd: '.', access: 'full' })
  while (!writeStarted) await delay(5)
  const rJob = await pool2.run({ prompt: 'urgent', contextData: {}, cwd: '.', access: 'read', priority: 'urgent' })
  assert.equal(rJob.ok, true)
  assert.equal(rJob.text, 'urgent-read-done')
  const sJob = await pool2.run({ prompt: 'short', contextData: {}, cwd: '.', access: 'read', timeoutMs: 50 })
  assert.equal(shortRan, true, '显式 timeoutMs: 50 必须进入执行而非直接排队超时')
  assert.equal(sJob.failureKind, 'wall_timeout')
  writeGate.resolve()
  assert.equal((await wJob).text, 'write-done')
})

test('实时进度脱敏过滤 + 飞书思考卡节流刷新且终态不被迟到进度覆盖', async t => {
  // 1) 脱敏规则验证（完整保留自然中文句，严格拦截路径/密钥/代码/URL）
  assert.equal(
    sanitizeProgressSnippet('球体已做好，支持拖动、暂停、复位和三种配色。我会用本机浏览器检查显示效果和交互。'),
    '球体已做好，支持拖动、暂停、复位和三种配色。我会用本机浏览器检查显示效果和交互。',
  )
  assert.equal(sanitizeProgressSnippet('读取 C:\\Users\\kami\\.env 完毕'), undefined)
  assert.equal(sanitizeProgressSnippet('密钥 sk-1234567890abcdefghij'), undefined)
  assert.equal(sanitizeProgressSnippet('```html\n<div>hi</div>\n```'), undefined)
  assert.equal(sanitizeProgressSnippet('打开 https://internal.example.com/secret'), undefined)

  // 2) BossDesk 端到端实时进度 + 迟到 patchRawCard 绝不覆盖最终回复
  const store = new Store(':memory:')
  t.after(() => store.close())
  const patchedCards: Array<{ body: string, retry?: boolean }> = []
  const slowPatchGate = Promise.withResolvers<void>()
  let delayedFirstProgress = false
  const desktopStages: string[] = []

  const transport: FeishuTransport = {
    async start() {},
    async sendText() { return { status: 'accepted' } },
    async sendCard() { return 'om_card' },
    async patchCard() { return { status: 'accepted' } },
    async sendRawCard() { return 'om_thinking_1' },
    async patchRawCard(_id, card, retry) {
      const json = JSON.stringify(card)
      if (!retry && !delayedFirstProgress) {
        delayedFirstProgress = true
        await slowPatchGate.promise
      }
      patchedCards.push({ body: json, retry })
    },
  }
  const app = new BossAgentApp(store, {
    async run(req) {
      req.onProgress?.({ phase: 'executing', completedSteps: 1, at: Date.now(), summary: '正在编写原型页面' })
      await delay(20)
      req.onProgress?.({ phase: 'editing', completedSteps: 3, at: Date.now(), summary: '正在检查输出文件' })
      // 模拟慢进度 patch 仍在途中时，任务结束释放
      setTimeout(() => slowPatchGate.resolve(), 30)
      return { ok: true, text: '最终正式回复内容' }
    },
  }, transport, { bossOpenId: 'ou_boss', codexAccess: 'full' }, reason => {
    if (reason === 'thinking' && app.getThinkingState()?.stage) {
      desktopStages.push(app.getThinkingState()!.stage)
    }
  })

  await app.handleIncomingMessage({ messageId: 'm-prog-1', openId: 'ou_boss', chatType: 'p2p', text: '帮我整理下页面结构' })
  assert.ok(desktopStages.some(s => s.includes('正在编写原型页面') || s.includes('正在检查输出文件')), '桌面端 thinking.stage 必须实时同步进度')
  assert.ok(patchedCards.length >= 1)
  assert.match(patchedCards.at(-1)!.body, /最终正式回复内容/, '最后一次落到飞书卡片的必须是最终回复，绝不能被迟到进度覆盖')
})

test('「发给我」受控文件交付闭环：校验拦截越界/密钥/伪图/符号链接、Outbox 离线补发同 UUID、群聊与切换老板拦截', async t => {
  const base = mkdtempSync(join(tmpdir(), 'kairo-art-base-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const store = new Store(':memory:', base)
  t.after(() => store.close())

  // 1) 单元测试校验器：合法 HTML + 真实 PNG 通过；越界/密钥/伪图/.env/符号链接全部拦截
  assert.equal(wantsBossFileDelivery('控制我的电脑，给我建立原型，小demo超快工作量，发给我'), true)
  assert.equal(wantsBossFileDelivery('生成一首轻快音乐，发送给飞书'), true)
  const artDir = createTurnArtifactDir(base, 'unit_check')
  writeFileSync(join(artDir, 'index.html'), '<!doctype html><h1>Demo</h1>', 'utf8')
  const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])
  writeFileSync(join(artDir, 'preview.png'), validPng)
  writeFileSync(join(artDir, 'bgm.mp3'), Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'), Buffer.alloc(16)]))
  writeFileSync(join(artDir, 'bad.mp3'), Buffer.from('not-an-mp3-file'))
  writeFileSync(join(artDir, 'fake.png'), Buffer.from('not-a-png'))
  writeFileSync(join(artDir, 'leak.html'), '<h1>FEISHU_APP_SECRET=supersecret</h1>', 'utf8')
  writeFileSync(join(artDir, 'bad.ps1'), 'whoami', 'utf8')
  const outsideFile = join(base, 'outside.txt')
  writeFileSync(outsideFile, 'secret outside')
  let symlinkCreated = false
  try {
    symlinkSync(outsideFile, join(artDir, 'link.txt'))
    symlinkCreated = true
  } catch { /* Windows 无开发者模式可能无权建符号链接，跳过该项断言 */ }

  const namesToTest = ['bad.mp3', '../outside.txt', 'fake.png', 'leak.html', 'bad.ps1', ...(symlinkCreated ? ['link.txt'] : []), 'index.html', 'preview.png', 'bgm.mp3']
  const checked = validateAndSnapshotArtifacts(artDir, namesToTest, false)
  assert.deepEqual(checked.valid.map(v => v.name), ['index.html', 'preview.png', 'bgm.mp3'])
  assert.ok(checked.rejected.some(r => r.name === 'bad.mp3' && r.reason.includes('音频')))
  assert.ok(checked.rejected.some(r => r.name === '../outside.txt'))
  assert.ok(checked.rejected.some(r => r.name === 'fake.png'))
  assert.ok(checked.rejected.some(r => r.name === 'leak.html'))
  assert.ok(checked.rejected.some(r => r.name === 'bad.ps1'))
  if (symlinkCreated) assert.ok(checked.rejected.some(r => r.name === 'link.txt'))

  // 2) 全链路飞书私聊交付 + 断网补发复用同一 UUID（不重跑模型）+ 群聊伪造交付块绝不发送
  let feishuOnline = false
  const sentFiles: Array<{ to: string, name: string, uuid?: string }> = []
  const sentImages: Array<{ to: string, key: string, uuid?: string }> = []
  const sentTexts: Array<{ to: string, text: string }> = []
  let runnerCalls = 0
  const runner: AgentRunner = {
    async run(req) {
      runnerCalls++
      const dirMatch = req.prompt.match(/写入本轮独立目录：([^\r\n]+)/)
      if (dirMatch) {
        mkdirSync(dirMatch[1], { recursive: true })
        writeFileSync(join(dirMatch[1], 'index.html'), '<!doctype html><title>Demo</title>', 'utf8')
        writeFileSync(join(dirMatch[1], 'preview.png'), validPng)
      }
      return {
        ok: true,
        text: '原型已生成。\n```boss-delivery\n{"files":[{"name":"index.html"},{"name":"preview.png"}]}\n```',
      }
    },
  }
  const transport: FeishuTransport = {
    async start() {},
    async sendText(to, text) { sentTexts.push({ to, text }); return { status: 'accepted' } },
    async sendCard() { return 'om_card' },
    async patchCard() { return { status: 'accepted' } },
    async uploadImage() { return feishuOnline ? 'img_key_1' : undefined },
    async sendImage(to, key, opts) {
      if (!feishuOnline) return { status: 'retryable', reason: '离线' }
      sentImages.push({ to, key, uuid: opts?.uuid })
      return { status: 'accepted', remoteId: 'om_img_1' }
    },
    async sendFile(to, _buf, name, opts) {
      if (!feishuOnline) return { status: 'retryable', reason: '离线' }
      sentFiles.push({ to, name, uuid: opts?.uuid })
      return { status: 'accepted', remoteId: 'om_file_1' }
    },
  }
  const app = new BossAgentApp(store, runner, transport, { bossOpenId: 'ou_boss', codexAccess: 'full' })

  // 2a) 群聊（非 p2p）即使包含交付词与交付块，绝不发送任何文件
  await app.handleIncomingMessage({ messageId: 'grp-1', openId: 'ou_boss', chatType: 'group', text: '做个demo发给我' })
  assert.equal(sentFiles.length, 0)
  assert.equal(app.outbox.list('ou_boss', ['pending', 'retry_wait', 'accepted']).length, 0)
  assert.doesNotMatch(sentTexts.at(-1)!.text, /boss-delivery/, 'boss-delivery 结构化声明必须从聊天正文剥离')

  // 2b) 飞书私聊 p2p，离线时进入 Outbox retry_wait，回复诚实说明「恢复后自动补发」
  await app.handleIncomingMessage({ messageId: 'p2p-1', openId: 'ou_boss', chatType: 'p2p', text: '控制我的电脑做个小demo发给我' })
  assert.match(sentTexts.at(-1)!.text, /恢复后自动补发/)
  const outItems = app.outbox.list('ou_boss', ['retry_wait'])
  assert.equal(outItems.length, 2)
  const expectedUuids = new Set(outItems.map(i => i.requestUuid))

  // 恢复在线并补发 -> 只重发 Outbox 附件、复用同一 UUID、绝不重跑模型
  const callsBeforeDrain = runnerCalls
  feishuOnline = true
  await app.drainOutbox({ ignoreSchedule: true })
  assert.equal(runnerCalls, callsBeforeDrain, '文件补发绝不能重跑 Codex 模型')
  assert.equal(sentFiles.length, 1)
  assert.equal(sentFiles[0].name, 'index.html')
  assert.equal(sentImages.length, 1)
  assert.ok(expectedUuids.has(sentFiles[0].uuid!))
  assert.ok(expectedUuids.has(sentImages[0].uuid!))

  // 3) 切换老板身份后，旧老板的待发 boss_artifact 被拦截绝不发给新老板
  feishuOnline = false
  await app.handleIncomingMessage({ messageId: 'p2p-2', openId: 'ou_boss', chatType: 'p2p', text: '再做个原型发给我' })
  const pendingArt = app.outbox.list('ou_boss', ['retry_wait'])
  assert.ok(pendingArt.length >= 1)
  const appOtherBoss = new BossAgentApp(store, runner, transport, { bossOpenId: 'ou_new_boss', codexAccess: 'full' })
  feishuOnline = true
  const rejectedRes = await appOtherBoss.deliverOutboxItem(pendingArt[0], true)
  assert.equal(rejectedRes.status, 'rejected')
})

test('写任务超时优雅降级、回复「继续」检查点续接与崩溃恢复不自动重放写任务', async t => {
  const base = mkdtempSync(join(tmpdir(), 'kairo-resume-base-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const store = new Store(':memory:', base)
  t.after(() => store.close())

  const sentTexts: string[] = []
  const sentFiles: string[] = []
  const seenPrompts: string[] = []
  let round = 0
  const app = new BossAgentApp(store, {
    async run(req) {
      round++
      seenPrompts.push(JSON.stringify(req.contextData))
      const dirMatch = req.prompt.match(/写入本轮独立目录：([^\r\n]+)/)
      if (round === 1) {
        if (dirMatch) {
          mkdirSync(dirMatch[1], { recursive: true })
          writeFileSync(join(dirMatch[1], 'index.html'), '<!doctype html><p>partial</p>', 'utf8')
        }
        return {
          ok: false,
          text: '',
          error: '执行超时',
          failureKind: 'wall_timeout',
          sessionId: 'sess_interrupted_1',
          progress: { completedSteps: 6, lastStage: '正在编写原型页面', elapsedMs: 900_000, lastActivityAt: Date.now() },
        }
      }
      if (dirMatch) {
        writeFileSync(join(dirMatch[1], 'index.html'), '<!doctype html><p>complete</p>', 'utf8')
      }
      return {
        ok: true,
        text: '已接着完成剩余部分并生成最终原型。\n```boss-delivery\n{"files":[{"name":"index.html"}]}\n```',
      }
    },
  }, {
    async start() {},
    async sendText(_to, text) { sentTexts.push(text); return { status: 'accepted' } },
    async sendCard() { return 'om_c' },
    async patchCard() { return { status: 'accepted' } },
    async sendFile(_to, _buf, name) { sentFiles.push(name); return { status: 'accepted', remoteId: 'om_f' } },
  }, { bossOpenId: 'ou_boss', codexAccess: 'full' })

  await app.handleIncomingMessage({ messageId: 'm-wall-1', openId: 'ou_boss', chatType: 'p2p', text: '控制我的电脑做个原型发给我' })
  assert.match(sentTexts.at(-1)!, /已完成 6 步/)
  assert.match(sentTexts.at(-1)!, /index\.html/)
  assert.match(sentTexts.at(-1)!, /回复「继续」/)
  assert.equal(sentFiles.length, 0, '超时半成品绝不自动发送')

  // 老板回复「继续」 -> 续接已有成果目录并交付完成
  await app.handleIncomingMessage({ messageId: 'm-wall-2', openId: 'ou_boss', chatType: 'p2p', text: '继续' })
  assert.match(seenPrompts[1], /已完成 6 步/)
  assert.match(seenPrompts[1], /index\.html/)
  assert.deepEqual(sentFiles, ['index.html'])
  assert.match(sentTexts.at(-1)!, /已通过飞书发送：index\.html/)

  // 崩溃恢复：老板写任务若已启动过（attempts > 0），启动恢复不得自动重放，应标记 needs_review
  const inbox = new Inbox(store.db)
  const outbox = new Outbox(store.db)
  const { item } = inbox.accept({
    ownerId: 'ou_boss', provider: 'feishu', accountId: 'feishu', externalId: 'crash-write-1', actorId: 'ou_boss',
    payload: { messageId: 'crash-write-1', openId: 'ou_boss', chatType: 'p2p', text: '控制我的电脑重构项目' },
  })
  inbox.claim(item.id, 60_000) // attempts = 1, state = processing
  let replayed = 0
  await runStartupRecovery({
    ownerId: 'ou_boss',
    store,
    inbox,
    outbox,
    preventBossWriteReplay: true,
    resumeDecidedCard: async () => {},
    replayFeishuInbox: async () => { replayed++ },
  })
  assert.equal(replayed, 0, '已启动过的老板写任务崩溃恢复时绝不能自动重放')
  assert.equal(inbox.getById(item.id)!.state, 'needs_review')

  // parseBossDelivery 纯字符串解析兼容校验
  const p = parseBossDelivery('说明正文\n```boss-delivery\n{"files":["a.html",{"name":"b.png"}]}\n```')
  assert.equal(p.reply, '说明正文')
  assert.deepEqual(p.declaredNames, ['a.html', 'b.png'])
})
