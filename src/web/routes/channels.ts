import { randomInt } from 'node:crypto'
import { ENGINES } from '../../codex.ts'
import { writeFeishuApprovalCapability } from '../../feishu-approval.ts'
import { inspectFeishuPermissions } from '../feishu-permissions.ts'
import { FEISHU_PERMISSION_JSON_TEMPLATE, FEISHU_PERMISSION_TEMPLATES } from '../feishu-setup.ts'
import { HttpError, check, oneOf, nonempty } from '../http.ts'
import type { RouteContext, ApiRequest } from '../route-context.ts'

export async function channelsRoutes(ctx: RouteContext, req: ApiRequest) {
  const { route, path, method, body } = req
  const { store, config, weixin, link, feishuSetup, options, externalHeartbeat, update } = ctx
  if (route === 'GET /api/weixin') return weixin.view()
  if (method === 'POST' && path.startsWith('/api/weixin/')) {
    const channel = weixin
    switch (path) {
      case '/api/weixin/test': channel.testReply(); break
      case '/api/weixin/login': await channel.login(oneOf(body.engine,ENGINES)); break
      case '/api/weixin/verify': channel.verify(nonempty(body.code)); break
      case '/api/weixin/disconnect': channel.disconnect(); break
      case '/api/weixin/approve': channel.pair(nonempty(body.id), true); break
      case '/api/weixin/revoke': await channel.pair(nonempty(body.id), false); break
      default: throw new HttpError(404,'请求不存在')
    }
    return weixin.view()
  }
  switch (route) {
    case 'GET /api/feishu/setup':
      return feishuSetup.view()
    case 'POST /api/feishu/setup/start': {
      const domain = body.domain === 'lark' ? 'lark' : 'feishu'
      return await feishuSetup.start(domain)
    }
    case 'POST /api/feishu/setup/confirm': {
      const sessionId = nonempty(body.sessionId)
      try {
        return await feishuSetup.confirm(sessionId)
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : '确认绑定失败')
      }
    }
    case 'POST /api/feishu/setup/cancel': {
      try {
        return feishuSetup.cancel('idle')
      } catch (err) {
        throw new HttpError(409, err instanceof Error ? err.message : '当前正在提交配置，请稍候')
      }
    }
    case 'GET /api/feishu/permissions/template':
      return { ok: true, json: FEISHU_PERMISSION_JSON_TEMPLATE, templates: FEISHU_PERMISSION_TEMPLATES }
    case 'POST /api/feishu/start':
    case 'POST /api/feishu/whoami':
      await link.start(path.endsWith('/whoami'))
      return { ok: true }
    case 'POST /api/feishu/stop':
      link.stop('', { manual: true })
      return { ok: true }
    case 'POST /api/feishu/permissions': {
      const report = await inspectFeishuPermissions(
        { appId: config.appId, appSecret: config.appSecret, domain: config.feishuDomain },
        options.feishuFetch ?? options.skillFetch,
      )
      if (report.ok) {
        const approvalItem = report.items.find(i => i.id === 'approval')
        if (approvalItem) {
          writeFeishuApprovalCapability((k, v, ts) => store.setMeta(k, v, ts), config.appId || 'feishu', {
            state: approvalItem.granted ? 'available' : 'permission_missing',
            checkedAt: report.checkedAt,
            ...(approvalItem.granted ? {} : { errorCode: 99991672, reason: '飞书应用未开通「审批」权限（approval:approval）' }),
          })
          update('approval-audit')
        }
      }
      return report
    }
    case 'POST /api/feishu/bind-finance': {
      check(link.hasReadyFeishuConfig(), '请先保存并连接飞书（需先配置 App ID、App Secret 和老板 Open ID）')
      if (link.feishu.status !== 'connected' || !link.connection) await link.start(false)
      const code = String(randomInt(1000, 10000))
      link.setFinanceBind({ code, expiresAt: Date.now() + 5 * 60_000 })
      update('feishu')
      return { ok: true, ...link.activeFinanceBind()! }
    }
    case 'POST /api/feishu/bind-finance/cancel':
      link.setFinanceBind()
      update('feishu')
      return { ok: true }
    case 'POST /api/heartbeat/test': {
      const result = await externalHeartbeat.pingNow()
      update('health')
      return result
    }
    case 'POST /api/connection/test': {
      const activeRunner = options.runner ?? config.runner
      const engineLabel = {default:'Codex', agy:'Antigravity', workbuddy:'WorkBuddy', dsh:'DeepSeek Harness'}[config.feishuEngine]
      const verified = (config.feishuEngine === 'workbuddy' || config.feishuEngine === 'dsh')
        ? ctx.models.getVerifiedCheck(config.feishuEngine)
        : undefined
      const codex = verified
        ? verified.result
        : activeRunner.check
          ? await activeRunner.check(config.feishuEngine)
          : { ok: true, detail: '本机执行器已就绪' }
      let feishuCheck: { ok: boolean, detail: string }
      if (!link.hasReadyFeishuConfig()) {
        feishuCheck = { ok: false, detail: '请先填写飞书 App ID、App Secret 和老板 Open ID' }
      } else {
        try {
          if (link.feishu.status !== 'connected' || !link.connection) await link.start(false)
          const pingText = codex.ok
            ? `✅ Kairo 连接测试成功！飞书与本机 ${engineLabel} 已打通，随时可以开始对话。`
            : `⚠️ Kairo 飞书通道已连通，但本机 ${engineLabel} 尚未就绪，请先在设置中检查登录状态。`
          await link.connection!.sendText(config.bossOpenId, pingText)
          feishuCheck = { ok: true, detail: '飞书长连接正常，已向你的飞书发送测试消息' }
        } catch (error) {
          const msg = error instanceof HttpError ? error.message : '飞书测试消息发送失败，请检查机器人发消息权限'
          feishuCheck = { ok: false, detail: msg }
        }
      }
      const ok = codex.ok && feishuCheck.ok
      return {
        ok,
        feishu: feishuCheck,
        codex,
        summary: ok ? `连接成功！飞书测试消息已发出，本机 ${engineLabel} 账号就绪。` : '部分连接未通过，请查看下方明细。',
      }
    }
  }
  throw new HttpError(404, '接口不存在')
}
