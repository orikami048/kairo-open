import { normalizeDelivery, renderStaffReplyCard, renderStaffThinkingCard } from '../feishu.ts'
import type { DeliveryResult, FeishuTransport } from '../feishu.ts'

export interface StaffTurn {
  newerMedia: AbortController
  group: { progress?: Promise<string>, startedAt?: number, merged?: boolean }
}

// 文字和后续附件共用一张进度卡。交接时等前一轮的在途更新结束，避免旧动画覆盖最终答复。
export function startStaffProgress(
  transport: FeishuTransport,
  employeeOpenId: string,
  recordAck: (text: string) => void,
  group?: StaffTurn['group'],
) {
  const startedAt = group?.startedAt ?? Date.now()
  const stageFor = (sec: number) =>
    sec < 6 ? '已收到你的消息，秘书正在理解情况'
    : sec < 18 ? '正在核对上下文与细节'
    : '正在整理回复或准备向老板汇报'
  let stopped = false
  let ticker: NodeJS.Timeout | undefined
  let launchTimer: NodeJS.Timeout | undefined
  let tickInFlight: Promise<void> | undefined
  let launched = group?.progress

  const animate = (id: string) => {
    if (stopped || !id || !transport.patchRawCard) return
    const patch = transport.patchRawCard.bind(transport)
    let lastTickAt = Date.now()
    ticker = setInterval(() => {
      if (stopped || tickInFlight) return
      const now = Date.now()
      const elapsed = Math.max(1, Math.floor((now - startedAt) / 1000))
      if (elapsed > 10 && now - lastTickAt < 3000) return
      lastTickAt = now
      tickInFlight = patch(id, renderStaffThinkingCard(elapsed, stageFor(elapsed)), false)
        .catch(() => {})
        .finally(() => { tickInFlight = undefined })
    }, 1000)
    ticker.unref()
  }

  if (launched) {
    void launched.then(animate)
  } else {
    const canAnimate = transport.sendRawCard && transport.patchRawCard
    launchTimer = setTimeout(() => {
      if (stopped) return
      if (transport.sendRawCard && transport.patchRawCard) {
        launched = transport.sendRawCard(employeeOpenId, renderStaffThinkingCard(1, stageFor(1))).catch(() => '')
        void launched.then(animate)
      } else {
        const ack = '⏳ 已收到，秘书正在帮你整理，请稍候片刻…'
        launched = transport.sendText(employeeOpenId, ack).then(() => { recordAck(ack); return '' }).catch(() => '')
      }
    }, canAnimate ? 400 : 3500)
    launchTimer.unref()
  }

  const stop = () => {
    stopped = true
    clearTimeout(launchTimer)
    clearInterval(ticker)
  }
  const ready = async () => {
    const [id] = await Promise.all([launched, tickInFlight])
    return id ?? ''
  }
  const handover = () => {
    if (group && launched) {
      group.startedAt = startedAt
      group.progress = ready()
    }
  }
  const deliverStaffReply = async (text: string, title: string, beforeSend?: () => boolean): Promise<DeliveryResult> => {
    const id = await ready()
    if (beforeSend && !beforeSend()) {
      return { status: 'rejected', reason: '发送前权限或规则已失效' }
    }
    if (id && transport.patchRawCard) {
      try {
        await transport.patchRawCard(id, renderStaffReplyCard(text, title), true)
        return { status: 'accepted', remoteId: id }
      } catch { /* 原地更新失败时改发普通文本 */ }
      if (beforeSend && !beforeSend()) {
        return { status: 'rejected', reason: '发送前权限或规则已失效' }
      }
    }
    return normalizeDelivery(await transport.sendText(employeeOpenId, text))
  }
  return { stop, ready, handover, deliverStaffReply }
}
