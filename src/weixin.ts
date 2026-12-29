import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { detectImageExt } from './staff-media.ts'
import { WeixinReplies, failureKind, failureNotice } from './weixin-replies.ts'
import type { ReplyConfig } from './weixin-replies.ts'
import { setTimeout as delay } from 'node:timers/promises'
import qr from 'qrcode-generator'
import { WX_BASE, WxExpired, WeixinApi } from './weixin-api.ts'
import type { WxApi, WxAccount, WxMessage } from './weixin-api.ts'
import type { AgentRunner, Engine } from './codex.ts'
import { Inbox, runInTransaction } from './inbox.ts'
import type { InboxItem } from './inbox.ts'
import type { Store, Conversation } from './store.ts'

type State = 'offline'|'loading'|'waiting'|'scanned'|'verify'|'connected'|'retrying'|'expired'|'error'
type Peer = {id:string, name:string, status:'pending'|'allowed', thread?:string}
type Link = {account:WxAccount, engine:Engine, allowed:Peer[]}
type Options = {
  store:Store, owner:string, api?:WxApi, runner:AgentRunner, update:()=>void,
  config?:(engine:Engine)=>ReplyConfig,
}
const hash = (...parts:string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const masked = (id:string) => '微信用户 · ' + id.split('@')[0].slice(-4)
export class WeixinError extends Error {}

const dpapiScript = (decrypt: boolean) => "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; " +
  '$b=[Convert]::FromBase64String([Console]::In.ReadToEnd()); ' +
  '[Console]::Write([Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::' +
  (decrypt ? 'Unprotect' : 'Protect') + '($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)))'

const powershellBin = () => join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')

// 冷启动 restore() 同步解密一次；运行期持久化统一走 protectAsync() 避免阻塞 Node 事件循环
function protectSync(value:string, decrypt = false) {
  if (process.platform !== 'win32') throw Error()
  const result = spawnSync(powershellBin(), ['-NoProfile','-NonInteractive','-Command', dpapiScript(decrypt)], {
    windowsHide:true, encoding:'utf8', timeout:12000, input:decrypt ? value : Buffer.from(value).toString('base64')
  })
  if (result.status || !result.stdout?.trim()) throw Error()
  return decrypt ? Buffer.from(result.stdout.trim(),'base64').toString() : result.stdout.trim()
}

function protectAsync(value:string, decrypt = false): Promise<string> {
  if (process.platform !== 'win32') return Promise.reject(new Error('仅支持 Windows DPAPI'))
  return new Promise((resolve, reject) => {
    const child = spawn(powershellBin(), ['-NoProfile', '-NonInteractive', '-Command', dpapiScript(decrypt)], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let done = false
    const finish = (err: Error | null, out?: string) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (err) reject(err)
      else resolve(out!)
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch {}
      finish(new Error('DPAPI 超时'))
    }, 12000)
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
    child.stderr.resume()
    child.stdin.on('error', () => {})
    child.stdin.end(decrypt ? value : Buffer.from(value).toString('base64'), 'utf8')
    child.once('error', err => finish(err))
    child.once('close', code => {
      if (code !== 0 || !stdout.trim()) return finish(new Error('DPAPI 失败'))
      try {
        finish(null, decrypt ? Buffer.from(stdout.trim(), 'base64').toString() : stdout.trim())
      } catch (e) {
        finish(e instanceof Error ? e : new Error('DPAPI 解码失败'))
      }
    })
  })
}

const sharedWxSaveStates = new WeakMap<object, Map<string, { gen: number }>>()

function getSharedWxSaveState(db: object, owner: string): { gen: number } {
  let byOwner = sharedWxSaveStates.get(db)
  if (!byOwner) {
    byOwner = new Map()
    sharedWxSaveStates.set(db, byOwner)
  }
  let state = byOwner.get(owner)
  if (!state) {
    state = { gen: 0 }
    byOwner.set(owner, state)
  }
  return state
}

