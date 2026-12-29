import { state, $, api, upgradeOrigin, input, blank, toast } from './shared.js'
import { renderNav } from './navigation.js'
import { renderChat, patchThinkingBubble, fitInput } from './chat.js'
import { renderDecisions } from './decisions.js'
import { renderReports } from './staff.js'
import { schedules } from './schedules.js'
import { renderTags } from './memory.js'
import { renderTree } from './knowledge.js'
import { renderAgents, checks, hydrateAgentsSummary, onAgentsSseUpdate } from './agents.js'
import { renderSettings, markConfig, renderFinanceBind } from './settings.js'
import { renderLicenseGate, renderLicenseSection } from './license.js'
import { weixin } from './wx.js'
import { showApprovals, loadSkills } from './extensions.js'
import { renderRuntime, refreshRuntimePanels } from './runtime.js'
import { refreshBoard } from './dispatches.js'
import { threads } from './threads.js'
import { renderSpecialists, onSpecialistsSseUpdate, patchSpecialistThinking } from './specialists.js'
import { refreshMcpStatus } from './mcp-settings.js'
import { refreshWecomStatus } from './wecom-settings.js'

let initialBootId = ''
let initialUiVersion = ''
let versionBannerDismissed = false
const RELOAD_GUARD_KEY = 'kairo.autoReloadedKey.v1'
function isPageIdle() {
  const docUnsaved = $('view-knowledge') && !$('view-knowledge').hidden && $('btn-save-doc') && !$('btn-save-doc').disabled
  const activeTag = document.activeElement?.tagName
  const editingField = (activeTag === 'TEXTAREA' || activeTag === 'INPUT') && document.activeElement?.id !== 'search-chat'
  return !state.configDirty
    && !state.secretaryPromptDirty
    && !state.sending
    && !state.pending.size
    && !input.value.trim()
    && !($('staff-reply-input')?.value || '').trim()
    && !docUnsaved
    && !editingField
    && !document.querySelector('dialog[open]')
    && !state.data?.thinking?.active
}
function tryAutoReloadOnce(targetKey) {
  try {
    if (sessionStorage.getItem(RELOAD_GUARD_KEY) === targetKey) return false
    sessionStorage.setItem(RELOAD_GUARD_KEY, targetKey)
  } catch {}
  location.reload()
  return true
}
if ($('btn-reload-version')) $('btn-reload-version').onclick = () => location.reload()
function setRestarting(active) {
  state.expectingRestart = active
  for (const id of ['btn-restart-banner', 'btn-install-update', 'btn-restart-service']) {
    const btn = $(id)
    btn.disabled = active
    if (active) btn.dataset.label = btn.textContent
    btn.textContent = active ? '正在重启…' : btn.dataset.label
  }
}
export async function restartKairo() {
  if (state.expectingRestart) return
  setRestarting(true)
  try {
    const res = await api('/api/system/restart', { method: 'POST' })
    if (!res.ok) throw new Error(res.detail || '暂时无法重启，请稍后再试')
    toast('正在重启，连接恢复后会自动刷新')
  } catch (err) {
    setRestarting(false)
    toast(err.message || '重启失败，请稍后再试', 'error')
  }
}
$('btn-restart-banner').onclick = restartKairo
$('btn-install-update').onclick = restartKairo
if ($('btn-dismiss-version')) $('btn-dismiss-version').onclick = () => {
  versionBannerDismissed = true
  if ($('version-banner')) $('version-banner').hidden = true
}

function syncDomainSelects(d) {
  const domains = Array.isArray(d.domains) ? d.domains : [];
  const sync = (id, leading) => {
    const select = $(id);
    if (!select) return;
    const desired = [...leading, ...domains.map((name) => [name, name])];
    const sig = JSON.stringify(desired);
    if (select.dataset.domainSig === sig) return;
    const prev = select.value;
    select.replaceChildren(...desired.map(([value, label]) => new Option(label, value)));
    select.dataset.domainSig = sig;
    select.value = desired.some(([value]) => value === prev) ? prev : desired[0][0];
  };
  sync('chat-domain', [['auto', '自动识别业务']]);
  sync('tag-domain', [['全局', '全局']]);
}

