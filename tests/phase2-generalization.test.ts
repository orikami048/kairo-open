import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { validateAndSnapshotArtifacts } from '../src/app/artifacts.ts'
import type { AgentRunner, AgentTurnRequest } from '../src/codex.ts'
import { mightBeBossDispatchRequest } from '../src/dispatch/intent.ts'
import { isSkillCaptureRequest } from '../src/extensions/skill-capture.ts'
import type { FeishuTransport } from '../src/feishu.ts'
import { BossAgentApp } from '../src/main.ts'
import { Store } from '../src/store.ts'

test('Phase 2: 老板协同派发去掉硬编码动词白名单，自然说法交由 Agent 判断，保留假设提问与隐私护栏', async t => {
  assert.equal(mightBeBossDispatchRequest('同步一下Xu明早十点复盘'), true)
  assert.equal(mightBeBossDispatchRequest('小李那边对完账跟我说声'), true)
  assert.equal(mightBeBossDispatchRequest('如果我让你同步Xu，这个流程怎么处理？'), false)
  assert.equal(mightBeBossDispatchRequest('假如我让你通知小王，会发生什么？'), false)
  assert.equal(mightBeBossDispatchRequest('不要记住，找Xu聊聊'), false)
  assert.equal(mightBeBossDispatchRequest('/brief'), false)

  const store = new Store(':memory:')
  t.after(() => store.close())
  store.setPersonName('ou_xu', 'Xu', 'manual')
  const rawCards: Array<{ to: string, card: unknown }> = []
  const transport: FeishuTransport = {
    async start() {},
    async sendText() { return { status: 'accepted' } },
    async sendCard() { return 'om_card' },
    async patchCard() { return { status: 'accepted' } },
    async sendRawCard(to, card) { rawCards.push({ to, card }); return 'om_raw_' + rawCards.length },
    async patchRawCard() {},
  }
  const seenPrompts: string[] = []
  const runner: AgentRunner = {
    async run(req) {
      seenPrompts.push(req.prompt)
      return {
        ok: true,
        text: '好的，马上帮您同步 Xu。\n```boss-dispatch\n{"title":"明早复盘","mode":"ack","targets":["Xu"],"message":"明早十点复盘，请确认收到。"}\n```',
      }
    },
  }
  const app = new BossAgentApp(store, runner, transport, { bossOpenId: 'ou_boss', appAccountId: 'cli_p2' })
  await app.handleIncomingMessage({ messageId: 'm_p2_1', openId: 'ou_boss', chatType: 'p2p', text: '同步一下Xu明早十点复盘' })
  assert.match(seenPrompts[0], /boss-dispatch/)
  assert.equal(app.dispatch.listActive().length, 1)
  assert.ok(rawCards.some(c => c.to === 'ou_xu'))
})

