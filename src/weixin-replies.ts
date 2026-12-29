import { randomBytes, createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentRunner, AgentTurnResult, CodexEffort, Engine } from './codex.ts'
import type { Store } from './store.ts'

const engines = { default:'Codex', agy:'Antigravity', workbuddy:'WorkBuddy', dsh:'DeepSeek Harness' }
const failures = {
  timeout: '助手响应超时，请稍后再发一次。',
  queue: '助手正忙，请稍后再发一次。',
  auth: '助手需要重新验证登录，请在电脑上检查助手账号。',
  quota: '助手暂时达到使用限额，请稍后重试。',
  network: '助手连接不稳定，请稍后再发一次。',
  unavailable: '本机助手暂不可用，请在电脑上检查配置。',
  empty: '助手没有生成回复，请重新发送或换个说法。',
  failed: '助手这次没能回复，请稍后重试。',
}

export function failureKind(error: unknown): keyof typeof failures {
  const text = error instanceof Error ? error.message : String(error ?? '')
  if (/排队|队列|熔断|探测恢复/.test(text)) return 'queue'
  if (/超时|timed?\s*out|etimedout/i.test(text)) return 'timeout'
  if (/需要登录|未登录|登录失效|登录已过期|unauthorized|\b401\b|authentication required|please use \/login|signed\s*out|invalid_api_key/i.test(text)) return 'auth'
  if (/quota|rate.?limit|\b429\b|额度|限流|too many requests/i.test(text)) return 'quota'
  if (/找不到 CLI|无法解析 Codex|不支持该 Codex|ENOENT|model_not_found|unsupported model/i.test(text)) return 'unavailable'
  if (/econn|enotfound|eai_again|socket|network|50[234]|连接|unreachable|fetch failed/i.test(text)) return 'network'
  return 'failed'
}

type Source = 'weixin'|'desktop'|'test'
type Result = 'queued'|'running'|'ok'|'settings'|'cancelled'|'interrupted'|keyof typeof failures
type Delivery = 'none'|'sending'|'accepted'|'expired'|'timeout'|'failed'|'cancelled'
export type ReplyConfig = {model?: string, effort?: CodexEffort, timeoutMs:number}
export interface ReplyLog {
  id:string, source:Source, engine:Engine, effort?:CodexEffort, startedAt:number, timeoutMs:number,
  result:Result, delivery:Delivery, queueMs?:number, modelMs?:number, sendMs?:number, finishedAt?:number,
}

export function failureNotice(entry: ReplyLog) {
  const message = Object.hasOwn(failures,entry.result) ? failures[entry.result as keyof typeof failures] : failures.failed
  return message + '（编号 ' + entry.id + '）'
}

function mapTurnFailure(result: AgentTurnResult): keyof typeof failures {
  switch (result.failureKind) {
    case 'auth': return 'auth'
    case 'quota': return 'quota'
    case 'network': return 'network'
    case 'wall_timeout':
    case 'idle_timeout': return 'timeout'
    case 'queue_timeout': return 'queue'
    default: return failureKind(result.error)
  }
}

// 只识别单独询问本机配置的短句，不把讨论或更改模型的普通消息拦下来。
function settingsAnswer(text:string, engine:Engine, config:ReplyConfig) {
  if (text.length > 90) return
  const query = text.toLowerCase().replace(/[\s，,。?？!！、]/g,'')
  if (!/^(?:请问)?(?:你|你们|我|咱们)?(?:现在|当前|目前)?(?:用的|使用的|用|使用|设置的|的)?(?:是)?(?:(?:什么|哪个|哪种)模型|模型(?:是(?:什么|哪个))?|(?:思考|推理)强度(?:是(?:什么|多少))?|(?:high还是low|low还是high))(?:是?(?:high还是low|low还是high))?(?:啊|呢|吗)?$/.test(query)) return
  const model = config.model && /^[\w.:/-]{1,120}$/.test(config.model) && !/^(sk-|cli_|token)/i.test(config.model)
    ? config.model : '跟随助手默认设置'
  return '当前微信助手是 ' + engines[engine] + '，模型配置为 ' + model + (config.effort ? '，思考强度为 ' + config.effort : '') + '。'
}

export class WeixinReplies {
  private readonly store: Store
  private readonly runner: AgentRunner
  private readonly config: (engine:Engine)=>ReplyConfig
  private readonly key: string
  private readonly update: ()=>void
  private readonly entries: ReplyLog[]