export class WeixinChannel {
  private readonly replies:WeixinReplies
  private testing = false
  private readonly opts:Options
  private readonly api:WxApi
  readonly inbox:Inbox
  private status:State = 'offline'
  private engine:Engine = 'default'
  private link?:Link
  private cursor = ''
  private image?:string
  private code?:string
  private warning?:string
  private loginSession = new AbortController()
  private pending = new Map<string, { msg: WxMessage, inboxId?: string }>()
  private grants = new Map<string,AbortController>()
  private work = new Map<string,Promise<void>>()
  private saveTail:Promise<void> = Promise.resolve()
  private saveGen = 0
  private pendingRevokeClear = false
  private queued = new Set<string>()
  private typingTickets = new Map<string, { ticket: string, expiresAt: number }>()
  private inFlightExternals = new Set<string>()
  private activeInboxIds = new Set<string>()
  private shutdown = new AbortController()
  private closed = false
  private lastPollSuccessAt?:number
  private lastPollTimeoutAt?:number
  private lastOutboundSuccessAt?:number
  private consecutiveTimeouts = 0
  private consecutiveFailures = 0

  constructor(options:Options) {
    this.opts = options
    this.replies = new WeixinReplies(options)
    this.api = options.api ?? new WeixinApi()
    this.inbox = new Inbox(this.opts.store.db)
    this.db.exec('CREATE TABLE IF NOT EXISTS wx_links(owner TEXT PRIMARY KEY, secret TEXT, cursor TEXT);' +
      'CREATE TABLE IF NOT EXISTS wx_threads(thread TEXT PRIMARY KEY, owner TEXT, peer TEXT, engine TEXT);' +
      'CREATE INDEX IF NOT EXISTS wx_by_owner ON wx_threads(owner,peer,engine);' +
      'CREATE TABLE IF NOT EXISTS wx_posts(message TEXT PRIMARY KEY, external TEXT UNIQUE);' +
      'CREATE TABLE IF NOT EXISTS wx_deliveries(external TEXT PRIMARY KEY, inbox_id TEXT, output_message TEXT, reply_text TEXT, state TEXT NOT NULL, updated_at INTEGER NOT NULL, owner TEXT NOT NULL DEFAULT \'\');')
    const delCols = new Set((this.db.prepare('PRAGMA table_info(wx_deliveries)').all() as Array<{ name: string }>).map(c => c.name))
    if (!delCols.has('owner')) {
      this.db.exec("ALTER TABLE wx_deliveries ADD COLUMN owner TEXT NOT NULL DEFAULT ''")
    }
    // 新实例创建时递增共享代际号，彻底阻止已关闭的旧实例延迟完成的保存任务回写覆盖新实例状态
    getSharedWxSaveState(this.db, this.owner).gen++
  }
  private get db() { return this.opts.store.db }
  private get owner() { return this.opts.owner }
  ownerId() { return this.owner }
  accountKey() { return this.link?.account.bot || 'weixin' }
  getActiveInboxIds(): ReadonlySet<string> { return this.activeInboxIds }
  private set(status:State) {
    if (status === this.status) return
    this.status = status
    this.opts.update()
  }
  statusName() { return this.status }
  healthSnapshot() {
    const connection = this.status === 'connected' ? 'online' as const
      : (this.status === 'loading' || this.status === 'waiting' || this.status === 'scanned' || this.status === 'verify' || this.status === 'retrying')
        ? 'connecting' as const : 'offline' as const
    const health = this.status === 'connected'
      ? (this.consecutiveTimeouts >= 2 ? 'degraded' as const : 'healthy' as const)
      : this.status === 'retrying' ? 'degraded' as const : 'unavailable' as const
    return {
      desired: !!this.link,
      connection,
      health,
      lastPollSuccessAt: this.lastPollSuccessAt,
      lastPollTimeoutAt: this.lastPollTimeoutAt,
      lastOutboundSuccessAt: this.lastOutboundSuccessAt,
      consecutiveFailures: this.consecutiveFailures,
      consecutiveTimeouts: this.consecutiveTimeouts,
      lastError: this.warning,
    }
  }
  view() {
    const peers:Peer[] = [...(this.link?.allowed ?? [])]
    for (const [id,item] of this.pending) peers.push({id,name:masked(item.msg.user),status:'pending'})
    return {status:this.status, engine:this.engine, logs:this.replies.list(), testing:this.testing, account:this.link && masked(this.link.account.user || this.link.account.bot),
      qr:['waiting','scanned'].includes(this.status) ? this.image : undefined, peers, error:this.warning}
  }
  // 异步非阻塞 DPAPI 加密 + 跨实例共享代际围栏：最新保存立即执行不排队阻塞，旧实例或旧代际迟到结果绝不覆盖；仅更新密文保留最新 cursor
  private save(targetLink: Link | undefined = this.link, clearOnFailure = false): Promise<void> {
    if (clearOnFailure) this.pendingRevokeClear = true
    const shared = getSharedWxSaveState(this.db, this.owner)
    const gen = ++shared.gen
    this.saveGen = gen
    if (!targetLink) {
      this.pendingRevokeClear = false
      this.db.prepare('DELETE FROM wx_links WHERE owner=?').run(this.owner)
      return Promise.resolve()
    }
    const payload = JSON.stringify(targetLink)
    const initialCursor = this.cursor
    const owner = this.owner
    const job = (async () => {
      if (gen !== shared.gen) return
      try {
        const secret = await protectAsync(payload)
        if (gen !== shared.gen) return
        const cursor = this.cursor || initialCursor
        this.db.prepare(`INSERT INTO wx_links(owner, secret, cursor) VALUES(?,?,?)
          ON CONFLICT(owner) DO UPDATE SET secret=excluded.secret`)
          .run(owner, secret, cursor)
        this.pendingRevokeClear = false
        this.warning = undefined
      } catch {
        if (gen === shared.gen) {
          if (this.pendingRevokeClear) {
            this.pendingRevokeClear = false
            try { this.db.prepare("UPDATE wx_links SET secret='' WHERE owner=?").run(owner) } catch {}
          }
          this.warning = '本次已连接，重启后需要重新扫码。'
        }
      }
    })()
    this.saveTail = job
    return job
  }
  restore() {
    const row = this.db.prepare('SELECT * FROM wx_links WHERE owner=?').get(this.owner)
    if (!row || !String(row.secret || '').trim()) return
    try {
      const link = JSON.parse(protectSync(String(row.secret),true)) as Link
      this.cursor = String(row.cursor)
      this.start(link)
    } catch { this.set('expired') }
  }
  private reset(cancelSaves = true) {
    if (cancelSaves) {
      const shared = getSharedWxSaveState(this.db, this.owner)
      this.saveGen = ++shared.gen
    }
    this.loginSession.abort()
    this.loginSession = new AbortController()
    this.pending.clear()
    for (const grant of this.grants.values()) grant.abort()
    this.grants.clear()
    this.link = this.code = this.image = this.warning = undefined
    this.cursor = ''
  }
  async close() {
    this.closed = true
    this.shutdown.abort()
    // 正常关闭保留在途 save()（如刚刚撤权后的保存），不递增 saveGen，等其落盘后再退出
    this.reset(false)
    const jobs = [...this.work.values()]
    let timer: NodeJS.Timeout | undefined
    await Promise.allSettled([
      this.saveTail,
      jobs.length ? Promise.race([
        Promise.allSettled(jobs),
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, 2000)
          timer.unref()
        }),
      ]) : Promise.resolve(),
    ])
    if (timer) clearTimeout(timer)
  }
  disconnect(status:State = 'offline') {
    this.reset(true)
    void this.save(undefined)
    this.set(status)
  }
  async login(engine:Engine) {
    if (this.link) throw new WeixinError('请先断开当前连接')
    this.disconnect('loading')
    this.engine = engine
    const {signal} = this.loginSession
    try {
      const {key,content} = await this.api.qr(signal)
      if (signal.aborted) return
      const code = qr(0,'M')
      code.addData(content)
      code.make()
      this.image = code.createDataURL(5,20)
      this.set('waiting')
      void this.poll(key, signal).catch(()=>{ if (!signal.aborted) this.disconnect('error') })
    } catch { if (!signal.aborted) this.disconnect('error') }
  }
  verify(code:string) {
    if (this.status !== 'verify' || !/^[0-9]{1,12}$/.test(code)) throw new WeixinError('请核对微信验证码')
    this.code = code
    this.set('loading')
  }
  private async poll(key:string, signal:AbortSignal) {
    let base = WX_BASE
    const end = Date.now()+240000
    while (!signal.aborted && Date.now()<end) {
      if (this.status === 'verify') { await delay(250,undefined,{signal}); continue }
      const code = this.code
      this.code = undefined
      const result = await this.api.poll(key,base,signal,code)
      if (signal.aborted) return
      if (result.status === 'confirmed' && result.account) {
        const account = result.account
        const allowed:Peer[] = []
        if (account.user) allowed.push({id:hash(account.bot,account.user), name:masked(account.user), status:'allowed'})
        const link:Link = {account,engine:this.engine,allowed}
        await this.save(link)
        if (signal.aborted) return
        this.start(link)
        return
      }
      if (result.status === 'binded_redirect') {
        this.disconnect('error')
        this.warning = '微信提示该助手已绑定。请在微信中确认已有连接，或选择另一个助手扫码。'
        this.opts.update()
        return
      }
      if (result.status === 'need_verifycode') {
        this.warning = code ? '请核对手机上的数字后重试。' : undefined
        this.set('verify')
      }
      else if (['scaned','scanned','scaned_but_redirect'].includes(result.status)) {
        this.warning = undefined
        base = result.base ?? base
        this.set('scanned')
      } else if (['expired','verify_code_blocked'].includes(result.status)) break
      else if (result.status === 'wait' && code) this.set('scanned')
      else if (result.status !== 'wait') return this.disconnect('error')
      await delay(700,undefined,{signal})
    }
    if (!signal.aborted) this.disconnect('expired')
  }
  private reconcileInterruptedDeliveries() {
    const rows = this.db.prepare(`SELECT d.external, d.inbox_id inboxId
      FROM wx_deliveries d
      LEFT JOIN inbox i ON i.id = d.inbox_id
      WHERE d.state='sending' AND (d.owner=? OR (d.owner='' AND i.owner_id=?))`)
      .all(this.owner, this.owner) as Array<{ external: string, inboxId: string | null }>
    const now = Date.now()
    for (const row of rows) {
      if (this.inFlightExternals.has(row.external)) continue
      this.db.prepare("UPDATE wx_deliveries SET state='unknown', updated_at=? WHERE external=? AND state='sending'").run(now, row.external)
      if (row.inboxId) {
        this.inbox.markNeedsReview(row.inboxId, '微信回复在发送途中进程中断，结果未知，请核对微信聊天记录避免重复发送')
      }
    }
  }
  private start(link:Link) {
    this.image = undefined
    this.engine = link.engine
    for (const peer of link.allowed) {
      this.grants.set(peer.id,new AbortController())
      peer.thread = this.previous(peer.id)?.id
    }
    this.link = link
    this.reconcileInterruptedDeliveries()
    this.set('connected')
    const {signal} = this.loginSession
    void this.listen(link,signal).catch(()=>{ if (!signal.aborted) this.disconnect('error') })
  }
  private async listen(link:Link,signal:AbortSignal) {
    let failures = 0
    while (!signal.aborted) {
      try {
        const result = await this.api.updates(link.account,this.cursor,signal)
        if (signal.aborted) return
        failures = 0
        this.consecutiveFailures = 0
        if (result.timedOut) {
          // 区分客户端 40s 超时与服务端正常空轮询：连续超时进入降级/重试，绝不假装健康在线
          this.consecutiveTimeouts++
          this.lastPollTimeoutAt = Date.now()
          if (this.consecutiveTimeouts >= 3) this.set('retrying')
          else this.opts.update()
        } else {
          this.consecutiveTimeouts = 0
          this.lastPollSuccessAt = Date.now()
          this.set('connected')
        }
        const nextCursor = result.cursor !== this.cursor ? result.cursor : null
        if (result.messages.length || nextCursor !== null) {
          // 单事务原子落盘批次消息到 inbox 并更新 cursor，提交成功后再推进内存 cursor
          const batch = result.messages.map(msg => ({
            externalId: hash(this.owner, hash(link.account.bot, msg.user), msg.id),
            actorId: msg.user,
            occurredAt: msg.occurredAt ?? null,
            payload: msg,
          }))
          const accepted = this.inbox.acceptWeixinBatch(this.owner, link.account.bot, batch, nextCursor)
          if (nextCursor !== null) this.cursor = nextCursor
          for (const entry of accepted) {
            if (entry.shouldProcess) this.receive(link, entry.item.payload as WxMessage, entry.item.id)
          }
        }
        await delay(350,undefined,{signal})
      } catch (e) {
        if (signal.aborted) return
        if (e instanceof WxExpired) return this.disconnect('expired')
        this.consecutiveFailures++
        this.set('retrying')
        await delay(Math.min(30000,1500*2**failures++),undefined,{signal})
      }
    }
  }
  pair(id:string, approve:boolean): Promise<void> {
    const link = this.link
    const pendingItem = this.pending.get(id)
    const grant = this.grants.get(id)
    if (!link || (!pendingItem && (!grant || approve))) throw new WeixinError('请求已失效')
    this.pending.delete(id)
    if (approve && pendingItem) {
      link.allowed.push({id,name:masked(pendingItem.msg.user),status:'allowed'})
      this.grants.set(id,new AbortController())
      this.receive(link,pendingItem.msg,pendingItem.inboxId)
    } else {
      if (pendingItem?.inboxId) this.inbox.complete(pendingItem.inboxId)
      grant?.abort()
      this.grants.delete(id)
      link.allowed = link.allowed.filter(peer=>peer.id!==id)
      // 撤权立刻同步清空密文但保留行与 cursor：既杜绝瞬间崩溃旧授权复活，又保证轮询期间推进的 cursor 持续落盘不回退
      const curRow = this.db.prepare('SELECT cursor FROM wx_links WHERE owner=?').get(this.owner) as { cursor?: string } | undefined
      if (curRow?.cursor) this.cursor = String(curRow.cursor)
      this.db.prepare("UPDATE wx_links SET secret='' WHERE owner=?").run(this.owner)
    }
    const saved = this.save(link, !approve)
    this.opts.update()
    if (!approve) {
      return (async () => {
        while (true) {
          const tail = this.saveTail
          await tail
          if (tail === this.saveTail) break
        }
      })()
    }
    return saved
  }
  private previous(id:string) {
    const row = this.db.prepare('SELECT thread FROM wx_threads WHERE owner=? AND peer=? AND engine=? ORDER BY rowid DESC LIMIT 1')
      .get(this.owner,id,this.engine)
    return row && this.opts.store.conversation(this.owner,String(row.thread))
  }
  replayInboxItem(item:InboxItem) {
    const link = this.link
    if (!link || item.provider !== 'weixin' || item.ownerId !== this.owner || item.accountId !== link.account.bot) return
    const msg = item.payload as WxMessage
    if (!msg?.id || !msg?.user) {
      this.inbox.complete(item.id)
      return
    }
    this.receive(link, msg, item.id)
  }
  private receive(link:Link,msg:WxMessage,inboxId?:string) {
    const id = hash(link.account.bot,msg.user)
    const external = hash(this.owner,id,msg.id)
    if (this.inFlightExternals.has(external) || (inboxId && this.activeInboxIds.has(inboxId))) return
    // 检查外发台账：若已送达则直接幂等结单；若上次在 api.send() 途中崩溃（sending/unknown），绝不重复生成重发
    const deliveryRow = this.db.prepare('SELECT state FROM wx_deliveries WHERE external=?').get(external) as { state?: string } | undefined
    if (deliveryRow?.state === 'accepted' || deliveryRow?.state === 'failed') {
      if (inboxId) this.inbox.complete(inboxId)
      return
    }
    if (deliveryRow?.state === 'sending' || deliveryRow?.state === 'unknown') {
      this.db.prepare("UPDATE wx_deliveries SET state='unknown', updated_at=? WHERE external=?").run(Date.now(), external)
      if (inboxId) this.inbox.markNeedsReview(inboxId, '微信回复在发送途中进程中断，结果未知，请核对微信聊天记录避免重复发送')
      return
    }
    const existingPost = this.db.prepare('SELECT message FROM wx_posts WHERE external=?').get(external) as { message?: string } | undefined
    const inboxItem = inboxId ? this.inbox.getById(inboxId) : undefined
    if (existingPost && (!inboxItem || inboxItem.state === 'completed')) {
      if (inboxId) this.inbox.complete(inboxId)
      return
    }
    const peer = link.allowed.find(p=>p.id===id)
    if (!peer) {
      if (this.pending.size < 50 || this.pending.has(id)) {
        const prevPending = this.pending.get(id)
        if (prevPending?.inboxId && prevPending.inboxId !== inboxId) this.inbox.complete(prevPending.inboxId)
        this.pending.set(id, { msg, inboxId })
      } else if (inboxId) {
        this.inbox.complete(inboxId)
      }
      this.opts.update()
      return
    }
    const grant = this.grants.get(id)
    if (!grant) return
    const signal = grant.signal
    const {store} = this.opts
    let c = this.previous(id)
    if (!c) {
      c = store.createConversation(this.owner,this.engine,msg.text)
      this.db.prepare('INSERT INTO wx_threads VALUES(?,?,?,?)').run(c.id,this.owner,id,this.engine)
    }
    peer.thread = c.id
    this.enqueue(c,msg.text,{account:link.account,msg,external,signal,inboxId})
  }
  conversations() {
    const ids = new Set(this.db.prepare('SELECT thread FROM wx_threads WHERE owner=?').all(this.owner).map(r=>r.thread))
    return this.opts.store.conversations(this.owner).map(c=>ids.has(c.id) ? {...c,channel:'weixin'} : c)
  }
  has(id:string) {
    return !!this.db.prepare('SELECT 1 FROM wx_threads WHERE owner=? AND thread=?').get(this.owner,id)
  }
  detail(c:Conversation) {
    const wx = this.db.prepare('SELECT 1 FROM wx_posts WHERE message=?')
    const messages = this.opts.store.listChatMessages(80,this.owner,c.id).map(m=>wx.get(m.id) ? {...m,channel:'weixin'} : m)
    const thinking = this.work.has(c.id) ? {active:true,stage:'正在回复',startedAt:Date.now()} : null
    return {...c,channel:'weixin',messages,thinking,grill:null}
  }
  testReply() {
    if (!this.link) throw new WeixinError('请先连接微信')
    if (this.testing) throw new WeixinError('正在测试，请稍候')
    this.testing = true
    const entry = this.replies.begin(this.engine,'test')
    void this.replies.generate(entry,'本机连通性测试，请只回复 OK。',[],false,this.shutdown.signal)
      .finally(()=>{
        this.testing = false
        if (!this.closed) this.replies.finish(entry)
      })
  }

  // 桌面续聊不进入微信上下文。微信生成失败时只给原私聊回一条固定提示。
  enqueue(c:Conversation,text:string,remote?:{account:WxAccount,msg:WxMessage,external:string,signal:AbortSignal,inboxId?:string}) {
    if (remote?.inboxId && this.activeInboxIds.has(remote.inboxId)) return
    const claim = remote?.inboxId ? this.inbox.claim(remote.inboxId, 180_000) : undefined
    if (remote?.inboxId && !claim) return
    const active = () => !this.closed && !remote?.signal.aborted
    const add = (sender:'assistant'|'boss'|'system',text:string) =>
      this.opts.store.addChatMessage({sender,text,channel:'web'},this.owner,c.id).id
    let input = ''
    let leaseTimer: NodeJS.Timeout | undefined
    let entry: ReturnType<WeixinReplies['begin']>
    // 统一覆盖 claim 成功后的全部同步初始化：任何同步异常都必须成对清理定时器、活跃集合和租约
    try {
      input = runInTransaction(this.db, () => {
        if (remote) {
          const existing = this.db.prepare('SELECT message FROM wx_posts WHERE external=?').get(remote.external) as { message?: string } | undefined
          if (existing?.message) return existing.message
        }
        const id = add('boss', text)
        if (remote) this.db.prepare('INSERT INTO wx_posts VALUES(?,?)').run(id, remote.external)
        return id
      })
      if (remote) this.inFlightExternals.add(remote.external)
      if (remote?.inboxId) this.activeInboxIds.add(remote.inboxId)
      leaseTimer = remote?.inboxId && claim
        ? setInterval(() => {
            try { this.inbox.renewLease(remote.inboxId!, claim.leaseToken, 180_000) } catch {}
          }, 60_000)
        : undefined
      leaseTimer?.unref()
      this.queued.add(input)
      entry = this.replies.begin(c.engine,remote ? 'weixin' : 'desktop')
    } catch (err) {
      if (leaseTimer) clearInterval(leaseTimer)
      if (input) this.queued.delete(input)
      if (remote) this.inFlightExternals.delete(remote.external)
      if (remote?.inboxId) this.activeInboxIds.delete(remote.inboxId)
      if (remote?.inboxId && claim) {
        try { this.inbox.fail(remote.inboxId, claim.leaseToken, err instanceof Error ? err.message : '微信任务初始化失败') } catch {}
      }
      throw err
    }
    let inboxHandled = false
    const completeInbox = () => {
      if (!remote?.inboxId || !claim || inboxHandled) return
      inboxHandled = true
      this.inbox.complete(remote.inboxId, claim.leaseToken)
    }
    const job = (this.work.get(c.id) ?? Promise.resolve()).then(async()=>{
      if (!active()) {
        entry.result = 'cancelled'
        if (!this.closed && remote?.signal.aborted) completeInbox()
        return
      }
      let answer:string|undefined
      let typingTicket:string|undefined
      const beginTyping = async () => {
        if (!remote || !this.api.getConfig || !this.api.sendTyping) return
        try {
          const cacheKey = hash(remote.account.bot, remote.msg.user)
          const cached = this.typingTickets.get(cacheKey)
          if (cached && cached.expiresAt > Date.now()) {
            typingTicket = cached.ticket
          } else {
            const cfg = await this.api.getConfig(remote.account, remote.msg.user, remote.msg.context, remote.signal)
            if (cfg.typingTicket) {
              typingTicket = cfg.typingTicket
              this.typingTickets.set(cacheKey, { ticket: typingTicket, expiresAt: Date.now() + 2 * 60 * 60_000 })
            }
          }
          if (typingTicket) {
            await this.api.sendTyping(remote.account, remote.msg.user, typingTicket, 1, remote.signal)
          }
        } catch { typingTicket = undefined }
      }
      const endTyping = async () => {
        if (!remote || !typingTicket || !this.api.sendTyping) return
        try {
          await this.api.sendTyping(remote.account, remote.msg.user, typingTicket, 2, AbortSignal.timeout(3_000))
        } catch {}
      }
      const downloadInboundMedia = async (): Promise<{ notes: string[], images: string[] }> => {
        if (!remote?.msg.media?.length || !this.api.downloadMedia) return { notes: [], images: [] }
        const notes: string[] = []
        const images: string[] = []
        const dataDir = join(this.opts.store.baseDir, 'data')
        const dir = join(dataDir, 'weixin-media')
        // 清理超过 24 小时的微信临时附件，避免本机磁盘无限堆积
        const now = Date.now()
        try {
          if (lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
            for (const entryName of readdirSync(dir)) {
              const full = join(dir, entryName)
              try {
                const st = statSync(full)
                if (st.isFile() && now - st.mtimeMs > 24 * 60 * 60_000) rmSync(full, { force: true })
              } catch {}
            }
          }
        } catch {}
        for (const item of remote.msg.media.slice(0, 3)) {
          try {
            const fetched = await this.api.downloadMedia(remote.account, item, remote.signal)
            for (const folder of [dataDir, dir]) {
              mkdirSync(folder, { recursive: true, mode: 0o700 })
              if (!lstatSync(folder).isDirectory()) throw new Error('微信附件目录无效')
            }
            const safeName = basename(fetched.fileName).replace(/[\\/:*?"<>|\x00-\x1f\x7f]+/g, '_').slice(0, 80) || 'attachment'
            const realImgExt = item.type === 'image' ? detectImageExt(fetched.buffer) : null
            const fileName = realImgExt && !safeName.toLowerCase().endsWith(realImgExt) ? `${safeName}${realImgExt}` : safeName
            const savedPath = join(dir, `${randomUUID().slice(0, 8)}-${fileName}`)
            writeFileSync(savedPath, fetched.buffer, { flag: 'wx', mode: 0o600 })
            if (realImgExt) images.push(savedPath)
            notes.push(`[微信${item.type === 'image' ? '图片' : '文件'}已保存到本机: ${savedPath} (${Math.max(1, Math.round(fetched.buffer.length / 1024))} KB)]`)
          } catch {
            notes.push(`[微信${item.type === 'image' ? '图片' : '文件'}下载失败: ${item.fileName || '附件'}]`)
          }
        }
        return { notes, images }
      }
      try {
        await beginTyping()
        const { notes: mediaNotes, images } = await downloadInboundMedia()
        const promptText = mediaNotes.length ? `${text}\n\n${mediaNotes.join('\n')}` : text
        const history = this.detail(c).messages.filter(m=>m.sender!=='system' &&
          (!remote || m.channel==='weixin') && !this.queued.has(m.id))
          .slice(-12).map(m=>({role:m.sender,text:m.text.slice(0,4000)}))
        const self = !remote || remote.account.user === remote.msg.user
        answer = await this.replies.generate(entry,promptText,history,self,remote?.signal ?? this.shutdown.signal,images)
      } catch (error) { entry.result = failureKind(error) }
      finally { await endTyping() }
      if (!active()) {
        entry.result = 'cancelled'
        if (!this.closed && remote?.signal.aborted) completeInbox()
        return
      }
      const reply = answer ?? failureNotice(entry)
      if (!remote) {
        add(answer ? 'assistant' : 'system', reply)
        return
      }
      // 在发往微信前原子落盘输出消息与 sending 台账，确保发送途中崩溃不会在重启后盲目重发
      const output = runInTransaction(this.db, () => {
        const outId = add(answer ? 'assistant' : 'system', reply)
        this.db.prepare(`INSERT OR REPLACE INTO wx_deliveries(external, inbox_id, output_message, reply_text, state, updated_at, owner)
          VALUES(?,?,?,?,'sending',?,?)`).run(remote.external, remote.inboxId ?? null, outId, reply, Date.now(), this.owner)
        return outId
      })

      const start = Date.now()
      entry.delivery = 'sending'
      this.replies.save()
      try {
        await this.api.send(remote.account,remote.msg,reply,remote.signal)
      } catch (error) {
        if (!active()) {
          entry.delivery = 'cancelled'
          if (!this.closed && remote.signal.aborted) {
            try { this.db.prepare("UPDATE wx_deliveries SET state='failed', updated_at=? WHERE external=?").run(Date.now(), remote.external) } catch {}
            completeInbox()
          }
          return
        }
        entry.delivery = error instanceof WxExpired ? 'expired' : failureKind(error)==='timeout' ? 'timeout' : 'failed'
        runInTransaction(this.db, () => {
          add('system',answer ? '微信发送失败，回复已保留在本机。' : '微信未能发送失败提示，请检查微信连接。')
          this.db.prepare("UPDATE wx_deliveries SET state='failed', updated_at=? WHERE external=?").run(Date.now(), remote.external)
          completeInbox()
        })
        if (error instanceof WxExpired) this.disconnect('expired')
        return
      } finally { entry.sendMs = Date.now()-start }
      entry.delivery = 'accepted'
      this.lastOutboundSuccessAt = Date.now()
      if (!this.closed) {
        runInTransaction(this.db, () => {
          this.db.prepare("UPDATE wx_deliveries SET state='accepted', updated_at=? WHERE external=?").run(Date.now(), remote.external)
          this.db.prepare('INSERT OR IGNORE INTO wx_posts VALUES(?,NULL)').run(output)
          completeInbox()
        })
      }
    }).catch(()=>{
      // 存储异常不能导致已发出的回复再次外发。
      if (entry.delivery==='none') entry.result = 'failed'
      if (entry.delivery==='sending') entry.delivery = 'failed'
    }).finally(()=>{
      if (leaseTimer) clearInterval(leaseTimer)
      this.queued.delete(input)
      if (remote) this.inFlightExternals.delete(remote.external)
      if (remote?.inboxId) this.activeInboxIds.delete(remote.inboxId)
      if (this.work.get(c.id)===job) this.work.delete(c.id)
      if (!this.closed) this.replies.finish(entry)
    })
    this.work.set(c.id,job)
    this.opts.update()
  }
}