test('Phase 2: 飞书私聊常驻文件交付能力（不靠「发给我」词表）+ 支持 OOXML 办公文档且拒伪造 + 无文件时自动清理空目录', async t => {
  const base = mkdtempSync(join(tmpdir(), 'kairo-p2-art-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const store = new Store(':memory:', base)
  t.after(() => store.close())

  // 1) OOXML 严格 Central Directory 结构 + 内部 XML 密钥校验（兼容 data descriptor，fail-closed）
  const makeZip = (entries: Array<{ name: string, content: string, dataDescriptor?: boolean }>) => {
    const localParts: Buffer[] = []
    const cdParts: Buffer[] = []
    let offset = 0
    for (const e of entries) {
      const nameBuf = Buffer.from(e.name, 'utf8')
      const dataBuf = Buffer.from(e.content, 'utf8')
      const hdr = Buffer.alloc(30)
      hdr.writeUInt32LE(0x04034b50, 0)
      hdr.writeUInt16LE(20, 4)
      hdr.writeUInt16LE(e.dataDescriptor ? 0x08 : 0, 6)
      hdr.writeUInt16LE(0, 8)
      hdr.writeUInt32LE(e.dataDescriptor ? 0 : dataBuf.length, 18)
      hdr.writeUInt32LE(e.dataDescriptor ? 0 : dataBuf.length, 22)
      hdr.writeUInt16LE(nameBuf.length, 26)
      hdr.writeUInt16LE(0, 28)
      localParts.push(hdr, nameBuf, dataBuf)

      const cd = Buffer.alloc(46)
      cd.writeUInt32LE(0x02014b50, 0)
      cd.writeUInt16LE(20, 4)
      cd.writeUInt16LE(20, 6)
      cd.writeUInt16LE(e.dataDescriptor ? 0x08 : 0, 8)
      cd.writeUInt16LE(0, 10)
      cd.writeUInt32LE(dataBuf.length, 20)
      cd.writeUInt32LE(dataBuf.length, 24)
      cd.writeUInt16LE(nameBuf.length, 28)
      cd.writeUInt32LE(offset, 42)
      cdParts.push(cd, nameBuf)
      offset += hdr.length + nameBuf.length + dataBuf.length
    }
    const cdBuf = Buffer.concat(cdParts)
    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(0x06054b50, 0)
    eocd.writeUInt16LE(entries.length, 8)
    eocd.writeUInt16LE(entries.length, 10)
    eocd.writeUInt32LE(cdBuf.length, 12)
    eocd.writeUInt32LE(offset, 16)
    return Buffer.concat([...localParts, cdBuf, eocd])
  }
  const validXlsx = makeZip([
    { name: '[Content_Types].xml', content: '<Types/>', dataDescriptor: true },
    { name: 'xl/workbook.xml', content: '<workbook>销售汇总</workbook>', dataDescriptor: true },
  ])
  const emptyZipAsXlsx = makeZip([{ name: 'random.txt', content: 'not office' }])
  const leakyXlsx = makeZip([
    { name: '[Content_Types].xml', content: '<Types/>', dataDescriptor: true },
    { name: 'xl/sharedStrings.xml', content: '<si>FEISHU_APP_SECRET=supersecret123</si>', dataDescriptor: true },
  ])
  const checkDir = join(base, 'check')
  mkdirSync(checkDir, { recursive: true })
  writeFileSync(join(checkDir, 'report.xlsx'), validXlsx)
  writeFileSync(join(checkDir, 'empty.xlsx'), emptyZipAsXlsx)
  writeFileSync(join(checkDir, 'leaky.xlsx'), leakyXlsx)
  writeFileSync(join(checkDir, 'fake.xlsx'), Buffer.from('not-a-zip-xlsx'))
  const checked = validateAndSnapshotArtifacts(checkDir, ['report.xlsx', 'empty.xlsx', 'leaky.xlsx', 'fake.xlsx'], false)
  assert.deepEqual(checked.valid.map(v => v.name), ['report.xlsx'])
  assert.equal(checked.rejected.length, 3)
  assert.ok(checked.rejected.some(r => r.name === 'empty.xlsx' && r.reason.includes('结构无效')))
  assert.ok(checked.rejected.some(r => r.name === 'leaky.xlsx' && r.reason.includes('密钥')))
  assert.ok(checked.rejected.some(r => r.name === 'fake.xlsx' && r.reason.includes('办公文档')))

  // 2) 老板未说「发给我」，只说「整理月度汇总表我看下」，Agent 写出 .xlsx 并声明 boss-delivery 即自动交付
  const sentFiles: string[] = []
  let lastDir = ''
  const transport: FeishuTransport = {
    async start() {},
    async sendText() { return { status: 'accepted' } },
    async sendCard() { return 'om_c' },
    async patchCard() { return { status: 'accepted' } },
    async sendFile(_to, _buf, name) { sentFiles.push(name); return { status: 'accepted', remoteId: 'om_f' } },
  }
  let turnNo = 0
  const runner: AgentRunner = {
    async run(req) {
      turnNo++
      const m = req.prompt.match(/写入本轮独立目录：([^\r\n]+)/)
      assert.ok(m, '飞书私聊写权限下应常驻提供交付目录')
      lastDir = m[1]
      if (turnNo === 1) {
        writeFileSync(join(lastDir, 'monthly.xlsx'), validXlsx)
        return { ok: true, text: '已生成月度汇总表。\n```boss-delivery\n{"files":[{"name":"monthly.xlsx"}]}\n```' }
      }
      return { ok: true, text: '今天天气不错，不需要生成文件。' }
    },
  }
  const app = new BossAgentApp(store, runner, transport, { bossOpenId: 'ou_boss', codexAccess: 'full' })
  await app.handleIncomingMessage({ messageId: 'm_xlsx_1', openId: 'ou_boss', chatType: 'p2p', text: '把本月销售数据整理成表格我看下' })
  assert.deepEqual(sentFiles, ['monthly.xlsx'])

  // 普通聊天不产出文件 -> 绝不误发且自动清理空目录
  await app.handleIncomingMessage({ messageId: 'm_chat_2', openId: 'ou_boss', chatType: 'p2p', text: '今天工作重点是什么？' })
  assert.deepEqual(sentFiles, ['monthly.xlsx'])
  assert.equal(existsSync(lastDir), false, '未使用的新建交付目录应自动清理')
})

test('Phase 2: 自然续接中断任务（不限字面「继续」）、目录严格隔离与检查点不被插队问答误删 + 技能负向规则对称', async t => {
  assert.equal(isSkillCaptureRequest('以后遇到这类供应商报价都按这套流程办'), true)
  assert.equal(isSkillCaptureRequest('帮我看看这份材料'), false)
  // P1-05 回归：所有新增对象词与动词在否定/咨询句下均必须拒绝
  assert.equal(isSkillCaptureRequest('不要创建工作流'), false)
  assert.equal(isSkillCaptureRequest('不要生成SOP'), false)
  assert.equal(isSkillCaptureRequest('别保存为工作流'), false)
  assert.equal(isSkillCaptureRequest('如何创建SOP？'), false)
  assert.equal(isSkillCaptureRequest('不要固化成技能'), false)

  const base = mkdtempSync(join(tmpdir(), 'kairo-p2-cp-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const store = new Store(':memory:', base)
  t.after(() => store.close())
  const seenContexts: Array<Record<string, unknown>> = []
  const seenArtifactDirs: string[] = []
  const sentFiles: string[] = []
  let turnNo = 0
  const transport: FeishuTransport = {
    async start() {},
    async sendText() { return { status: 'accepted' } },
    async sendCard() { return 'om_c' },
    async patchCard() { return { status: 'accepted' } },
    async sendFile(_to, _buf, name) { sentFiles.push(name); return { status: 'accepted', remoteId: 'om_f' } },
  }
  const runner: AgentRunner = {
    async run(req: AgentTurnRequest) {
      turnNo++
      seenContexts.push(req.contextData as Record<string, unknown>)
      const dirMatch = req.prompt.match(/写入本轮独立目录：([^\r\n]+)/)
      if (dirMatch) seenArtifactDirs.push(dirMatch[1])
      if (turnNo === 1) {
        if (dirMatch) writeFileSync(join(dirMatch[1], 'index.html'), '<h1>Task A</h1>', 'utf8')
        return {
          ok: false, text: '', error: '执行超时', failureKind: 'wall_timeout',
          progress: { completedSteps: 3, lastStage: '已写完初版页面', elapsedMs: 180000, lastActivityAt: Date.now() },
        }
      }
      if (turnNo === 2) {
        // 插队问一个普通无关问题（带“发给我”也不应把 Task A 的 index.html 错发出去！）
        return { ok: true, text: '今天下午三点开会。' }
      }
      return { ok: true, text: '已按原检查点续接完成。' }
    },
  }
  const app = new BossAgentApp(store, runner, transport, { bossOpenId: 'ou_boss', codexAccess: 'full' })
  await app.handleIncomingMessage({ messageId: 'm_cp_1', openId: 'ou_boss', chatType: 'p2p', text: '做一个产品介绍页' })
  // P1-02 + P1-03 回归：插队问答必须使用独立新目录、不误发 Task A 的遗留文件，且不清除 Task A 的待续接检查点
  await app.handleIncomingMessage({ messageId: 'm_cp_2', openId: 'ou_boss', chatType: 'p2p', text: '顺便发给我今天下午几点开会' })
  assert.notEqual(seenArtifactDirs[1], seenArtifactDirs[0], '非显式续接任务必须分配全新独立交付目录')
  assert.equal(sentFiles.length, 0, '插队新任务绝不能误发上一中断任务的遗留文件')
  const cpCtx = seenContexts[1].interruptedTask as { originalQuestion?: string, completedSteps?: number, previousArtifactDir?: string } | undefined
  assert.ok(cpCtx, '普通对话也应收到中断任务的只读背景')
  assert.equal(cpCtx.originalQuestion, '做一个产品介绍页')
  assert.equal(cpCtx.completedSteps, 3)
  assert.equal(cpCtx.previousArtifactDir, seenArtifactDirs[0])

  // 插队问答完成后再说「继续」，原检查点依然完整可续接并复用原目录
  await app.handleIncomingMessage({ messageId: 'm_cp_3', openId: 'ou_boss', chatType: 'p2p', text: '继续' })
  assert.equal(seenArtifactDirs[2], seenArtifactDirs[0], '显式「继续」应复用原中断任务目录')
})

test('Phase 2: 员工协同回复交由秘书 Agent 语义判定状态（无死板关键词），且保留 task 反口头交差硬锁', async t => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  store.setPersonName('ou_emp', '小陈', 'manual')
  const bossNotices: string[] = []
  let rawCardSeq = 0
  const transport: FeishuTransport = {
    async start() {},
    async sendText(to, text) { if (to === 'ou_boss') bossNotices.push(text); return { status: 'accepted' } },
    async sendCard() { return 'om_c' },
    async patchCard() { return { status: 'accepted' } },
    async sendRawCard() { return 'om_raw_' + (++rawCardSeq) },
    async patchRawCard() {},
  }
  let agentDecision: Record<string, unknown> = {
    action: 'archive',
    reply: '收到，已同步卡点给老板。',
    summary: '对方负责人出差下周才能签字',
    dispatchStatus: 'blocked',
    dispatchSummary: '对方负责人出差，下周三前无法签字',
  }
  const seenContexts: Array<Record<string, unknown>> = []
  const app = new BossAgentApp(store, {
    async run(req) {
      seenContexts.push(req.contextData as Record<string, unknown>)
      return { ok: true, text: '```staff-decision\n' + JSON.stringify(agentDecision) + '\n```' }
    },
  }, transport, { bossOpenId: 'ou_boss', appAccountId: 'cli_p2_staff' })

  const snap = await app.dispatch.createDirectTracked({
    employeeOpenId: 'ou_emp',
    displayName: '小陈',
    text: '请跟进合同签字并在今天内回传扫描件',
    mode: 'task',
    title: '跟进合同签字',
  })

  // 1) 无任何旧卡点关键词（不含"卡住/阻塞/无法/做不了"），全靠 Agent 语义判为 blocked
  await app.handleIncomingMessage({
    messageId: 'm_emp_1',
    openId: 'ou_emp',
    chatType: 'p2p',
    text: '对方老板出国了，下周三回来才能盖章',
  })
  assert.ok((seenContexts[0] as { activeDispatch?: { title?: string } }).activeDispatch?.title === '跟进合同签字')
  const afterBlocked = app.dispatch.getSnapshot(snap.dispatch.id)!
  assert.equal(afterBlocked.targets[0].status, 'blocked')
  assert.ok(bossNotices.some(n => n.includes('卡点') && n.includes('下周三')))

  // 2) 反口头交差硬锁：Agent 误判 completed 但员工未附任何文件/链接 -> task 模式仍降级为 replied 不自动结单
  const snap2 = await app.dispatch.createDirectTracked({
    employeeOpenId: 'ou_emp',
    displayName: '小陈',
    text: '把对账单发过来',
    mode: 'task',
    title: '提交对账单',
  })
  agentDecision = {
    action: 'archive',
    reply: '收到。',
    summary: '员工说已经弄好了',
    dispatchStatus: 'completed',
    dispatchSummary: '口头说已弄好',
  }
  await app.handleIncomingMessage({
    messageId: 'm_emp_2',
    openId: 'ou_emp',
    chatType: 'p2p',
    replyTo: snap2.targets[0].sentMessageId,
    text: '已经弄好啦',
  })
  const afterOral = app.dispatch.getSnapshot(snap2.dispatch.id)!
  assert.equal(afterOral.targets[0].status, 'replied', 'task 模式无证据不得因口头声称直接标为 completed')
  assert.equal(afterOral.dispatch.status, 'active')
})
