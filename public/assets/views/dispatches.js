import { $, api, blank, busy, esc, showSheet, stamp, state, toast } from './shared.js'
import { askConfirm } from './dialog.js'

const MODE_LABELS = { ack: '确认收到', task: '任务办理', collect: '信息收集' }
const TARGET_STATUS = {
  pending: ['⏳ 未回复', 'amber'],
  acknowledged: ['✅ 已确认', 'blue'],
  replied: ['💬 已回复', 'blue'],
  completed: ['🎉 已完成', 'green'],
  blocked: ['⚠️ 遇到卡点', 'red'],
  declined: ['⛔ 拒绝/退回', 'red'],
  cancelled: ['已停止', ''],
}
const EVENT_LABELS = {
  created: '发起协同',
  sent: '已发交互卡',
  acknowledged: '确认收到',
  progress: '提交进展',
  completion_claimed: '声称完成',
  completed: '已完成',
  blocked: '遇到卡点',
  declined: '拒绝/退回',
  reminded: '发送提醒',
  escalated: '超时上报老板',
  cancelled: '停止跟进',
  delivery_failed: '发送异常',
}

let boardFilter = 'active'
let boardItems = []
let boardLoaded = false
let boardSeq = 0
const expandedEvents = new Map()
const expandedVersions = new Map()
const expandedInFlight = new Set()
let drawerOpenId = ''
let drawerEmpName = ''
let drawerSeq = 0

function doneCountOf(snap) {
  const mode = snap.dispatch.mode
  if (mode === 'ack') return (snap.counts.acknowledged || 0) + (snap.counts.completed || 0)
  if (mode === 'collect') return (snap.counts.replied || 0) + (snap.counts.completed || 0)
  return snap.counts.completed || 0
}

function targetStatusChip(t, mode) {
  if (t.deliveryStatus === 'failed' || t.deliveryStatus === 'unknown') {
    return `<span class="chip red">${t.deliveryStatus === 'unknown' ? '❓ 结果待核对' : '❌ 未送达'}</span>`
  }
  if (t.deliveryStatus === 'queued' && t.status === 'pending') {
    return '<span class="chip">🕒 排队补发中</span>'
  }
  const [label, tone] = TARGET_STATUS[t.status] || [t.status, '']
  const doneAck = mode === 'ack' && t.status === 'acknowledged'
  return `<span class="chip ${doneAck ? 'green' : tone}">${esc(label)}</span>`
}

