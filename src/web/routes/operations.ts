import { lstat, open } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { redactLog } from '../../supervisor.ts'
import { HttpError, check } from '../http.ts'
import type { RouteContext, ApiRequest } from '../route-context.ts'

const LOG_TAIL_BYTES = 128 * 1024

async function readLogTail(ctx: RouteContext, query: URLSearchParams) {
  const source = query.get('source') ?? 'server'
  check(query.getAll('source').length <= 1 && (source === 'server' || source === 'crash'), '日志来源无效')
  const rawLines = query.get('lines') ?? '200'
  const count = Number(rawLines)
  check(query.getAll('lines').length <= 1 && /^\d+$/.test(rawLines) && count >= 1 && count <= 500, '日志行数须为 1 到 500 的整数')

  const dir = join(dirname(ctx.envPath), 'data')
  const file = join(dir, source === 'server' ? 'server.log' : 'crash.log')
  try {
    // 禁止通过目录联接、符号链接或硬链接将只读日志接口指向其他文件。
    if (!(await lstat(dir)).isDirectory()) throw new HttpError(403, '日志目录不可用')
    const before = await lstat(file)
    if (!before.isFile() || before.nlink > 1) throw new HttpError(403, '日志文件不可用')
    const handle = await open(file, 'r')
    try {
      const stat = await handle.stat()
      if (stat.dev !== before.dev || stat.ino !== before.ino) throw new HttpError(409, '日志文件已切换，请刷新')
      const length = Math.min(stat.size, LOG_TAIL_BYTES)
      const offset = stat.size - length
      const buffer = Buffer.alloc(length)
      const { bytesRead } = await handle.read(buffer, 0, length, offset)
      const tail = buffer.toString('utf8', 0, bytesRead)
      // 截断处可能是 UTF-8 字符或凭据的中段，丢弃不完整的首行。
      const start = offset ? tail.indexOf('\n') + 1 : 0
      const complete = offset && !start ? '' : tail.slice(start)
      const safe = redactLog(complete, [
        ctx.config.appSecret, ctx.config.heartbeatUrl, ctx.config.mcpSecret, ctx.config.workbuddyKey, ctx.config.dshKey,
        ctx.options.shutdownToken, ctx.options.promoteSecret,
      ])
      const rows = safe.split(/\r\n?|\n/)
      while (rows.at(-1) === '') rows.pop()
      const lines = rows.slice(-count)
      return { ok: true, source, exists: true, sizeBytes: stat.size, updatedAt: stat.mtime.toISOString(), lines, text: lines.join('\n') }
    } finally {
      await handle.close()
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    return { ok: true, source, exists: false, sizeBytes: 0, updatedAt: null, lines: [], text: '' }
  }
}

export async function operationsRoutes(ctx: RouteContext, req: ApiRequest) {
  const { route, path, method, body } = req
  const { app, owner, weixin, state, currentHealth, update, recovery, restart, serverMeta, license, promote, getPromotionState } = ctx
  switch (route) {
    case 'GET /api/state': return state()
    case 'GET /api/health':
    case 'GET /api/health/ready': {
      const snap = currentHealth()
      if (!snap.sqlite.ok) throw new HttpError(503, snap.sqlite.error || '数据库未就绪')
      const promo = getPromotionState()
      return {
        ok: true,
        server: serverMeta,
        licensed: license.isLicensed(),
        promoted: promo.promoted,
        ...(promo.readyNonce ? { readyNonce: promo.readyNonce } : {}),
        ...snap,
      }
    }
    case 'GET /api/health/live':
      return { ok: true, pid: process.pid, bootId: serverMeta.bootId, version: serverMeta.version, ts: Date.now() }
    case 'POST /api/system/restart':
      return await restart()
    case 'POST /api/system/shutdown':
      return ctx.requestShutdown(body.token)
    case 'GET /api/system/logs':
      return readLogTail(ctx, req.query)
    case 'POST /api/system/promote': {
      check(typeof body.secret === 'string' && body.secret.trim().length > 0, '缺少晋升凭证')
      return await promote(body.secret.trim())
    }
  }
  if (route === 'GET /api/outbox') {
    return { summary: app.outbox.summary(owner), items: app.outbox.list(owner, undefined, 100) }
  }
  if (route === 'POST /api/recovery/run') {
    recovery.report = await app.recoverOnStartup({
      mode: 'manual',
      activeInboxIds: weixin.getActiveInboxIds(),
      replayWeixinInbox: item => Promise.resolve(weixin.replayInboxItem(item)),
    })
    const drained = await app.drainOutbox({ ignoreSchedule: true })
    update('recovery')
    return { ok: true, report: recovery.report, drained }
  }
  const outboxAct = path.match(/^\/api\/outbox\/([^/]+)\/(retry|resolve)$/)
  if (outboxAct && method === 'POST') {
    const id = outboxAct[1]
    if (outboxAct[2] === 'retry') {
      const retried = app.outbox.manualRetry(owner, id)
      if (!retried) throw new HttpError(404, '待补发记录不存在或当前状态不支持重试')
      const delivery = await app.deliverOutboxItem(retried, true)
      update('outbox')
      return { ok: delivery.status === 'accepted', delivery, item: app.outbox.getById(id) }
    }
    const note = body.note === undefined ? '老板已人工核对确认' : (check(typeof body.note === 'string' && body.note.length <= 400, '备注过长'), body.note.trim() || '老板已人工核对确认')
    const resolved = app.outbox.manualResolve(owner, id, note)
    if (!resolved) throw new HttpError(404, '待补发记录不存在或已结案')
    update('outbox')
    return { ok: true, item: resolved }
  }
  throw new HttpError(404, '接口不存在')
}
