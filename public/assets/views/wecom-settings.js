import { $, api, toast } from './shared.js'

let wecomState = null
let busy = false

function renderWecomPanel() {
  const card = $('wecom-settings-card')
  if (!card) return
  const badge = $('wecom-status-badge')
  const summary = $('wecom-status-summary')
  const toggleBtn = $('btn-wecom-toggle')
  const stats = $('wecom-stats')
  const botIdEl = $('wecom-bot-id')
  const secretEl = $('wecom-bot-secret')
  const groupEl = $('wecom-group-mode')
  const feishuGroupEl = $('feishu-group-mode')
  const engineEl = $('wecom-engine')

  if (!wecomState) {
    if (badge) { badge.textContent = '检测中'; badge.className = 'channel-state' }
    return
  }
  const map = {
    connected: ['已连接', 'connected'],
    connecting: ['连接中…', 'retrying'],
    retrying: ['重连中…', 'retrying'],
    error: ['连接异常', 'error'],
    offline: ['未连接', 'offline'],
  }
  const [label, statusKey] = map[wecomState.status] || map.offline
  if (badge) { badge.textContent = label; badge.className = 'channel-state'; badge.dataset.status = statusKey }
  if (toggleBtn) toggleBtn.textContent = wecomState.status === 'connected' || wecomState.status === 'connecting' ? '断开' : '连接企业微信'
  if (summary) {
    summary.textContent = wecomState.lastError
      ? `官方长连接 WebSocket（支持企业微信单聊与群聊）· ${wecomState.lastError}`
      : '官方智能机器人 WebSocket 长连接（免公网域名），支持企业微信单聊、群聊、流式回复与附件解密。'
  }
  if (stats) {
    stats.textContent = `单聊 ${wecomState.dmCount || 0} · 群聊触发 ${wecomState.groupCount || 0} · 旁听静默省额度 ${wecomState.silentCount || 0} · 活跃群 ${wecomState.activeGroups || 0}`
  }
  if (botIdEl && !botIdEl.dataset.dirty && wecomState.configured) {
    botIdEl.placeholder = `已保存（${wecomState.botIdMasked || '****'}），留空保持不变`
  }
  if (secretEl && wecomState.hasSecret) {
    secretEl.placeholder = '已保存 Secret，留空保持不变'
  }
  if (groupEl && wecomState.groupMode) groupEl.value = wecomState.groupMode
  if (feishuGroupEl && wecomState.feishuGroupMode) feishuGroupEl.value = wecomState.feishuGroupMode
  if (engineEl && wecomState.engine) engineEl.value = wecomState.engine
}

async function refreshWecomStatus(silent = true) {
  try {
    wecomState = await api('/api/wecom/status')
    renderWecomPanel()
  } catch (err) {
    if (!silent) toast(err.message || '读取企业微信状态失败', 'error')
  }
}

function bindWecomSettings() {
  const card = $('wecom-settings-card')
  if (!card) return
  void refreshWecomStatus(true)

  card.addEventListener('click', async e => {
    if (busy) return
    if (e.target.closest('#btn-wecom-save')) {
      busy = true
      try {
        const body = {
          groupMode: $('wecom-group-mode')?.value || 'smart',
          feishuGroupMode: $('feishu-group-mode')?.value || 'smart',
          engine: $('wecom-engine')?.value || 'default',
        }
        const botId = ($('wecom-bot-id')?.value || '').trim()
        const botSecret = ($('wecom-bot-secret')?.value || '').trim()
        if (botId) body.botId = botId
        if (botSecret) body.botSecret = botSecret
        wecomState = await api('/api/wecom/config', { method: 'POST', body })
        if ($('wecom-bot-id')) $('wecom-bot-id').value = ''
        if ($('wecom-bot-secret')) $('wecom-bot-secret').value = ''
        renderWecomPanel()
        toast('企业微信与群聊旁听配置已保存', 'success')
      } catch (err) {
        toast(err.message || '保存配置失败', 'error')
      } finally {
        busy = false
      }
      return
    }
    if (e.target.closest('#btn-wecom-toggle')) {
      busy = true
      try {
        const connected = wecomState?.status === 'connected' || wecomState?.status === 'connecting'
        wecomState = await api(connected ? '/api/wecom/stop' : '/api/wecom/start', { method: 'POST' })
        renderWecomPanel()
        toast(connected ? '已断开企业微信连接' : '已启动企业微信长连接', 'success')
      } catch (err) {
        toast(err.message || '操作失败', 'error')
      } finally {
        busy = false
      }
    }
  })
}

export { bindWecomSettings, refreshWecomStatus }
