import { $, icon, buttonLabel, mobile, engines, state, views, on, showSheet } from './shared.js'
import { renderAgents } from './agents.js'
import { loadSkills } from './extensions.js'
import { schedules } from './schedules.js'
import { staffDesk } from './staff.js'
import { renderAll } from './updates.js'
import { refreshRuntimePanels } from './runtime.js'
import { fitInput, scrollEnd } from './chat.js'
import { threads } from './threads.js'
import { renderPinnedSidebar, setActiveSpecialist } from './specialists.js'

function theme(dark, persist = false) {
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  $('theme').innerHTML = icon(dark ? 'sun' : 'moon');
  buttonLabel($('theme'), dark ? '切换到浅色模式' : '切换到深色模式');
  if (persist) {
    try {
      localStorage.setItem('kairo_ui_theme_v3', dark ? 'dark' : 'light');
    } catch {}
  }
}

function drawer(open) {
  const opened = mobile.matches && open;
  $('sidebar').classList.toggle('open', opened);
  $('sidebar').inert = mobile.matches && !opened;
  $('stage').inert = opened;
  $('scrim').hidden = !opened;
  $('menu').setAttribute('aria-expanded', String(opened));
  if (opened) requestAnimationFrame(() => $('sidebar').querySelector('[aria-current]')?.focus());
  buttonLabel(
    $('fold'),
    mobile.matches ? '关闭导航' : document.body.classList.contains('folded') ? '展开侧栏' : '收起侧栏',
  );
}
const settingsRoutes = new Map([
  ['agents', 'settings/agents'],
  ['skills', 'settings/skills'],
  ['settings', 'settings/connection'],
  ['license', 'settings/license'],
  ['runtime', 'settings/runtime'],
]);
function readAgentFromHash() {
  const hash = location.hash.slice(1);
  if (hash === 'settings/codex') return 'default';
  const match = hash.match(/^settings\/agents\/([^/]+)$/);
  return match && Object.hasOwn(engines, match[1]) ? match[1] : '';
}
function readSpecialistFromHash() {
  const hash = location.hash.slice(1);
  const match = hash.match(/^specialists\/([a-z0-9][a-z0-9-]{1,39})$/);
  return match ? match[1] : '';
}
function readRoute() {
  const hash = location.hash.slice(1);
  if (hash === 'specialists' || hash.startsWith('specialists/')) return 'specialists';
  if (hash === 'settings' || hash === 'settings/models' || hash === 'settings/codex' || hash.startsWith('settings/agents/')) return 'agents';
  if (hash === 'settings/weixin' || hash === 'settings/feishu') return 'settings';
  for (const [key, path] of settingsRoutes) if (path === hash) return key;
  return hash;
}
function expandChannel(channel, updateUrl = true) {
  for (const id of ['weixin', 'feishu']) {
    $('expand-' + id)?.setAttribute('aria-expanded', String(id === channel));
    if ($('view-' + id)) $('view-' + id).hidden = id !== channel;
  }
  if (updateUrl) history.replaceState({}, '', '#settings/' + (channel || 'connection'));
}
function openAgentDetail(engine, updateUrl = true) {
  state.activeAgent = engine && Object.hasOwn(engines, engine) ? engine : '';
  if (updateUrl && state.view === 'agents') {
    const nextHash = '#' + (state.activeAgent ? 'settings/agents/' + state.activeAgent : 'settings/agents');
    if (location.hash !== nextHash) history.pushState({}, '', nextHash);
  }
  $('view-agents').scrollTop = 0;
  renderAgents();
}
function openSpecialist(id, push = true, tab = 'chat') {
  const clean = id && /^[a-z0-9][a-z0-9-]{1,39}$/.test(id) ? id : '';
  state.activeSpecialist = clean;
  state.activeSpecialistTab = tab === 'config' ? 'config' : 'chat';
  navigate('specialists', push, clean);
}
function navigate(view, push = true, channel) {
  if (!Object.hasOwn(views, view)) view = 'cockpit';
  const path = settingsRoutes.get(view);
  if (view === 'agents') {
    state.activeAgent = push ? (channel && Object.hasOwn(engines, channel) ? channel : '') : readAgentFromHash();
  }
  if (view === 'specialists') {
    state.activeSpecialist = push
      ? (channel && /^[a-z0-9][a-z0-9-]{1,39}$/.test(channel) ? channel : '')
      : readSpecialistFromHash();
  }
  const targetHash = view === 'agents' && state.activeAgent
    ? 'settings/agents/' + state.activeAgent
    : view === 'specialists' && state.activeSpecialist
      ? 'specialists/' + state.activeSpecialist
      : path || view;
  if (push && (state.view !== view || location.hash !== '#' + targetHash)) history.pushState({}, '', '#' + targetHash);
  state.view = view;
  document.body.classList.toggle('in-settings', !!path);
  $('nav').hidden = $('open-settings').hidden = $('status-link').hidden = $('quick-nav').hidden = !!path;
  $('settings-nav').hidden = $('back-to-chat').hidden = !path;
  renderPinnedSidebar(state.data?.specialists || []);
  drawer(false);
  document.querySelectorAll('.nav-item,#quick-nav button').forEach((b) => {
    const active = !b.hidden && (b.dataset.view === view || (b.dataset.view === 'knowledge' && view === 'tags'));
    if (active) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
  document.querySelectorAll('.view').forEach((el) => (el.hidden = el.id !== `view-${view}`));
  if (view === 'settings') {
    expandChannel(push ? channel : location.hash.split('/')[1], push);
    $('view-settings').scrollTop = 0;
  }
  if (view === 'agents') $('view-agents').scrollTop = 0;
  if (view === 'license' || view === 'runtime') $('view-' + view).scrollTop = 0;
  if (view === 'runtime' && state.data && !state.data.locked) void refreshRuntimePanels();
  if (view === 'skills') {
    $('view-skills').scrollTop = 0;
    void loadSkills(false);
  }
  document.querySelectorAll('[data-bar]').forEach((el) => (el.hidden = el.dataset.bar !== view));
  const mergedKnowledge = view === 'knowledge' || view === 'tags';
  $('page-title').textContent = path ? '设置' : mergedKnowledge ? '知识与记忆' : views[view][0];
  document.title = views[view][0] + (path ? ' · 设置' : '') + ' · Kairo';
  $('page-title').focus({ preventScroll: true });
  if (view === 'specialists') {
    const tab = state.activeSpecialistTab || 'chat';
    state.activeSpecialistTab = 'chat';
    setActiveSpecialist(state.activeSpecialist || '', { tab });
  }
  if (view === 'schedules') schedules.refresh();
  if (view === 'reports') void staffDesk.refresh({ force: true });
  if (state.data) renderAll();
  if (view === 'cockpit') {
    fitInput();
    if (state.bottom) scrollEnd();
  }
}
function initNav() {
  document.querySelectorAll('[data-icon]').forEach((el) => (el.innerHTML = icon(el.dataset.icon)));
  const navLabel = (key, fallback) => (key === 'knowledge' ? '知识与记忆' : fallback);
  $('nav').innerHTML = Object.entries(views)
    .filter(([k]) => !settingsRoutes.has(k) && k !== 'cockpit' && k !== 'tags')
    .map(
      ([key, [label, symbol]]) =>
        (key === 'decisions' ? '<div class="nav-label">工作空间</div>' : '') +
        `<button class="nav-item" data-view="${key}" title="${navLabel(key, label)}">${icon(symbol)}<span>${navLabel(key, label)}</span><b id="count-${key}" hidden></b></button>`,
    )
    .join('');
  const shortcuts = document.createElement('nav');
  shortcuts.id = 'quick-nav';
  shortcuts.setAttribute('aria-label', '快捷导航');
  shortcuts.innerHTML = Object.entries(views)
    .filter(([k]) => !settingsRoutes.has(k) && k !== 'tags')
    .map(
      ([key, [label, symbol]]) =>
        `<button data-view="${key}">${icon(symbol)}${navLabel(key, label)}<b hidden id="quick-${key}"></b></button>`,
    )
    .join('');
  $('stage').appendChild(shortcuts);
  theme(document.documentElement.dataset.theme === 'dark', false);
  on('theme', () => theme(document.documentElement.dataset.theme !== 'dark', true));
  on('menu', () => drawer(true));
  on('scrim', () => drawer(false));
  on('fold', () => {
    if (!mobile.matches) document.body.classList.toggle('folded');
    drawer(false);
  });
  mobile.addEventListener('change', () => drawer(false));
  window.addEventListener('popstate', () => navigate(readRoute(), false));
  navigate(readRoute(), false);
}
function renderNav(d) {
  const count = (view, n) => {
    for (const badge of [$('count-' + view), $('quick-' + view)]) {
      if (!badge) continue;
      badge.parentElement.setAttribute('aria-label', views[view][0] + (n ? ' ' + n : ''));
      badge.hidden = !n;
      badge.textContent = n || '';
    }
  };
  const { alerts, choices, blocked, pending } = d.counts;
  count('decisions', alerts + choices);
  count('reports', blocked + pending + (d.dispatchSummary?.blockedCount || 0));
  count('tags', 0);
  const alert = $('alert');
  alert.hidden = settingsRoutes.has(state.view) || !alerts || state.view === 'decisions';
  alert.innerHTML = icon('warn') + `${alerts} 条紧急事项待处理` + icon('right');
  $('sidebar-feishu-dot').className = 'status-dot ' + d.feishu.status;
  $('sidebar-feishu-text').textContent = formatStatus(d.feishu.status);
  $('status-link').title = formatStatus(d.feishu.status) + ' · 远程连接';
  renderCodexSettings(d);
  renderPinnedSidebar(d.specialists || []);
  threads.draw();
}
const accessMeta = {
  read: ['只读', '只读', ''],
  edit: ['工作空间写入', '写入', 'edit'],
  full: ['完整访问权限', '完整', 'full'],
};
function renderCodexSettings(d) {
  const cfg = d?.config || {};
  const access = Object.hasOwn(accessMeta, cfg.codexAccess) ? cfg.codexAccess : 'read';
  const [fullLabel] = accessMeta[access];
  const pill = $('codex-access-pill');
  pill.textContent = fullLabel;
  pill.className = 'chip' + (access === 'full' ? ' amber' : access === 'edit' ? ' blue' : '');
  $('codex-sandbox-picker')
    .querySelectorAll('[data-codex-access]')
    .forEach((btn) => btn.setAttribute('aria-checked', String(btn.dataset.codexAccess === access)));
  $('codex-full-warn').hidden = access !== 'full';
  const effort = $('codex-effort-select');
  if (effort && !effort.closest('[inert]') && cfg.codexEffort) effort.syncLevel(cfg.codexEffort);
  $('codex-user-config-toggle').checked = !!cfg.codexUseUserConfig;
  const cwdInput = $('codex-cwd-input');
  if (document.activeElement !== cwdInput) cwdInput.value = cfg.codexCwd || '';
}
function formatStatus(status) {
  return (
    { connected: '飞书已连接', connecting: '正在连接飞书', whoami: '等待飞书消息', error: '飞书连接异常' }[
      status
    ] || '飞书未连接'
  );
}
const reports = {
  blocked: ['有卡点', 'red', 'blocked'],
  unverified_claim: ['待核实', 'amber', 'pending'],
  in_progress: ['进行中', 'blue', 'ongoing'],
  verified: ['已附证据', 'green', 'verified'],
};
function brief() {
  if (!state.data) return;
  const counts = state.data.counts;
  const fin = state.data.financeSummary || { pendingCount: 0, paidCount: 0 };
  const row = (label, n, filter, tone) =>
    `<button data-brief="${filter}" class="brief-row"><span class="dot ${tone}"></span>${label}<b>${n}</b>${icon('right')}</button>`;
  showSheet(
    '工作简报',
    `<p class="meta">截至 ${new Date().toLocaleString('zh-CN', { hour12: false })}</p>
    <h4>需要决策</h4>${row('待拍板', counts.alerts + counts.choices, '待处理', counts.alerts ? 'red' : 'purple')}${fin.pendingCount || fin.paidCount ? row('财务台账（待打款）', fin.pendingCount, '财务台账', 'amber') : ''}
    <h4>员工汇报</h4>${Object.entries(reports)
      .map(([key, [v, c, k]]) => row(v, counts[k], key, c))
      .join('')}
    <p class="meta">附有链接或附件仅代表已提交证据，内容仍需核对。</p>`,
  );
}

export { reports, navigate, openSpecialist, brief, renderCodexSettings, accessMeta, expandChannel, openAgentDetail, renderNav, drawer, initNav }
