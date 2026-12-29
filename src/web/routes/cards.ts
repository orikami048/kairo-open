import { isFeishuApprovalPermissionError, readFeishuApprovalCapability, writeFeishuApprovalCapability } from '../../feishu-approval.ts'
import { LOCAL_BOSS_ID } from '../../store.ts'
import { inspectFeishuPermissions } from '../feishu-permissions.ts'
import { HttpError, check, oneOf } from '../http.ts'
import type { RouteContext, ApiRequest } from '../route-context.ts'

export async function cardsRoutes(ctx: RouteContext, req: ApiRequest) {
  const { route, path, method, body } = req
  const { store, config, app, owner, link, options, forCard, update } = ctx
  const FINANCE_ACTION_STATUSES = ['paid', 'returned', 'cancelled'] as const
  switch (route) {
    case 'GET /api/finance/approvals':
      return { approvals: store.listFinanceApprovals(owner), summary: store.financeSummary(owner) }
    case 'GET /api/approvals/feishu': {
      const accountId = config.appId || 'feishu'
      const capability = readFeishuApprovalCapability(k => store.getMeta(k), accountId)
      const records = store.listApprovalAuditRecords(owner, 100).map(rec => ({
        ...rec,
        permissionSkipped: (rec.syncState === 'disabled' && capability.state === 'permission_missing')
          || (rec.syncState === 'failed' && isFeishuApprovalPermissionError(undefined, rec.syncError)),
      }))
      const permissionSkipped = records.filter(r => r.permissionSkipped).length
      const actionableFailed = records.filter(r => r.syncState === 'failed' && !r.permissionSkipped).length
      return {
        approvalCode: store.getMeta('feishu_ext_approval_code:' + accountId) || '',
        capability,
        records,
        summary: {
          total: records.length,
          synced: records.filter(r => r.syncState === 'synced').length,
          pending: records.filter(r => r.syncState === 'pending').length,
          failed: records.filter(r => r.syncState === 'failed').length,
          disabled: records.filter(r => r.syncState === 'disabled').length,
          permissionSkipped,
          actionableFailed,
        },
      }
    }
    case 'POST /api/approvals/feishu/check': {
      const accountId = config.appId || 'feishu'
      const report = await inspectFeishuPermissions(
        { appId: config.appId, appSecret: config.appSecret },
        options.feishuFetch ?? options.skillFetch,
      )
      if (report.ok) {
        const approvalItem = report.items.find(i => i.id === 'approval')
        const granted = Boolean(approvalItem?.granted)
        writeFeishuApprovalCapability((k, v, ts) => store.setMeta(k, v, ts), accountId, {
          state: granted ? 'available' : 'permission_missing',
          checkedAt: report.checkedAt,
          ...(granted ? {} : { errorCode: 99991672, reason: '飞书应用未开通「审批」权限（approval:approval）' }),
        })
        update('approval-audit')
        return {
          ok: granted,
          capability: readFeishuApprovalCapability(k => store.getMeta(k), accountId),
          detail: granted
            ? '已检测到 approval:approval 权限，后续拍板将自动同步飞书审批中心。'
            : '尚未开通 approval:approval 权限；不影响财务打款卡与本地台账，开通并发布应用版本后再点重新检测即可。',
        }
      }
      // 若应用本身无读取权限列表权限（application/v6/scopes 不可用），复位为 unknown 允许下次拍板或手动补发时直接探测
      writeFeishuApprovalCapability((k, v, ts) => store.setMeta(k, v, ts), accountId, {
        state: 'unknown',
        checkedAt: Date.now(),
        reason: report.error,
      })
      update('approval-audit')
      return {
        ok: false,
        capability: readFeishuApprovalCapability(k => store.getMeta(k), accountId),
        detail: report.error || '无法读取权限清单，已重置为待探测状态；下次拍板或点击单条补发时将自动验证。',
      }
    }
    case 'POST /api/cards/notify/test': {
      if (!link.hasReadyFeishuConfig()) {
        return { ok: false, channel: 'feishu' as const, detail: '请先填写飞书 App ID、App Secret 和老板 Open ID' }
      }
      try {
        if (link.feishu.status !== 'connected' || !link.connection) await link.start(false)
        await link.connection!.sendText(
          config.bossOpenId,
          '✅ Kairo 决策卡飞书提醒测试成功！今后需要你拍板的事项会以交互卡片推送到这里。',
        )
        return { ok: true, channel: 'feishu' as const, detail: '已向老板飞书发送测试提醒' }
      } catch (error) {
        const msg = error instanceof HttpError ? error.message : '飞书测试提醒发送失败，请检查机器人发消息权限'
        return { ok: false, channel: 'feishu' as const, detail: msg }
      }
    }
  }
  const cardDeliveries = path.match(/^\/api\/cards\/([^/]+)\/deliveries$/)
  if (cardDeliveries && method === 'GET') {
    const targetCard = store.getCard(cardDeliveries[1])
    const finOwnerMatch = !!targetCard?.payload.financeApproval &&
      store.getFinanceApprovalById(targetCard.payload.financeApproval.approvalId)?.ownerOpenId === owner
    if (!targetCard || (targetCard.targetOpenId !== owner && targetCard.targetOpenId !== LOCAL_BOSS_ID && !finOwnerMatch)) {
      throw new HttpError(404, '卡片不存在')
    }
    return { cardId: targetCard.cardId, deliveries: store.listCardDeliveries(targetCard.cardId) }
  }
  const card = path.match(/^\/api\/cards\/([^/]+)\/act$/)
  if (card && method === 'POST') {
    const { choiceIndex, note, optionsVersion } = body
    check(choiceIndex === undefined || typeof choiceIndex === 'number')
    check(note === undefined || typeof note === 'string')
    check(optionsVersion === undefined || (typeof optionsVersion === 'number' && Number.isSafeInteger(optionsVersion) && optionsVersion >= 0), '卡片版本参数无效')
    const response = forCard(card[1]).handleCardAction({ cardId: card[1], operatorOpenId: owner, choiceIndex, note, optionsVersion }, 'web')
    return { ok: response.toast.type === 'success', response }
  }
  const approvalSync = path.match(/^\/api\/approvals\/feishu\/([^/]+)\/sync$/)
  if (approvalSync && method === 'POST') {
    const result = await app.retryFeishuApprovalSync(approvalSync[1])
    if (!result.record && !result.ok) throw new HttpError(404, result.detail)
    update('approval-audit')
    return result
  }
  const finAction = path.match(/^\/api\/finance\/approvals\/([^/]+)\/(dispatch|status)$/)
  if (finAction && method === 'POST') {
    const approvalId = finAction[1]
    if (finAction[2] === 'dispatch') {
      const result = await app.dispatchFinanceApproval(approvalId)
      if (!result.approval && !result.ok) throw new HttpError(404, result.detail)
      return result
    }
    const nextStatus = oneOf(body.status, FINANCE_ACTION_STATUSES)
    const note = body.voucherNote === undefined ? '' : (check(typeof body.voucherNote === 'string' && body.voucherNote.length <= 600, '备注过长'), body.voucherNote)
    let expectedVersion: number | undefined
    if (body.expectedVersion !== undefined) {
      check(typeof body.expectedVersion === 'number' && Number.isSafeInteger(body.expectedVersion) && body.expectedVersion > 0, '版本号无效')
      expectedVersion = body.expectedVersion
    }
    const res = await app.setFinanceApprovalStatus(approvalId, nextStatus, note, owner, expectedVersion)
    if (!res.ok) {
      if (res.reason === 'not_found') throw new HttpError(404, '审批单不存在')
      if (res.reason === 'terminal') throw new HttpError(409, '该审批单已结单或作废，不可重复修改状态')
      throw new HttpError(409, '审批单状态已变更，请刷新页面后重试')
    }
    return { ok: true, approval: res.approval, notified: res.notified, notifyDetail: res.notifyDetail }
  }
  throw new HttpError(404, '接口不存在')
}
