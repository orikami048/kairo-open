import { $, esc, state, api, on, toast, busy, stamp } from './shared.js'
import { askConfirm, askText } from './dialog.js'
import { refreshState, restartKairo } from './updates.js'

const panelRequests = new Map()
let heartbeatDirty = false
let logSource = 'server'
let logRequest = 0

function formatUptime(sec) {
  const s = Math.max(0, Math.floor(sec || 0))
  const d = Math.floor(s / 86400)
  const h = Math.floor((s % 86400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  if (d > 0) return `${d} 天 ${h} 小时`
  if (h > 0) return `${h} 小时 ${m} 分钟`
  return m ? `${m} 分钟` : '不到 1 分钟'
}

function renderHealth(d) {
  const srv = d.server || {}
  const health = d.health || {}
  const pool = health.aiPool || {}
  const out = d.outboxSummary || {}
  const pendingCount = out.actionablePending ?? ((out.pending || 0) + (out.retryWait || 0))
  const reviewCount = out.needsReview ?? (out.unknown || 0)
  const count = pendingCount + reviewCount
  const sqliteFailed = health.sqlite?.ok === false
  const badge = $('settings-runtime-status')
  badge.dataset.status = sqliteFailed ? 'error' : count ? 'verify' : 'connected'
  badge.textContent = sqliteFailed ? '数据异常' : count ? `${count} 条消息待处理` : '运行正常'
  $('runtime-outbox-count').hidden = !count
  $('runtime-outbox-count').textContent = `${count} 条`
  $('btn-restart-service').hidden = !srv.canRestart
  $('runtime-server-meta').textContent = sqliteFailed ? '请到「授权与更新」联系客服。'
    : `v${srv.version || '0.1.0'} · 已运行${formatUptime(health.process?.uptimeSec)}`
  const items = [
    ['本地数据', sqliteFailed ? '异常' : '正常', sqliteFailed ? 'red' : 'green'],
    ['飞书', d.feishu?.status === 'connected' ? '在线' : d.feishu?.status === 'connecting' ? '连接中' : '未连接', d.feishu?.status === 'connected' ? 'green' : ''],
    ['AI 任务', pool.activeGlobal || pool.queued ? `运行 ${pool.activeGlobal || 0} · 排队 ${pool.queued || 0}` : '空闲', ''],
    ['消息', reviewCount ? `${reviewCount} 条待核对` : pendingCount ? `${pendingCount} 条待发送` : '无待发消息', count ? 'amber' : ''],
  ]
  $('runtime-health-grid').innerHTML = items.map(([label, value, tone]) =>
    `<div class="runtime-metric"><span>${esc(label)}</span><strong class="${tone}">${esc(value)}</strong></div>`,
  ).join('')

  const rec = $('runtime-recovery-note')
  if (rec) {
    const rep = d.recoveryReport
    const ranLabel = rep ? stamp(rep.ranAt || rep.generatedAt) : ''
    rec.textContent = rep
      ? `上次恢复 ${ranLabel} · 消息 ${rep.inboxReplayed ?? rep.recoveredInbox ?? 0} 条 · 拍板卡 ${rep.recoveredCards || 0} 张 · 清理草稿 ${rep.expiredIntakes || 0} 条`
      : ''
  }

  const hbHint = $('heartbeat-status-hint')
  if (hbHint && d.config) {
    const hb = health.externalHeartbeat || {}
    if (d.config.hasHeartbeatUrl) {
      const last = hb.lastOkAt ? `最近成功 ${stamp(hb.lastOkAt)}` : hb.lastError ? `最近失败：${hb.lastError}` : '等待首次发送'
      hbHint.textContent = `已启用 · 目标 ${d.config.heartbeatTarget || '已配置'} · 每 ${d.config.heartbeatIntervalSec || 60} 秒 · ${last}`
    } else {
      hbHint.textContent = '未开启外部监控'
    }
  }
  if (!heartbeatDirty && d.config) {
    if ($('cfg-heartbeat-interval')) $('cfg-heartbeat-interval').value = String(d.config.heartbeatIntervalSec || 60)
    if ($('cfg-heartbeat-url')) {
      $('cfg-heartbeat-url').placeholder = d.config.hasHeartbeatUrl
        ? `已保存 (${d.config.heartbeatTarget || 'HTTPS'})，留空保持不变`
        : 'https://hc-ping.com/xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx'
    }
  }
}

const deliveryLabels = {
  dispatch_send: '任务通知', dispatch_remind: '任务提醒', dispatch_boss_card: '进度卡',
  dispatch_card_patch: '进度更新', dispatch_boss_notice: '任务进展', employee_reply: '员工回复',
  finance_dispatch: '付款通知', finance_notice: '财务提醒', feishu_approval_sync: '飞书审批',
  auto_reply: '自动回复', boss_notice: '老板通知', boss_card: '决策卡', boss_artifact: '文件', card_patch: '卡片更新',
}

function renderOutbox(outboxData) {
  const host = $('runtime-outbox-list')
  const isPermReject = item => item.effectType === 'feishu_approval_sync'
    && item.state === 'rejected'
    && /99991672|approval:approval|缺少.{0,12}权限|权限不足|未开通/i.test(item.lastError || '')
  const active = (outboxData.items || [])
    .filter(i => i.state !== 'accepted' && i.state !== 'expired' && !isPermReject(i))
    .slice(0, 20)
  if (!active.length) {
    host.innerHTML = '<p class="meta">最近没有需要补发的消息。</p>'
    return
  }
  const stateLabel = {
    pending: ['等待重试', 'amber'],
    sending: ['发送中', 'blue'],
    retry_wait: ['等待重试', 'amber'],
    unknown: ['需人工核对', 'red'],
    rejected: ['已拒绝', 'red'],
    expired: ['已过期', ''],
  }
  host.innerHTML = active.map(item => {
    const [label, tone] = stateLabel[item.state] || [item.state, '']
    return `<div class="runtime-row">
      <div class="runtime-row-main">
        <div class="runtime-row-head">
          <span class="chip ${tone}">${esc(label)}</span>
          <b>${esc(deliveryLabels[item.effectType] || '消息')}</b>
          <small class="meta">${esc(stamp(item.updatedAt || item.createdAt))}</small>
        </div>
        <p class="meta">${esc(item.lastError || `已尝试 ${item.attempts} 次`)}</p>
      </div>
      <div class="runtime-row-actions">
        ${['retry_wait', 'unknown', 'rejected'].includes(item.state) ? `<button type="button" class="btn" data-outbox-retry="${esc(item.id)}">重新发送</button>` : ''}
        ${item.state === 'sending' ? '' : `<button type="button" class="btn danger-ghost" data-outbox-resolve="${esc(item.id)}">标为已处理</button>`}
      </div>
    </div>`
  }).join('')
}

function renderApprovals(approvalsData) {
  const host = $('runtime-approval-list')
  const summaryEl = $('runtime-approval-summary')
  const cap = approvalsData.capability || { state: 'unknown' }
  const s = approvalsData.summary || { total: 0, synced: 0, pending: 0, failed: 0, disabled: 0, permissionSkipped: 0, actionableFailed: 0 }
  const allRows = approvalsData.records || []
  const rows = allRows.slice(0, 15)
  const missingPerm = cap.state === 'permission_missing'
    || (cap.state !== 'available' && s.synced === 0 && s.permissionSkipped > 0 && s.actionableFailed === 0)

  const toneOf = { synced: ['已同步', 'green'], pending: ['待同步', 'amber'], failed: ['同步失败', 'red'], disabled: ['仅本地留痕', ''] }
  const renderRow = rec => {
    const id = rec.recordId || rec.id || ''
    const skipped = !!rec.permissionSkipped
    const [label, tone] = skipped ? ['未开通跳过', ''] : (toneOf[rec.syncState] || [rec.syncState, ''])
    const errText = rec.syncError || rec.lastError || ''
    return `<div class="runtime-row">
      <div class="runtime-row-main">
        <div class="runtime-row-head">
          <span class="chip ${tone}">${esc(label)}</span>
          <b>${esc(id)} · ${esc(rec.applicantName ? `${rec.applicantName} · ${rec.scenario}` : rec.scenario)}</b>
          <small class="meta">${esc(stamp(rec.updatedAt || rec.createdAt))}</small>
        </div>
        ${errText && !skipped ? `<p class="meta">${esc(errText)}</p>` : ''}
      </div>
      ${rec.syncState !== 'synced' ? `<div class="runtime-row-actions"><button type="button" class="btn" data-approval-sync="${esc(id)}">重新同步</button></div>` : ''}
    </div>`
  }

  if (missingPerm) {
    const realFailedRows = allRows.filter(r => r.syncState === 'failed' && !r.permissionSkipped).slice(0, 15)
    if (summaryEl) {
      summaryEl.textContent = realFailedRows.length
        ? `未开启飞书同步，另有 ${realFailedRows.length} 条记录同步失败。`
        : '记录已保存在本机，未开启飞书同步。'
    }
    const applyBtn = cap.applyUrl
      ? `<a class="btn" href="${esc(cap.applyUrl)}" target="_blank" rel="noopener noreferrer">去飞书开通 ↗</a>`
      : ''
    const banner = `<div class="runtime-row">
      <div class="runtime-row-main">
        <b>需要在飞书审批中心查看？</b>
        <p class="meta">请管理员开通审批权限并发布应用，再点「重新检测」。不影响付款卡和员工通知。</p>
      </div>
      <div class="runtime-row-actions">
        ${applyBtn}
        <button type="button" class="btn" data-approval-check="1">重新检测</button>
      </div>
    </div>`
    host.innerHTML = banner + realFailedRows.map(renderRow).join('')
    return
  }

  if (summaryEl) {
    const extra = s.permissionSkipped > 0 ? ` · 未开通时跳过 ${s.permissionSkipped} 条` : ''
    summaryEl.textContent = s.total ? `已同步 ${s.synced} 条 · 待同步 ${s.pending} 条 · 失败 ${s.actionableFailed ?? s.failed} 条${extra}` : ''
  }
  if (!rows.length) {
    host.innerHTML = '<p class="meta">还没有审批记录。</p>'
    return
  }
  host.innerHTML = rows.map(renderRow).join('')
}

async function loadRuntimeLogs(source = logSource) {
  const request = ++logRequest
  logSource = source
  const output = $('runtime-log-text')
  const meta = $('runtime-log-meta')
  const copy = $('btn-copy-logs')
  const refresh = $('btn-refresh-logs')
  const label = source === 'server' ? '服务日志' : '异常日志'
  for (const key of ['server', 'crash']) {
    $('runtime-log-' + key).setAttribute('aria-pressed', String(source === key))
  }
  output.setAttribute('aria-label', label)
  output.value = ''
  output.placeholder = '正在读取日志…'
  meta.textContent = '正在读取' + label + '…'
  copy.disabled = refresh.disabled = true
  try {
    const log = await api('/api/system/logs?source=' + source + '&lines=200')
    if (request !== logRequest) return
    output.value = log.text
    output.placeholder = !log.exists ? '尚未生成' + label : log.sizeBytes ? '末尾 128 KiB 内没有完整日志行' : '日志文件为空'
    output.scrollTop = output.scrollHeight
    copy.disabled = !log.text
    meta.textContent = log.exists
      ? `最近 ${log.lines.length} 行 · ${stamp(log.updatedAt)} 更新 · 只读`
      : '暂无记录 · 只读'
  } catch (err) {
    if (request !== logRequest) return
    meta.textContent = '读取失败，请刷新重试'
    output.placeholder = err.message || '暂时无法读取日志'
  } finally {
    if (request === logRequest) refresh.disabled = false
  }
}

// 仅在展开时加载，刷新一组记录不重置另一组或正在阅读的日志。
async function loadPanel(name, url, render) {
  if (!$('runtime-' + name).open || $('view-runtime').hidden) return
  const host = $('runtime-' + name + '-list')
  const request = Symbol()
  panelRequests.set(name, request)
  if (!host.hasChildNodes()) host.textContent = '正在读取…'
  try {
    const result = await api(url)
    if (panelRequests.get(name) === request) render(result)
  } catch {
    if (panelRequests.get(name) !== request) return
    host.textContent = '暂时无法读取，请点「刷新」重试。'
    if (name === 'approval') $('runtime-approval-summary').textContent = ''
  }
}

const loadOutbox = () => loadPanel('outbox', '/api/outbox', renderOutbox)
const loadApprovals = () => loadPanel('approval', '/api/approvals/feishu', renderApprovals)

export async function refreshRuntimePanels() {
  await Promise.all([loadOutbox(), loadApprovals()])
}

export function renderRuntime(d) {
  renderHealth(d)
}

export function bindRuntime() {
  for (const [id, load] of [['runtime-outbox', loadOutbox], ['runtime-approval', loadApprovals], ['runtime-logs', loadRuntimeLogs]]) {
    on(id, e => { if (e.currentTarget.open) void load() }, 'toggle')
  }
  for (const source of ['server', 'crash']) {
    on('runtime-log-' + source, () => {
      if (source !== logSource) void loadRuntimeLogs(source)
    })
  }
  on('btn-refresh-logs', () => void loadRuntimeLogs())
  on('btn-copy-logs', async () => {
    const output = $('runtime-log-text')
    if (!output.value) return
    try {
      await navigator.clipboard.writeText(output.value)
      toast('日志已复制', 'success')
    } catch {
      output.select()
      toast('已选中日志，请手动复制', 'info')
    }
  })
  on('btn-refresh-outbox', e => void busy(e.currentTarget, loadOutbox))
  on('btn-refresh-approvals', e => void busy(e.currentTarget, loadApprovals))
  on('btn-run-recovery', e => void busy(e.currentTarget, async () => {
    const res = await api('/api/recovery/run', { method: 'POST' })
    await refreshState()
    await refreshRuntimePanels()
    toast(`已补发 ${res.drained?.accepted || 0} 条消息`, 'success')
  }))
  on('btn-restart-service', async () => {
    if (await askConfirm('重启 Kairo？', '飞书和微信会短暂断开，随后自动重连。', '重启')) await restartKairo()
  })
  on('view-runtime', async e => {
    const retryBtn = e.target.closest('[data-outbox-retry]')
    if (retryBtn) {
      await busy(retryBtn, async () => {
        const res = await api('/api/outbox/' + encodeURIComponent(retryBtn.dataset.outboxRetry) + '/retry', { method: 'POST' })
        await loadOutbox()
        await refreshState()
        toast(res.ok ? '补发成功' : '重试未送达，请查看通道状态', res.ok ? 'success' : 'error')
      })
      return
    }
    const resolveBtn = e.target.closest('[data-outbox-resolve]')
    if (resolveBtn) {
      const note = await askText('标为已处理后将停止补发。确认对方已收到？可填写备注。', '')
      if (note === null) return
      await busy(resolveBtn, async () => {
        await api('/api/outbox/' + encodeURIComponent(resolveBtn.dataset.outboxResolve) + '/resolve', { method: 'POST', body: { note } })
        await loadOutbox()
        await refreshState()
        toast('已标记人工结案', 'success')
      })
      return
    }
    const checkApprovalBtn = e.target.closest('[data-approval-check]')
    if (checkApprovalBtn) {
      await busy(checkApprovalBtn, async () => {
        const res = await api('/api/approvals/feishu/check', { method: 'POST' })
        await refreshRuntimePanels()
        await refreshState()
        toast(res.detail || (res.ok ? '飞书审批权限已开通' : '尚未检测到审批权限'), res.ok ? 'success' : 'info')
      })
      return
    }
    const syncBtn = e.target.closest('[data-approval-sync]')
    if (syncBtn) {
      await busy(syncBtn, async () => {
        const res = await api('/api/approvals/feishu/' + encodeURIComponent(syncBtn.dataset.approvalSync) + '/sync', { method: 'POST' })
        await refreshRuntimePanels()
        toast(res.detail || (res.ok ? '审批留痕同步成功' : '同步失败'), res.ok ? 'success' : 'error')
      })
    }
  })

  for (const id of ['cfg-heartbeat-url', 'cfg-heartbeat-interval']) {
    on(id, () => { heartbeatDirty = true }, 'input')
  }
  on('btn-save-heartbeat', e => void busy(e.currentTarget, async () => {
    const url = $('cfg-heartbeat-url').value.trim()
    const interval = Number($('cfg-heartbeat-interval').value)
    const patch = { heartbeatIntervalSec: interval }
    if (url) patch.heartbeatUrl = url
    await api('/api/config', { method: 'POST', body: patch })
    $('cfg-heartbeat-url').value = ''
    heartbeatDirty = false
    await refreshState()
    toast('心跳监控配置已保存', 'success')
  }))
  on('btn-test-heartbeat', e => void busy(e.currentTarget, async () => {
    const res = await api('/api/heartbeat/test', { method: 'POST' })
    await refreshState()
    toast(res.ok ? '外部心跳发送成功' : (res.error || '心跳发送失败'), res.ok ? 'success' : 'error')
  }))
  on('btn-clear-heartbeat', async e => {
    if (!await askConfirm('关闭外部匿名心跳监控？')) return
    await busy(e.currentTarget, async () => {
      await api('/api/config', { method: 'POST', body: { heartbeatUrl: '' } })
      $('cfg-heartbeat-url').value = ''
      heartbeatDirty = false
      await refreshState()
      toast('已关闭外部心跳')
    })
  })
}