function dispatchCardHtml(snap, opts = {}) {
  const d = snap.dispatch
  const total = snap.counts?.total || snap.targets?.length || 0
  const done = doneCountOf(snap)
  const pending = snap.counts?.pending || 0
  const blocked = snap.counts?.blocked || 0
  const active = d.status === 'active'
  const statusChip = active
    ? (blocked > 0 ? '<span class="chip red">有卡点</span>' : '<span class="chip blue">进行中</span>')
    : d.status === 'completed'
      ? '<span class="chip green">已完成</span>'
      : '<span class="chip">已停止</span>'
  const modeLabel = MODE_LABELS[d.mode] || d.mode
  const doneWord = d.mode === 'ack' ? '确认' : d.mode === 'collect' ? '回复' : '完成'
  const progressText = `已${doneWord} ${done}/${total}` + (pending > 0 ? ` · 未回 ${pending}` : '') + (blocked > 0 ? ` · 卡点 ${blocked}` : '')
  const targets = opts.filterEmployeeId
    ? (snap.targets || []).filter(t => t.employeeOpenId === opts.filterEmployeeId)
    : (snap.targets || [])
  const targetRows = targets.map(t => {
    const summary = t.replySummary ? `<span class="dispatch-reply-note">${esc(t.replySummary)}</span>` : ''
    const ts = t.completedAt || t.lastReplyAt || t.acknowledgedAt
    return `<div class="dispatch-target-row">
      <div class="dispatch-target-main">
        <b>${esc(t.displayName)}</b>
        ${targetStatusChip(t, d.mode)}
        ${ts ? `<small class="meta">${esc(stamp(ts))}</small>` : ''}
      </div>
      ${summary}
    </div>`
  }).join('')
  const events = expandedEvents.get(d.id)
  const timelineHtml = events
    ? `<div class="dispatch-timeline">${events.length
        ? events.map(ev => {
            const target = (snap.targets || []).find(t => t.id === ev.targetId)
            const who = target ? `${target.displayName} · ` : ''
            return `<div class="dispatch-event"><small class="meta">${esc(stamp(ev.createdAt))}</small><span>${esc(who + (EVENT_LABELS[ev.eventType] || ev.eventType))}${ev.summary ? `：${esc(ev.summary)}` : ''}</span></div>`
          }).join('')
        : '<p class="meta">暂无事件流水。</p>'}</div>`
    : ''
  const isMultiTargetDrawer = Boolean(opts.filterEmployeeId && total > 1)
  const remindLabel = isMultiTargetDrawer ? `提醒本单全部未回 (${pending})` : '提醒未回复'
  const cancelLabel = isMultiTargetDrawer ? '停止整条协同' : '停止跟进'
  const actionsHtml = `<div class="actions">
    ${active && pending > 0 ? `<button type="button" class="btn primary" data-dispatch-remind="${esc(d.id)}" data-dispatch-multi="${isMultiTargetDrawer ? '1' : ''}">${esc(remindLabel)}</button>` : ''}
    ${active ? `<button type="button" class="btn danger-ghost" data-dispatch-cancel="${esc(d.id)}" data-dispatch-multi="${isMultiTargetDrawer ? '1' : ''}">${esc(cancelLabel)}</button>` : ''}
    <button type="button" class="quiet" data-dispatch-events="${esc(d.id)}">${events ? '收起流水' : '查看流水'}</button>
  </div>`
  return `<article class="card dispatch-card${blocked > 0 && active ? ' risk' : ''}">
    <div class="row">
      ${statusChip}
      <span class="chip">${esc(modeLabel)}</span>
      <b>${esc(d.title || '协同事项')}</b>
      <span class="meta">${esc(progressText)}</span>
      <time>${esc(stamp(d.createdAt))}</time>
    </div>
    <div class="dispatch-targets">${targetRows}</div>
    ${timelineHtml}
    ${actionsHtml}
  </article>`
}

function renderBoard() {
  const listEl = $('dispatch-list')
  if (!listEl) return
  document.querySelectorAll('#dispatch-filter-tabs [data-dispatch-filter]').forEach(btn => {
    btn.setAttribute('aria-pressed', String(btn.dataset.dispatchFilter === boardFilter))
  })
  const q = ($('dispatch-query')?.value || '').trim().toLowerCase()
  const filtered = boardItems.filter(snap => {
    if (!q) return true
    const hay = [
      snap.dispatch.title,
      ...(snap.targets || []).flatMap(t => [t.displayName, t.replySummary, t.outboundText]),
    ].join(' ').toLowerCase()
    return hay.includes(q)
  })
  if (!filtered.length) {
    listEl.innerHTML = q
      ? blank('search', '没有匹配的协同记录', '试试换个关键词或切换「全部协同」。')
      : blank(
          'reports',
          boardFilter === 'active' ? '当前没有进行中的协同' : '暂无协同派发记录',
          '在对话或飞书私聊告诉 Kairo 通知或安排员工，或在员工对话页底部切换「跟踪收到 / 跟踪办理 / 收集回复」即可自动跟踪进度。',
        )
    return
  }
  listEl.innerHTML = filtered.map(snap => dispatchCardHtml(snap)).join('')
}

async function refreshBoard(force = false) {
  const board = $('dispatch-board')
  if (!force && (!board || board.hidden) && boardLoaded) return
  const seq = ++boardSeq
  const expectedFilter = boardFilter
  try {
    const res = await api(`/api/dispatches?active=${expectedFilter === 'active' ? '1' : '0'}&limit=50`)
    if (seq !== boardSeq || boardFilter !== expectedFilter) return
    boardItems = res.dispatches || []
    boardLoaded = true
    for (const snap of boardItems) {
      const id = snap.dispatch.id
      if (expandedEvents.has(id) && expandedVersions.get(id) !== snap.dispatch.version && !expandedInFlight.has(id)) {
        expandedInFlight.add(id)
        const targetVer = snap.dispatch.version
        void api(`/api/dispatches/${encodeURIComponent(id)}`).then(detail => {
          if (expandedEvents.has(id)) {
            expandedEvents.set(id, detail.dispatch?.events || [])
            expandedVersions.set(id, detail.dispatch?.dispatch?.version ?? targetVer)
            renderBoard()
          }
        }).catch(() => {
          // 请求失败时不推进版本，确保下次刷新会自动重试
        }).finally(() => {
          expandedInFlight.delete(id)
        })
      }
    }
    renderBoard()
  } catch (err) {
    if (seq !== boardSeq) return
    console.error(err)
  }
}