function renderAll() {
  const d = state.data;
  if (!d || d.locked) return;
  // 更新页有自己的操作按钮，离开后再显示全局提醒。
  if ($('version-banner').dataset.kind === 'update') {
    $('version-banner').hidden = versionBannerDismissed || state.view === 'license';
  }
  syncDomainSelects(d);
  renderNav(d);
  ({
    cockpit: renderChat,
    decisions: renderDecisions,
    reports: renderReports,
    schedules: schedules.render,
    tags: renderTags,
    knowledge: renderTree,
    specialists: renderSpecialists,
    agents: () => { renderAgents(); },
    skills: () => { void loadSkills(false); },
    license: renderLicenseSection,
    runtime: renderRuntime,
    settings: () => {
      renderSettings(d);
      if (!checks.default) renderAgents();
      void weixin.refresh();
    },
  })[state.view](d);
}
let stream,
  offline = false,
  sseStale = false,
  lastHeartbeatAt = Date.now(),
  heartbeatWatchTimer,
  retryTimer,
  retryAttempt = 0,
  refreshInFlight = false,
  refreshQueued = false,
  queuedRefreshPromise = null,
  resolveQueuedRefresh = null,
  lastRecoveryTryAt = 0;
const RETRY_DELAYS_MS = [2000, 5000, 10000, 30000];
function clearRetryTimer() {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = undefined;
  }
}
function scheduleOfflineRetry() {
  clearRetryTimer();
  const waitMs = RETRY_DELAYS_MS[Math.min(retryAttempt, RETRY_DELAYS_MS.length - 1)];
  retryAttempt++;
  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    if (offline) void refreshState();
  }, waitMs);
}
function connectionStatus() {
  $('offline').hidden =
    !offline && !sseStale && stream?.readyState !== EventSource.CONNECTING && stream?.readyState !== EventSource.CLOSED;
  $('offline-text').textContent = offline
    ? '无法读取最新数据，请检查本地服务（正在自动重试）…'
    : sseStale
      ? '实时心跳超时（超过 45 秒未响应），正在重连核验状态…'
      : '实时更新中断，正在重新连接…';
}
async function refreshState() {
  if (refreshInFlight) {
    refreshQueued = true;
    if (!queuedRefreshPromise) {
      queuedRefreshPromise = new Promise((resolve) => {
        resolveQueuedRefresh = resolve;
      });
    }
    return queuedRefreshPromise;
  }
  refreshInFlight = true;
  const version = ++state.revision;
  try {
    let d;
    try {
      d = await api('/api/state');
    } catch (e) {
      if (version !== state.revision) return;
      offline = true;
      scheduleOfflineRetry();
      if (!state.data) $('timeline').innerHTML = blank('warn', '暂时无法载入对话', '恢复连接后将自动更新。');
      console.error('读取本地状态失败:', e.message || e);
      return;
    }
    if (version !== state.revision) return;
    offline = false;
    retryAttempt = 0;
    clearRetryTimer();

    try {
      renderLicenseGate(d);
    } catch (err) {
      console.error('渲染授权门禁失败:', err);
    }
    if (d.locked) {
      state.data = d;
      return;
    }
    if (d.scheduleVersion && state.upgradeEvents) {
      state.upgradeEvents.close();
      state.upgradeEvents = undefined;
      schedules.refresh();
    } else if (!d.scheduleVersion && !state.upgradeEvents && location.origin === 'http://127.0.0.1:3188') {
      const active = await api('/assets/live-upgrade.json').catch(() => null);
      if (version !== state.revision) return;
      if (active?.feature === 'schedules' && active.port === 3189 && Math.abs(Date.now() - active.updated) < 30000) {
        state.upgradeEvents = new EventSource(upgradeOrigin + '/api/stream');
        state.upgradeEvents.addEventListener('update', () => { void refreshState(); schedules.refresh(); });
        schedules.refresh();
      }
    }
    // 旧实例仍在提供静态文件时，只在页面初次加载且新版刚完成交接后跳转。
    if (!state.data && !d.memoryVersion && location.origin === 'http://127.0.0.1:3188' && !input.value.trim()) {
      const active = await api('/assets/live-upgrade.json').catch(() => null);
      if (active?.port === 3189 && Math.abs(Date.now() - active.updated) < 30000) {
        location.replace('http://127.0.0.1:3189/' + location.hash);
        return;
      }
    }
    const ownerChanged = Boolean(state.data && state.data.config?.bossOpenId !== d.config?.bossOpenId);
    try {
      await threads.hydrate(d, version);
    } catch (hydrateErr) {
      console.error('载入会话列表失败（不影响主服务状态）:', hydrateErr);
      if (ownerChanged || !state.data) {
        Object.assign(d, { messages: [], grill: null, thinking: null });
      }
    }
    if (version !== state.revision) return;

    try {
      const srv = d.server || {};
      const bootId = srv.bootId || '';
      const uiVer = srv.uiVersion || '';
      if (!initialBootId && bootId) initialBootId = bootId;
      if (!initialUiVersion && uiVer) initialUiVersion = uiVer;
      // 仅比较当前页面实例加载时的 bootId / uiVersion 与服务端当前版本，绝不使用 srv.uiChanged 避免纯前端更新后无限循环刷新
      const bootChanged = Boolean(bootId && initialBootId && bootId !== initialBootId);
      const uiChanged = Boolean(uiVer && initialUiVersion && uiVer !== initialUiVersion);
      const restartRequired = Boolean(srv.restartRequired);
      const readyUpdateVersion = d.update?.readyVersion || '';
      const canRestart = Boolean(srv.canRestart);
      if (bootChanged || (uiChanged && !restartRequired)) {
        const targetKey = `${bootId}:${uiVer}`;
        if (isPageIdle() && tryAutoReloadOnce(targetKey)) {
          return;
        }
        if (state.expectingRestart) {
          setRestarting(false);
          versionBannerDismissed = false;
        }
        if (!versionBannerDismissed && $('version-banner')) {
          $('version-banner').dataset.kind = 'reload';
          $('version-banner-text').textContent = bootChanged
            ? 'Kairo 已重启。请先保存草稿，再刷新页面。'
            : '界面已更新。请先保存草稿，再刷新页面。';
          if ($('btn-restart-banner')) $('btn-restart-banner').hidden = true;
          if ($('btn-reload-version')) $('btn-reload-version').hidden = false;
          $('version-banner').hidden = false;
        }
      } else if (readyUpdateVersion) {
        if (!versionBannerDismissed && $('version-banner')) {
          $('version-banner').dataset.kind = 'update';
          $('version-banner-text').textContent = canRestart
            ? `Kairo v${readyUpdateVersion} 已下载`
            : `重新打开 Kairo 即可更新到 v${readyUpdateVersion}。`;
          if (!state.expectingRestart) $('btn-restart-banner').textContent = '重启并更新';
          if ($('btn-restart-banner')) $('btn-restart-banner').hidden = !canRestart;
          if ($('btn-reload-version')) $('btn-reload-version').hidden = true;
          $('version-banner').hidden = state.view === 'license';
        }
      } else if (restartRequired) {
        if (!versionBannerDismissed && $('version-banner')) {
          $('version-banner').dataset.kind = 'restart';
          if (!state.expectingRestart) $('btn-restart-banner').textContent = '重启服务';
          $('version-banner-text').textContent = canRestart
            ? '重启 Kairo 后更改生效。'
            : '请手动重启 Kairo 以应用更改。';
          if ($('btn-restart-banner')) $('btn-restart-banner').hidden = !canRestart;
          if ($('btn-reload-version')) $('btn-reload-version').hidden = true;
          $('version-banner').hidden = false;
        }
      } else {
        $('version-banner').hidden = true;
        delete $('version-banner').dataset.kind;
      }
      if (ownerChanged) {
        try { schedules.resetOwner(); } catch (err) { console.error('重置定时任务账号失败:', err); }
        onSpecialistsSseUpdate();
      }
      state.data = d;
      if (d.agentsSummary) hydrateAgentsSummary(d.agentsSummary);
      showApprovals(d.mcpApprovals || []);
      if (state.view !== 'settings') renderSettings(d);
      renderAll();
      if (state.view === 'cockpit') fitInput();
    } catch (renderErr) {
      console.error('界面渲染异常:', renderErr);
    }
  } finally {
    refreshInFlight = false;
    connectionStatus();
    if (refreshQueued) {
      refreshQueued = false;
      const done = resolveQueuedRefresh;
      queuedRefreshPromise = null;
      resolveQueuedRefresh = null;
      void refreshState().finally(() => { done?.(); });
    }
  }
}
function markHeartbeat() {
  lastHeartbeatAt = Date.now();
  if (sseStale) {
    sseStale = false;
    connectionStatus();
  }
  if (offline && Date.now() - lastRecoveryTryAt > 2500) {
    lastRecoveryTryAt = Date.now();
    void refreshState();
  }
}
function connect() {
  stream?.close();
  if (heartbeatWatchTimer) clearInterval(heartbeatWatchTimer);
  lastHeartbeatAt = Date.now();
  sseStale = false;
  stream = new EventSource('/api/stream');
  stream.onopen = () => {
    markHeartbeat();
    connectionStatus();
    if (state.data) schedules.refresh();
    void refreshState();
  };
  stream.onerror = connectionStatus;
  stream.addEventListener('heartbeat', () => {
    markHeartbeat();
  });
  stream.addEventListener('wakeup', () => {
    markHeartbeat();
    void refreshState();
  });
  stream.addEventListener('thinking', (event) => {
    markHeartbeat();
    let payload;
    try { payload = JSON.parse(event.data); } catch { return; }
    const activeConv = threads.legacy() ? '' : (threads.currentId() || '');
    if ((payload.conversationId || '') !== activeConv) return;
    if (!state.data) return;
    state.data.thinking = payload.thinking || null;
    if (payload.thinking?.active) patchThinkingBubble(payload.thinking);
  });
  stream.addEventListener('specialist-thinking', (event) => {
    markHeartbeat();
    let payload;
    try { payload = JSON.parse(event.data); } catch { return; }
    if (!payload.conversationId || !payload.thinking) return;
    patchSpecialistThinking(payload.conversationId, payload.thinking);
  });
  stream.addEventListener('update', (event) => {
    markHeartbeat();
    let reason;
    try { reason = JSON.parse(event.data).reason; } catch {}
    if (reason === 'thinking') return;
    if (reason === 'schedules') schedules.refresh();
    else {
      if (reason === 'extensions' && state.view === 'skills') void loadSkills(true);
      if (reason === 'specialists') onSpecialistsSseUpdate();
      if (reason === 'agents') onAgentsSseUpdate();
      if (reason === 'mcp' && state.view === 'settings') void refreshMcpStatus(true);
      if (reason === 'wecom' && state.view === 'settings') void refreshWecomStatus(true);
      if (reason === 'dispatch' && state.view === 'reports' && state.reportMode === 'dispatches') void refreshBoard(true);
      if (state.view === 'runtime' && ['outbox', 'recovery', 'approval-audit'].includes(reason)) void refreshRuntimePanels();
      void refreshState();
    }
  });
  heartbeatWatchTimer = setInterval(() => {
    if (Date.now() - lastHeartbeatAt > 45000) {
      sseStale = true;
      connectionStatus();
      connect();
    }
  }, 5000);
  stream.addEventListener('whoami', (event) => {
    const { openId } = JSON.parse(event.data);
    if (!openId) return;
    if ($('feishu-manual-details')) $('feishu-manual-details').open = true;
    $('cfg-boss-id').value = openId;
    markConfig(true, 'bossOpenId');
    $('whoami-hint').textContent = '已获取 Open ID，请核对后保存并连接飞书。';
    toast('请在「远程连接 → 飞书」中核对刚收到的 ID');
  });
  stream.addEventListener('finance-bound', (event) => {
    const { openId } = JSON.parse(event.data);
    if (!openId) return;
    $('feishu-finance-options').open = true;
    $('cfg-finance-openid').value = openId;
    renderFinanceBind(null);
    markConfig(true, 'financeOpenId');
    $('finance-bind-hint').textContent = '已自动获取财务 Open ID，请核对称呼后点击「保存设置」生效。';
    toast('已自动填入财务飞书 ID，核对后点击「保存设置」即可', 'success');
  });
}
const revalidateOnWake = () => {
  if (document.visibilityState && document.visibilityState !== 'visible') return;
  if (Date.now() - lastHeartbeatAt > 30000 || stream?.readyState !== EventSource.OPEN) connect();
  else void refreshState();
};
document.addEventListener('visibilitychange', revalidateOnWake);
window.addEventListener('pageshow', revalidateOnWake);
window.addEventListener('online', () => { connect(); void refreshState(); });

export { renderAll, refreshState, connect }