  constructor(options: {store:Store, owner:string, runner:AgentRunner, update:()=>void, config?:(engine:Engine)=>ReplyConfig}) {
    this.store = options.store
    this.runner = options.runner
    this.update = options.update
    this.config = options.config ?? (()=>({timeoutMs:120_000}))
    this.key = 'wx_reply_log:' + createHash('sha256').update(options.owner).digest('hex')
    let entries:ReplyLog[] = []
    try {
      const saved = JSON.parse(this.store.getMeta(this.key) || '[]')
      if (Array.isArray(saved)) entries = saved.slice(0,30)
    } catch { /* 诊断记录损坏不影响接收新消息 */ }
    for (const item of entries) {
      if (item.result==='queued' || item.result==='running') item.result = 'interrupted'
      if (item.delivery==='sending') item.delivery = 'cancelled'
    }
    this.entries = entries
  }

  list() { return this.entries }

  // 只落固定字段、枚举和计时。原始错误、消息、模型输出、微信标识及上下文令牌都不能进入日志。
  save() {
    try { this.store.setMeta(this.key, JSON.stringify(this.entries)) } catch { /* 日志故障不应阻断回信 */ }
    this.update()
  }

  begin(engine:Engine, source:Source) {
    const entry:ReplyLog = {
      id:randomBytes(4).toString('hex'), source, engine, startedAt:Date.now(),
      result:'queued',delivery:'none',timeoutMs:this.config(engine).timeoutMs,
    }
    this.entries.unshift(entry)
    this.entries.length = Math.min(this.entries.length,30)
    this.save()
    return entry
  }

  finish(entry:ReplyLog) {
    entry.finishedAt = Date.now()
    this.save()
  }

  async generate(entry:ReplyLog, question:string, history:unknown[], allowSettings:boolean, externalSignal?: AbortSignal, images?: string[]) {
    const started = Date.now()
    const config = this.config(entry.engine)
    entry.effort = config.effort
    entry.timeoutMs = config.timeoutMs
    entry.queueMs = started - entry.startedAt
    entry.result = 'running'
    this.save()
    let cwd:string|undefined
    let timer:NodeJS.Timeout|undefined
    const ac = new AbortController()
    const onExternalAbort = () => ac.abort()
    if (externalSignal?.aborted) {
      entry.result = 'cancelled'
      entry.modelMs = Date.now() - started
      return
    }
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true })
    try {
      const answer = allowSettings && settingsAnswer(question,entry.engine,config)
      if (answer) {
        entry.result = 'settings'
        return answer
      }
      cwd = mkdtempSync(join(tmpdir(),'kairo-weixin-'))
      const result = await Promise.race([
        this.runner.run({
          engine:entry.engine,access:'read',ephemeral:true,chatOnly:true,cwd,
          effort:config.effort,timeoutMs:entry.timeoutMs,signal:ac.signal,
          ...(images?.length ? { images: images.slice(0, 4) } : {}),
          prompt:'你是 Kairo 微信私聊助手，仅用于日常聊天对话，不处理任何业务审批、决策拍板或员工事务。只用当前对话回答 question。不要调用工具、查阅文件或业务库、执行命令或转发消息。简洁回复。',
          contextData:{history,question:question.slice(0,16000)},
        }),
        new Promise<AgentTurnResult>(resolve=>{
          timer = setTimeout(()=>{
            ac.abort()
            resolve({ok:false,text:'',error:'执行超时'})
          },entry.timeoutMs)
          timer.unref()
        }),
      ])
      if (externalSignal?.aborted) {
        entry.result = 'cancelled'
        return
      }
      if (result.ok && result.text.trim()) {
        entry.result = 'ok'
        return result.text
      }
      entry.result = result.ok ? 'empty' : mapTurnFailure(result)
    } catch (error) {
      entry.result = externalSignal?.aborted ? 'cancelled' : failureKind(error)
    } finally {
      clearTimeout(timer)
      externalSignal?.removeEventListener('abort', onExternalAbort)
      entry.modelMs = Date.now()-started
      if (cwd) {
        const dirToClean = cwd
        try {
          rmSync(dirToClean, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
        } catch {
          // Windows 子进程在 earlySettle 后可能短暂持有 cwd 句柄，安排一次非阻塞延迟清理
          const cleanupTimer = setTimeout(() => {
            try { rmSync(dirToClean, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch {}
          }, 1500)
          cleanupTimer.unref()
        }
      }
    }
  }
}
