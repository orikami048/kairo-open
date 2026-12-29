import { LarkSdkTransport, rejectAction } from '../feishu.ts'
import type { Handlers } from '../feishu.ts'
import { computeBackoffMs, HealthRegistry, isFatalFeishuAuthError } from '../health.ts'
import { BossAgentApp } from '../main.ts'
import { Store } from '../store.ts'
import { HttpError, check } from './http.ts'
import type { Transport, WebOptions } from './http.ts'
import type { Settings } from './env-settings.ts'
import { FEISHU_APP_ID_RE } from './feishu-setup.ts'

export function createFeishuLifecycle(deps: {
  store: Store, health: HealthRegistry, options: WebOptions, app: BossAgentApp, config: Settings, closing: boolean,
  update: (reason: string) => void, broadcast: (data: string) => void, deliveryError: () => void,
  track: (job: Promise<void>) => Promise<void>, forCard: (id: string) => BossAgentApp,
}) {
  const { store, health, options, update, broadcast, deliveryError, track, forCard } = deps
  type Status = 'disconnected' | 'connecting' | 'connected' | 'whoami' | 'error'
  let feishu: { status: Status, error: string } = { status: 'disconnected', error: '' }
  let feishuDesired = false
  let reconnectTimer: NodeJS.Timeout | undefined
  let reconnectAttempt = 0
  let connection: Transport | undefined
  let pendingBossId: string | undefined
  let financeBind: { code: string, expiresAt: number } | undefined
  let generation = 0
  function clearReconnectTimer() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = undefined
    }
  }
  function activeFinanceBind() {
    if (!financeBind) return null
    if (Date.now() > financeBind.expiresAt) {
      financeBind = undefined
      return null
    }
    return { code: financeBind.code, phrase: '绑定财务 ' + financeBind.code, expiresAt: financeBind.expiresAt }
  }
  function status(state: Status, error = '') {
    feishu = { status: state, error }
    if (state === 'connected') health.recordFeishuWs('online')
    else if (state === 'connecting' || state === 'whoami') health.recordFeishuWs('connecting', error ? { error } : undefined)
    else health.recordFeishuWs('offline', error ? { error } : undefined)
    update('feishu')
  }
  function stop(error = '', opts: { manual?: boolean, preserveDesired?: boolean } = {}) {
    generation++
    clearReconnectTimer()
    financeBind = undefined
    if (!opts.preserveDesired) {
      feishuDesired = false
      reconnectAttempt = 0
      health.setFeishuDesired(false, generation)
      if (opts.manual) {
        try { store.setMeta('feishu_desired', '0') } catch {}
      }
    }
    const old = connection
    connection = undefined
    try { old?.close?.() } catch { error ||= '飞书连接关闭失败' }
    status(error ? 'error' : 'disconnected', error)
  }
  function scheduleFeishuReconnect(reason: string) {
    if (!feishuDesired || deps.closing || !hasReadyFeishuConfig()) return
    clearReconnectTimer()
    const waitMs = computeBackoffMs(reconnectAttempt++)
    health.recordFeishuWs('offline', { error: reason, nextRetryAt: Date.now() + waitMs })
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      if (!feishuDesired || deps.closing) return
      void start(false, { autoRetry: true }).catch(() => {})
    }, waitMs)
    reconnectTimer.unref()
  }

  function backfillStaffNames(client: Transport | undefined) {
    if (!client?.lookupUserName && !client?.getUserName) return
    const unresolved = store.listUnresolvedStaffIds(30)
    if (!unresolved.length) return
    void track((async () => {
      let updated = false
      for (const openId of unresolved) {
        if (client.lookupUserName) {
          const res = await client.lookupUserName(openId).catch(() => ({ status: 'transient' as const, retryable: true, reason: '通讯录查询异常' }))
          if (res.status === 'ok' && res.name && res.name !== openId) {
            if (store.setPersonName(openId, res.name, 'feishu_contact')) updated = true
          } else if (res.status !== 'ok') {
            store.recordPersonLookupDiag(openId, res.status, res.reason || '')
          }
        } else {
          const name = await client.getUserName?.(openId).catch(() => undefined)
          if (name && name !== openId && store.setPersonName(openId, name, 'feishu_contact')) updated = true
        }
      }
      if (updated) update('task')
    })()).catch(() => {})
  }
  async function start(whoami: boolean, opts: { autoRetry?: boolean } = {}) {
    const { appId, appSecret, bossOpenId, feishuDomain } = deps.config
    check(FEISHU_APP_ID_RE.test(appId) && appSecret && !/^cli_x+$/i.test(appId) && !/^x+$/i.test(appSecret),
      '请先配置有效的飞书 App ID 和 App Secret')
    check(whoami || (/^ou_[\w-]+$/.test(bossOpenId) && !/^ou_x+$/i.test(bossOpenId)), '请先配置老板的飞书 open_id')
    check(whoami || !pendingBossId || pendingBossId === bossOpenId, '请先确认并保存刚获取的老板 open_id')
    stop('', { preserveDesired: !whoami })
    const token = generation
    if (!whoami) {
      feishuDesired = true
      health.setFeishuDesired(true, token)
      try { store.setMeta('feishu_desired', '1') } catch {}
    }
    const current = () => generation === token
    const failure = '飞书连接失败，请检查应用凭证、网络和长连接配置'
    status('connecting')
    let captured = false
    try {
      const client = options.transportFactory?.(appId, appSecret, feishuDomain) ?? new LarkSdkTransport(appId, appSecret, (state, err) => {
        if (!current()) return
        if (state === 'error') {
          const fatal = isFatalFeishuAuthError(err)
          if (fatal || whoami) {
            stop(fatal ? '飞书应用凭证无效或权限不足，已暂停自动重连，请检查 App ID / App Secret' : failure)
          } else {
            stop(failure, { preserveDesired: true })
            scheduleFeishuReconnect(failure)
          }
        } else {
          if (state === 'connected') reconnectAttempt = 0
          status(state === 'connected' && whoami ? 'whoami' : state)
          if (state === 'connected' && !whoami) {
            void track(deps.app.drainOutbox({ ignoreSchedule: true }).then(() => {})).catch(() => {})
          }
        }
      }, { domain: feishuDomain })
      connection = client
      const handlers: Handlers = {
        acceptIncomingMessage(msg) {
          if (!current() || whoami) return { shouldProcess: true }
          health.recordFeishuInbound()
          const bind = activeFinanceBind()
          if (bind && (!msg.chatType || msg.chatType === 'p2p') && /^ou_[\w-]+$/.test(msg.openId)) {
            const matched = msg.text.trim().match(/^绑定财务[\s:：-]*(\d{4})$/)
            if (matched && matched[1] === bind.code) return { shouldProcess: true }
          }
          return deps.app.acceptIncomingMessage(msg)
        },
        async handleIncomingMessage(msg) {
          if (!current()) return
          health.recordFeishuInbound()
          if (!whoami) {
            const bind = activeFinanceBind()
            if (bind && (!msg.chatType || msg.chatType === 'p2p') && /^ou_[\w-]+$/.test(msg.openId)) {
              const matched = msg.text.trim().match(/^绑定财务[\s:：-]*(\d{4})$/)
              if (matched && matched[1] === bind.code) {
                financeBind = undefined
                const openId = msg.openId
                broadcast('event: finance-bound\ndata: ' + JSON.stringify({ openId }) + '\n\n')
                update('feishu')
                try {
                  await client.sendText(openId, `✅ 已识别财务飞书 ID（${openId}），请通知老板回到本地 Kairo 确认并保存。`)
                } catch {
                  if (current()) deliveryError()
                }
                return
              }
            }
            return track(deps.app.handleIncomingMessage(msg))
          }
          if (captured || (msg.chatType && msg.chatType !== 'p2p') || !/^ou_[\w-]+$/.test(msg.openId)) return
          captured = true
          const openId = msg.openId
          // SSE 客户端会立即拉取状态，先更新草稿，保存后才切换权限。
          pendingBossId = openId
          broadcast('event: whoami\ndata: ' + JSON.stringify({ openId }) + '\n\n')
          try { await client.sendText(openId, `你的 BOSS_OPEN_ID 是 ${openId}，请回到本地 Kairo 确认并保存。`) }
          catch { if (current()) deliveryError() }
          finally { if (current()) stop() }
        },
        handleCardAction(action) {
          return current() && !whoami ? forCard(action.cardId).handleCardAction(action) : rejectAction('请先启动正式连接')
        },
        handleDispatchCardAction(action) {
          return current() && !whoami ? deps.app.handleDispatchCardAction(action) : rejectAction('请先启动正式连接')
        },
      }
      await client.start(handlers)
      if (current()) {
        reconnectAttempt = 0
        status(whoami ? 'whoami' : 'connected')
        if (!whoami) {
          await deps.app.drainOutbox({ ignoreSchedule: true }).catch(() => {})
          void track(deps.app.runDispatchDue().then(() => {})).catch(() => {})
          backfillStaffNames(client)
        }
      }
    } catch (err) {
      if (current()) {
        const fatal = isFatalFeishuAuthError(err)
        if (opts.autoRetry && !whoami && !fatal) {
          stop(failure, { preserveDesired: true })
          scheduleFeishuReconnect(failure)
        } else {
          stop(fatal ? '飞书应用凭证无效或权限不足，请检查 App ID / App Secret' : failure)
        }
      }
      throw new HttpError(502, failure)
    }
  }

  function hasReadyFeishuConfig() {
    const { appId, appSecret, bossOpenId } = deps.config
    return FEISHU_APP_ID_RE.test(appId) && !/^cli_x+$/i.test(appId)
      && !!appSecret && !/^x+$/i.test(appSecret)
      && /^ou_[\w-]+$/.test(bossOpenId) && !/^ou_x+$/i.test(bossOpenId)
  }

  return {
    get feishu() { return feishu }, get feishuDesired() { return feishuDesired },
    get connection() { return connection }, get pendingBossId() { return pendingBossId },
    clearPendingBoss() { pendingBossId = undefined },
    setFinanceBind(value?: { code: string, expiresAt: number }) { financeBind = value },
    start, stop, activeFinanceBind, clearReconnectTimer, hasReadyFeishuConfig,
  }
}
export type FeishuLifecycle = ReturnType<typeof createFeishuLifecycle>