function syncReportModeUI() {
  const mode = state.reportMode || 'chat'
  const view = $('view-reports')
  const roster = view?.querySelector('.staff-roster')
  const chat = $('staff-chat')
  const board = $('dispatch-board')
  if (roster) roster.hidden = mode !== 'chat'
  if (chat) chat.hidden = mode !== 'chat'
  if (board) board.hidden = mode !== 'dispatches'
  document.querySelectorAll('#report-mode-tabs [data-report-mode]').forEach(btn => {
    btn.setAttribute('aria-pressed', String(btn.dataset.reportMode === mode))
  })
  const activeCount = state.data?.dispatchSummary?.activeCount ?? state.data?.dispatches?.length ?? 0
  const badge = $('dispatch-tab-count')
  if (badge) {
    badge.hidden = !activeCount
    badge.textContent = activeCount ? String(activeCount) : ''
  }
}

function setReportMode(mode) {
  state.reportMode = mode === 'dispatches' ? 'dispatches' : 'chat'
  syncReportModeUI()
  if (state.reportMode === 'dispatches') void refreshBoard(true)
}

async function renderEmployeeDrawerContent(openId, empName) {
  const [dispRes, aliasRes] = await Promise.all([
    api(`/api/dispatches?active=0&employeeOpenId=${encodeURIComponent(openId)}&limit=20`),
    api('/api/dispatches/aliases'),
  ])
  const dispatches = dispRes.dispatches || []
  const aliases = (aliasRes.aliases || []).filter(a => a.employeeOpenId === openId)
  const aliasChips = aliases.length
    ? aliases.map(a => `<span class="chip alias-chip">${esc(a.alias)}<button type="button" class="alias-del" data-alias-delete="${esc(a.alias)}" title="解除别名" aria-label="解除别名 ${esc(a.alias)}">×</button></span>`).join('')
    : '<span class="meta">暂未绑定常用称呼（例如英文名或简称，老板说「通知某人」时自动识别）。</span>'
  const dispHtml = dispatches.length
    ? dispatches.map(snap => dispatchCardHtml(snap, { filterEmployeeId: openId })).join('')
    : '<p class="meta">暂无与该员工关联的协同记录。</p>'
  return `<div class="drawer-section">
    <div class="drawer-head"><strong>常用称呼 / 别名</strong></div>
    <div class="alias-list">${aliasChips}</div>
    <form class="alias-add-form" data-alias-add-form="${esc(openId)}">
      <input type="text" name="alias" maxlength="40" placeholder="添加别名，例如 Xu、财务小王" aria-label="新增员工别名" />
      <button type="submit" class="btn primary">添加别名</button>
    </form>
  </div>
  <div class="drawer-section">
    <div class="drawer-head"><strong>关联协同（${dispatches.length}）</strong></div>
    <div class="stack">${dispHtml}</div>
  </div>`
}

async function openEmployeeDrawer(openId, empName) {
  const seq = ++drawerSeq
  drawerOpenId = openId
  drawerEmpName = empName
  showSheet(`${empName} · 协同与别名`, '<p class="meta">正在载入…</p>')
  try {
    const html = await renderEmployeeDrawerContent(openId, empName)
    if (seq === drawerSeq && $('sheet')?.open && drawerOpenId === openId) {
      $('sheet-body').innerHTML = html
    }
  } catch (err) {
    if (seq === drawerSeq && $('sheet')?.open && drawerOpenId === openId) {
      $('sheet-body').innerHTML = `<p class="error-inline">${esc(err.message || '加载失败')}</p>`
    }
  }
}

async function refreshOpenDrawer() {
  if (!$('sheet')?.open || !drawerOpenId) return
  const openId = drawerOpenId
  const empName = drawerEmpName
  const seq = ++drawerSeq
  try {
    const html = await renderEmployeeDrawerContent(openId, empName)
    if (seq === drawerSeq && $('sheet')?.open && drawerOpenId === openId) {
      $('sheet-body').innerHTML = html
    }
  } catch {}
}

