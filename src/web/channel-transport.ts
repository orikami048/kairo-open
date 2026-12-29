import { normalizeDelivery } from '../feishu.ts'
import type { DeliveryResult, FeishuTransport, SendOptions } from '../feishu.ts'
import { HealthRegistry } from '../health.ts'
import { Store } from '../store.ts'
import type { AppConfig } from '../main.ts'
import type { WebOptions } from './http.ts'
import type { Settings } from './env-settings.ts'
import type { FeishuLifecycle } from './feishu-lifecycle.ts'

export function createChannelTransport(deps: {
  identity: AppConfig & { appAccountId: string }, config: Settings, store: Store, link: FeishuLifecycle,
  health: HealthRegistry, options: WebOptions,
  deliveryError: (detail?: string) => void,
}): FeishuTransport {
  const { identity, store, health, link, options, deliveryError } = deps
  // 解耦飞书 WS 与 HTTP 发件：WS 短暂重连期间（link.feishuDesired=true）仍允许独立 HTTP 外发，避免无谓丢单
  // 同时强校验 bossOpenId 与 appAccountId，防止切应用后旧实例跨应用外发
  const active = () =>
    (link.feishu.status === 'connected' || (link.feishu.status === 'connecting' && link.feishuDesired))
    && identity.bossOpenId === deps.config.bossOpenId
    && identity.appAccountId === (deps.config.appId || 'feishu')
      ? link.connection
      : undefined
  const patchQueues = new Map<string, Promise<DeliveryResult>>()
  const serializePatch = (cardId: string, fn: () => Promise<DeliveryResult>): Promise<DeliveryResult> => {
    const prev = patchQueues.get(cardId) ?? Promise.resolve<DeliveryResult>({ status: 'accepted' })
    const next = prev.catch(() => ({ status: 'accepted' as const })).then(fn)
    const tracked = next.finally(() => {
      if (patchQueues.get(cardId) === tracked) patchQueues.delete(cardId)
    })
    patchQueues.set(cardId, tracked)
    return tracked
  }
  const transport: FeishuTransport = {
    async start() {},
    isConnected() { return Boolean(active()) },
    async sendText(id, text, opts?: SendOptions): Promise<DeliveryResult> {
      const conn = active()
      if (!conn) {
        deliveryError('飞书当前未连接，消息未发出。')
        return { status: 'retryable', reason: '飞书当前未连接' }
      }
      try {
        const res = normalizeDelivery(await conn.sendText(id, text, opts))
        health.recordFeishuHttp(res.status === 'accepted', res.status === 'accepted' ? undefined : res.reason)
        return res
      } catch (err) {
        const reason = err instanceof Error ? err.message : '飞书发送失败'
        health.recordFeishuHttp(false, reason)
        deliveryError()
        return { status: 'retryable', reason }
      }
    },
    async sendBossNotice(text, opts?: SendOptions): Promise<DeliveryResult> {
      const conn = active()
      if (!conn) {
        deliveryError('飞书当前未连接，通知未发出。')
        return { status: 'retryable', reason: '飞书当前未连接' }
      }
      try {
        const res = normalizeDelivery(await conn.sendText(identity.bossOpenId, text, opts))
        health.recordFeishuHttp(res.status === 'accepted', res.status === 'accepted' ? undefined : res.reason)
        return res
      } catch (err) {
        const reason = err instanceof Error ? err.message : '飞书发送失败'
        health.recordFeishuHttp(false, reason)
        deliveryError()
        return { status: 'retryable', reason }
      }
    },
    async sendCard(id, card, opts?: SendOptions) {
      if (card.payload.financeApproval) {
        const conn = active()
        if (!conn) {
          store.recordCardDelivery({
            cardId: card.cardId, provider: 'feishu', accountId: identity.appAccountId,
            recipientId: id, deliveryState: 'failed', isFailover: false, error: '飞书当前未连接',
          })
          deliveryError('飞书当前未连接，财务审批卡未发出，已进入持久化补发队列。')
          return ''
        }
        try {
          const msgId = await conn.sendCard(id, card, opts)
          health.recordFeishuHttp(!!msgId, msgId ? undefined : '财务卡发送未返回 ID')
          store.recordCardDelivery({
            cardId: card.cardId, provider: 'feishu', accountId: identity.appAccountId,
            recipientId: id, remoteMessageId: msgId || undefined,
            deliveryState: msgId ? 'delivered' : 'failed', isFailover: false,
            error: msgId ? '' : '财务卡发送未返回 ID',
          })
          return msgId
        } catch (err) {
          const reason = err instanceof Error ? err.message : '财务卡发送失败'
          health.recordFeishuHttp(false, reason)
          store.recordCardDelivery({
            cardId: card.cardId, provider: 'feishu', accountId: identity.appAccountId,
            recipientId: id, deliveryState: 'failed', isFailover: false, error: reason,
          })
          deliveryError('财务审批卡推送失败，已进入持久化补发队列，也可在「待拍板 → 财务台账」一键补发。')
          return ''
        }
      }
      const conn = active()
      let feishuReason = '飞书当前未连接'
      let feishuThrown: unknown
      if (conn) {
        try {
          const msgId = await conn.sendCard(id, card, opts)
          health.recordFeishuHttp(!!msgId, msgId ? undefined : '卡片发送未返回 ID')
          if (msgId) {
            store.recordCardDelivery({
              cardId: card.cardId, provider: 'feishu', accountId: identity.appAccountId,
              recipientId: id, remoteMessageId: msgId, deliveryState: 'delivered', isFailover: false,
            })
            return msgId
          }
          feishuReason = '卡片发送未返回 ID'
        } catch (error) {
          feishuReason = error instanceof Error ? error.message : '卡片发送失败'
          health.recordFeishuHttp(false, feishuReason)
          feishuThrown = error
        }
      }
      store.recordCardDelivery({
        cardId: card.cardId, provider: 'feishu', accountId: identity.appAccountId,
        recipientId: id, deliveryState: 'failed', isFailover: false, error: feishuReason,
      })
      if (feishuThrown) {
        if (card.payload.urgent || card.kind === 'redline_alert') throw feishuThrown
        deliveryError()
      }
      return ''
    },
    async patchCard(id, card): Promise<DeliveryResult> {
      return serializePatch(card.cardId, async () => {
        // 每次发送前重读数据库最新状态，避免延迟的 open 补充刷新覆盖已拍板的 done/closed 卡片
        const latestCard = store.getCard(card.cardId) ?? card
        const isFinished = latestCard.state === 'done' || latestCard.state === 'closed'
        const feishuDeliveries = store.listCardDeliveries(latestCard.cardId).filter(d => d.provider === 'feishu')
        if (feishuDeliveries.length > 0) {
          const targetDeliveries = feishuDeliveries.filter(
            d => (d.deliveryState === 'delivered' || d.deliveryState === 'synced') && d.remoteMessageId,
          )
          let retryableReason = ''
          for (const d of targetDeliveries) {
            const conn = active()
            if (!conn) {
              retryableReason ||= '飞书当前未连接'
              continue
            }
            try {
              const res = normalizeDelivery(await conn.patchCard(d.remoteMessageId!, latestCard))
              if (res.status === 'accepted') {
                if (isFinished) store.markCardDeliverySynced(latestCard.cardId, 'feishu', d.remoteMessageId)
              } else {
                retryableReason ||= res.reason
              }
            } catch (err) {
              deliveryError()
              retryableReason ||= err instanceof Error ? err.message : '飞书更新失败'
            }
          }
          const knownPrimary = feishuDeliveries.some(d =>
            (d.deliveryState === 'delivered' || d.deliveryState === 'synced') && d.remoteMessageId === id,
          )
          if (!knownPrimary && id && !id.startsWith('wx:')) {
            const conn = active()
            if (!conn) {
              retryableReason ||= '飞书当前未连接'
            } else {
              try {
                const res = normalizeDelivery(await conn.patchCard(id, latestCard))
                if (res.status !== 'accepted') retryableReason ||= res.reason
              } catch (err) {
                deliveryError()
                retryableReason ||= err instanceof Error ? err.message : '飞书更新失败'
              }
            }
          }
          return retryableReason ? { status: 'retryable', reason: retryableReason } : { status: 'accepted' }
        }
        if (id.startsWith('wx:')) return { status: 'accepted' }
        const conn = active()
        if (!conn) return { status: 'retryable', reason: '飞书当前未连接' }
        try { return normalizeDelivery(await conn.patchCard(id, latestCard)) }
        catch (err) {
          deliveryError()
          return { status: 'retryable', reason: err instanceof Error ? err.message : '飞书更新失败' }
        }
      })
    },
    async sendRawCard(id, card, opts) {
      try { return await active()?.sendRawCard?.(id, card, opts) ?? '' }
      catch { return '' }
    },
    async patchRawCard(id, card, retry) {
      const conn = active()
      if (!conn?.patchRawCard) throw new Error('飞书当前未连接')
      await conn.patchRawCard(id, card, retry)
    },
    async getUserName(openId) {
      try { return await active()?.getUserName?.(openId) }
      catch { return undefined }
    },
    async lookupUserName(openId, force) {
      const conn = active()
      if (!conn) return { status: 'transient', reason: '飞书当前未连接', retryable: true }
      if (conn.lookupUserName) {
        try { return await conn.lookupUserName(openId, force) }
        catch (err) {
          return { status: 'transient', reason: err instanceof Error ? err.message : '通讯录查询失败', retryable: true }
        }
      }
      try {
        const name = await conn.getUserName?.(openId)
        return name
          ? { name, status: 'ok', retryable: false }
          : { status: 'not_found', reason: '当前通道未返回员工姓名', retryable: false }
      } catch (err) {
        return { status: 'transient', reason: err instanceof Error ? err.message : '通讯录查询失败', retryable: true }
      }
    },
    async addReaction(messageId, emojiType) {
      try { await active()?.addReaction?.(messageId, emojiType) }
      catch {}
    },
    async downloadResource(messageId, fileKey, type) {
      try { return await active()?.downloadResource?.(messageId, fileKey, type) }
      catch { return undefined }
    },
    async uploadImage(buffer) {
      try { return await active()?.uploadImage?.(buffer) }
      catch { return undefined }
    },
    async sendImage(openId, imageKey, opts) {
      const conn = active()
      if (!conn?.sendImage) return { status: 'retryable', reason: '飞书当前未连接' }
      try { return normalizeDelivery(await conn.sendImage(openId, imageKey, opts)) }
      catch (err) { return { status: 'retryable', reason: err instanceof Error ? err.message : '飞书发图失败' } }
    },
    async sendFile(openId, buffer, fileName, opts) {
      const conn = active()
      if (!conn?.sendFile) return { status: 'retryable', reason: '飞书当前未连接' }
      try { return normalizeDelivery(await conn.sendFile(openId, buffer, fileName, opts)) }
      catch (err) { return { status: 'retryable', reason: err instanceof Error ? err.message : '飞书发文件失败' } }
    },
    supportsExternalApproval() {
      return !options.transportFactory || !!link.connection?.syncExternalApproval
    },
    async syncExternalApproval(input, cachedApprovalCode, opts) {
      const conn = active()
      if (!conn) {
        return { status: 'retryable', reason: '飞书当前未连接' }
      }
      if (!conn.syncExternalApproval) {
        return { status: 'rejected', reason: '当前飞书通道未启用三方审批同步' }
      }
      try {
        const res = await conn.syncExternalApproval(input, cachedApprovalCode, opts)
        health.recordFeishuHttp(res.status === 'accepted', res.status === 'accepted' ? undefined : res.reason)
        return res
      } catch (err) {
        const reason = err instanceof Error ? err.message : '飞书审批留痕同步失败'
        health.recordFeishuHttp(false, reason)
        return { status: 'retryable', reason }
      }
    },
  }
  return transport
}