function bindDispatchEvents(refreshState) {
  $('sheet')?.addEventListener('close', () => {
    drawerSeq++
    drawerOpenId = ''
  })
  $('report-mode-tabs')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-report-mode]')
    if (btn) setReportMode(btn.dataset.reportMode)
  })
  $('dispatch-filter-tabs')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-dispatch-filter]')
    if (!btn) return
    boardFilter = btn.dataset.dispatchFilter === 'all' ? 'all' : 'active'
    void refreshBoard(true)
  })
  $('dispatch-query')?.addEventListener('input', () => renderBoard())
  $('btn-refresh-dispatches')?.addEventListener('click', e => void busy(e.currentTarget, () => refreshBoard(true)))

  document.addEventListener('click', async e => {
    const drawerBtn = e.target.closest('[data-staff-dispatch-drawer]')
    if (drawerBtn) {
      void openEmployeeDrawer(drawerBtn.dataset.staffDispatchDrawer, drawerBtn.dataset.staffDisplayName || '员工')
      return
    }
    const remindBtn = e.target.closest('[data-dispatch-remind]')
    if (remindBtn) {
      if (remindBtn.dataset.dispatchMulti === '1' && !await askConfirm('这是一条多人协同单，将提醒本单中所有未回复的员工。确定发送提醒吗？')) {
        return
      }
      await busy(remindBtn, async () => {
        const res = await api(`/api/dispatches/${encodeURIComponent(remindBtn.dataset.dispatchRemind)}/remind`, { method: 'POST' })
        toast(res.message || (res.ok ? '已发送提醒' : '当前没有可提醒的员工'), res.ok ? 'success' : 'info')
        await refreshState()
        await refreshBoard(true)
        await refreshOpenDrawer()
      })
      return
    }
    const cancelBtn = e.target.closest('[data-dispatch-cancel]')
    if (cancelBtn) {
      const msg = cancelBtn.dataset.dispatchMulti === '1'
        ? '这是一条多人协同单，停止跟进将结束整条协同对所有参与者的跟踪。确定停止吗？'
        : '停止跟进这条协同单？后续不再自动催办。'
      if (!await askConfirm(msg)) return
      await busy(cancelBtn, async () => {
        await api(`/api/dispatches/${encodeURIComponent(cancelBtn.dataset.dispatchCancel)}/cancel`, { method: 'POST' })
        toast('已停止跟进', 'success')
        await refreshState()
        await refreshBoard(true)
        await refreshOpenDrawer()
      })
      return
    }
    const evBtn = e.target.closest('[data-dispatch-events]')
    if (evBtn) {
      const id = evBtn.dataset.dispatchEvents
      if (expandedEvents.has(id)) {
        expandedEvents.delete(id)
        expandedVersions.delete(id)
        renderBoard()
        await refreshOpenDrawer()
        return
      }
      await busy(evBtn, async () => {
        const res = await api(`/api/dispatches/${encodeURIComponent(id)}`)
        expandedEvents.set(id, res.dispatch?.events || [])
        if (res.dispatch?.dispatch?.version !== undefined) expandedVersions.set(id, res.dispatch.dispatch.version)
        renderBoard()
        await refreshOpenDrawer()
      })
      return
    }
    const delAliasBtn = e.target.closest('[data-alias-delete]')
    if (delAliasBtn) {
      const alias = delAliasBtn.dataset.aliasDelete
      await busy(delAliasBtn, async () => {
        await api(`/api/dispatches/aliases?alias=${encodeURIComponent(alias)}`, { method: 'DELETE' })
        toast(`已解除别名「${alias}」`, 'success')
        await refreshState()
        await refreshOpenDrawer()
      })
    }
  })

  document.addEventListener('submit', async e => {
    const form = e.target.closest('[data-alias-add-form]')
    if (!form) return
    e.preventDefault()
    const openId = form.dataset.aliasAddForm
    const inp = form.querySelector('input[name="alias"]')
    const alias = (inp?.value || '').trim()
    if (!alias) return toast('请先输入别名', 'error')
    const btn = form.querySelector('button[type="submit"]')
    await busy(btn, async () => {
      await api('/api/dispatches/aliases', { method: 'POST', body: { employeeOpenId: openId, alias } })
      if (inp) inp.value = ''
      toast(`已绑定别名「${alias}」`, 'success')
      await refreshState()
      await refreshOpenDrawer()
    })
  })
}

export { syncReportModeUI, setReportMode, refreshBoard, bindDispatchEvents, openEmployeeDrawer }
