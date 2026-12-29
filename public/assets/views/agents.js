import { $, engines, esc, state, api, toast, icon } from './shared.js'
import { refreshState } from './updates.js'
import { renderCodexSettings } from './navigation.js'
import { threads } from './threads.js'
import { weixin } from './wx.js'

const MODEL_STORAGE_KEY = 'kairo.models.v1';
const CHECK_STORAGE_KEY = 'kairo.agentChecks.v1';
function readLocalCache(key) {
  try { return JSON.parse(localStorage.getItem(key) || '{}') || {}; }
  catch { return {}; }
}
function writeLocalCache(key, obj) {
  try { localStorage.setItem(key, JSON.stringify(obj)); } catch {}
}
const modelCache = readLocalCache(MODEL_STORAGE_KEY);
const modelHydrated = new Set();
const modelRequests = new Map();
const testRequests = new Map();
const testPendingKind = Object.create(null);
const modelGen = Object.create(null);
const testGen = Object.create(null);

function renderAgentModelPicker(engine, data) {
  const host = $('agent-model-host');
  const refresh = $('agent-refresh-models');
  const title = engines[engine];
  const { models, selected, effort } = data;
  const choices = [{ id: '', label: '跟随 CLI 默认设置' }, ...models];
  let current = selected;
  const picker = document.createElement('details');
  picker.innerHTML = `<summary></summary><input type="search" placeholder="搜索模型名称或 ID" aria-label="搜索${esc(title)}模型"><div class="model-options"></div>`;
  const row = document.createElement('div');
  row.className = 'model-fields';
  row.innerHTML = '<div><span>模型</span></div>';
  row.firstElementChild.append(picker);
  const hint = document.createElement('p');
  hint.className = 'meta';
  hint.setAttribute('role', 'status');
  host.replaceChildren(row, hint);
  state.modelHostEngine = engine;

  const strength = document.createElement('select');
  let saved = effort || state.data?.config?.codexEffort || 'low';
  const levelsFor = id => models.find(m => m.id === id)?.efforts || ['low', 'medium', 'high'];
  function showStrength() {
    const levels = levelsFor(current);
    strength.replaceChildren(...levels.map(level => new Option(level, level)));
    if (!levels.includes(saved)) strength.add(new Option(saved + '（当前配置）', saved));
    strength.value = saved;
  }
  if (engine === 'default') {
    const label = document.createElement('label');
    label.textContent = '思考强度';
    strength.id = 'codex-effort-select';
    label.append(strength);
    row.append(label);
    strength.syncLevel = value => {
      if (value !== saved) { saved = value; showStrength(); }
    };
    showStrength();
    strength.onchange = () => saveSelection(current, strength.value);
  }
  const summary = picker.querySelector('summary');
  summary.setAttribute('aria-label', title + ' 模型');
  const search = picker.querySelector('input');
  const options = picker.querySelector('.model-options');
  function renderChoices() {
    summary.textContent = choices.find(m => m.id === current)?.label || current;
    const q = search.value.trim().toLowerCase();
    options.innerHTML = choices.filter(m => (m.label + ' ' + m.id).toLowerCase().includes(q))
      .map(m => `<button data-model="${esc(m.id)}" aria-pressed="${m.id === current}">${esc(m.label)}${m.id && m.id !== m.label ? '<small>' + esc(m.id) + '</small>' : ''}</button>`).join('') || '<p class="meta">没有匹配的模型</p>';
  }
  search.oninput = renderChoices;
  picker.ontoggle = () => {
    search.value = '';
    renderChoices();
    if (picker.open) search.focus();
  };
  picker.onkeydown = e => { if (e.key === 'Escape') { picker.open = false; summary.focus(); } };
  async function saveSelection(id, level) {
    const patch = {};
    const changed = id !== current;
    if (changed) patch[engine === 'default' ? 'codexModel' : engine + 'Model'] = id;
    if (engine === 'default' && level !== saved) patch.codexEffort = level;
    host.inert = refresh.disabled = true;
    try {
      await api('/api/config', { method: 'POST', body: patch });
      current = id;
      saved = level;
      modelCache[engine] = { models, selected: current, effort: saved, cachedAt: Date.now() };
      writeLocalCache(MODEL_STORAGE_KEY, modelCache);
      renderChoices();
      if (engine === 'default') showStrength();
      await refreshState();
      toast(!changed ? '思考强度已保存' : patch.codexEffort
        ? '模型已保存，思考强度已调整为 ' + level : title + ' 默认模型已保存', 'success');
    } catch (error) {
      strength.value = saved;
      toast(error.message, 'error');
    } finally { host.inert = refresh.disabled = false; }
  }
  options.onclick = e => {
    const button = e.target.closest('[data-model]');
    if (!button) return;
    const id = button.dataset.model;
    picker.open = false;
    if (id === current) return;
    const levels = levelsFor(id);
    void saveSelection(id, levels.includes(saved) ? saved : levels.includes('high') ? 'high' : levels[0]);
  };
  renderChoices();
  const cacheNote = data.cached ? '（已缓存）' : '';
  hint.textContent = models.length
    ? (engine === 'workbuddy' ? '来自 WorkBuddy CLI' : engine === 'dsh' ? '来自 DeepSeek Harness' : engine === 'agy' ? '来自 agy models' : '来自 Codex 本机缓存') + ' · ' + models.length + ' 个模型' + cacheNote
    : engine === 'workbuddy' ? '未读取到 WorkBuddy 模型，可跟随 CLI 默认设置。' : engine === 'dsh' ? '未读取到 Harness 模型，可跟随 Harness 默认设置。' : engine === 'agy' ? '未读取到模型，请检查 agy models 和登录状态。' : '未读取到模型，请先启动并登录 Codex，再刷新列表。';
}

async function loadAgentModels(engine, force = false) {
  if (!engine) return;
  const hasLocal = Array.isArray(modelCache[engine]?.models) && modelCache[engine].models.length > 0;
  if (!force && hasLocal && modelHydrated.has(engine)) {
    if (state.modelHostEngine !== engine) renderAgentModelPicker(engine, modelCache[engine]);
    return;
  }
  const host = $('agent-model-host');
  const refresh = $('agent-refresh-models');
  // 命中本地缓存时先 0ms 秒渲染，再静默同步后端选中项（后端命中 SQLite 24h 缓存同样 <2ms，不阻塞）
  if (!force && hasLocal && state.modelHostEngine !== engine) {
    renderAgentModelPicker(engine, modelCache[engine]);
  }
  if (!force && modelRequests.has(engine)) {
    return modelRequests.get(engine);
  }
  const gen = (modelGen[engine] = (modelGen[engine] || 0) + 1);
  const prevLabel = refresh.textContent;
  if (state.activeAgent === engine) {
    refresh.disabled = true;
    if (force) refresh.textContent = '刷新中…';
    if (!hasLocal) {
      state.modelHostEngine = '';
      host.innerHTML = '<p class="meta" role="status">正在读取模型列表…</p>';
    }
  }
  const job = (async () => {
    try {
      const data = await api('/api/models?engine=' + engine + (force ? '&refresh=1' : ''));
      if (modelGen[engine] !== gen) return;
      const prev = modelCache[engine];
      const changed = force || !prev ||
        prev.selected !== data.selected ||
        prev.effort !== data.effort ||
        (prev.models?.length || 0) !== (data.models?.length || 0) ||
        JSON.stringify(prev.models) !== JSON.stringify(data.models);
      modelCache[engine] = data;
      modelHydrated.add(engine);
      if (data.models?.length) writeLocalCache(MODEL_STORAGE_KEY, modelCache);
      if (state.activeAgent === engine && (changed || state.modelHostEngine !== engine)) {
        renderAgentModelPicker(engine, data);
      }
      if (force && state.activeAgent === engine) {
        toast(engines[engine] + ' · 已刷新（' + (data.models?.length || 0) + ' 个模型）', 'success');
      }
    } catch (error) {
      if (modelGen[engine] !== gen) return;
      if (state.activeAgent === engine) {
        if (!hasLocal) {
          const msg = error.message === '接口不存在' ? '请运行桌面的「修复 Kairo 检测」以加载新版模型接口。' : error.message;
          host.innerHTML = `<p class="meta" role="status">${esc(msg)}</p>`;
        } else if (force) {
          toast('刷新模型列表失败：' + error.message, 'error');
        }
      }
    } finally {
      if (modelRequests.get(engine) === job) modelRequests.delete(engine);
      if (modelGen[engine] === gen && state.activeAgent === engine) {
        refresh.disabled = false;
        refresh.textContent = prevLabel || '刷新列表';
      }
    }
  })();
  modelRequests.set(engine, job);
  return job;
}
const checks = (() => {
  const raw = readLocalCache(CHECK_STORAGE_KEY);
  const out = {};
  const now = Date.now();
  for (const [k, v] of Object.entries(raw)) {
    if (v && v.status === 'ok' && typeof v.cachedAt === 'number' && now - v.cachedAt < 30 * 60_000) {
      out[k] = v;
    }
  }
  return out;
})();
const checksSynced = new Set();
const loginGuides = Object.create(null);
const agentIcons = {
  default: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9.2" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M8.6 9.3 11.4 12l-2.8 2.7M12.6 14.7h3" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  agy: '<svg viewBox="0 0 24 24" aria-hidden="true"><defs><linearGradient id="agy-g" x1="0" y1="1" x2="1" y2="0"><stop offset="0%" stop-color="#38bdf8"/><stop offset="45%" stop-color="#4f46e5"/><stop offset="80%" stop-color="#ec4899"/><stop offset="100%" stop-color="#f59e0b"/></linearGradient></defs><path d="M4.5 19.2C7.8 11.2 9.8 4.8 12 4.8s4.2 6.4 7.5 14.4c-2.6-3.2-5-4.8-7.5-4.8s-4.9 1.6-7.5 4.8Z" fill="url(#agy-g)"/></svg>',
  workbuddy: '<svg viewBox="0 0 24 24" aria-hidden="true"><defs><linearGradient id="wb-g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#3b82f6"/><stop offset="100%" stop-color="#06b6d4"/></linearGradient></defs><circle cx="12" cy="12" r="10" fill="url(#wb-g)"/><path d="M6.8 8.6 9 15.6l3-5 3 5 2.2-7" fill="none" stroke="#fff" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  dsh: '<svg viewBox="0 0 24 24" aria-hidden="true"><defs><linearGradient id="dsh-g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#2563eb"/><stop offset="100%" stop-color="#4f46e5"/></linearGradient></defs><rect x="2" y="2" width="20" height="20" rx="6" fill="url(#dsh-g)"/><path d="M8 7.5h4.2c2.9 0 4.8 1.9 4.8 4.5s-1.9 4.5-4.8 4.5H8V7.5Zm2.4 2.1v4.8h1.8c1.5 0 2.4-.9 2.4-2.4s-.9-2.4-2.4-2.4h-1.8Z" fill="#fff"/></svg>',
};
const EXTRA_CHECK_FIELDS = ['source', 'cliPath', 'cliVersion', 'authMode', 'effectiveAuthMode', 'region', 'canInteractiveLogin', 'hasApiKey', 'nodeCompatible', 'nodeVersion', 'requiredNode'];
function pickCheckMeta(src) {
  const meta = {};
  if (!src || typeof src !== 'object') return meta;
  for (const field of EXTRA_CHECK_FIELDS) {
    if (src[field] !== undefined) meta[field] = src[field];
  }
  return meta;
}
function hydrateAgentsSummary(summary) {
  if (!summary || typeof summary !== 'object') return;
  let updated = false;
  for (const [key, info] of Object.entries(summary)) {
    if (!Object.hasOwn(engines, key) || !info || typeof info !== 'object') continue;
    if (testRequests.has(key)) continue;
    const prev = checks[key];
    const incomingAt = Number(info.checkedAt || 0);
    const prevAt = Number(prev?.cachedAt || 0);
    if (prev && prevAt > 0 && incomingAt > 0 && incomingAt < prevAt) continue;
    if (info.status === 'ok' || info.status === 'fail' || (info.status === 'unknown' && incomingAt > 0)) {
      const next = {
        status: info.status,
        detail: info.detail || prev?.detail || '',
        account: info.account,
        cachedAt: incomingAt || prevAt || Date.now(),
        ...pickCheckMeta(info),
      };
      if (JSON.stringify(prev) !== JSON.stringify(next)) {
        checks[key] = next;
        updated = true;
      }
    }
    if (info.stale || info.status === 'unknown') checksSynced.delete(key);
    else checksSynced.add(key);
  }
  if (updated) writeLocalCache(CHECK_STORAGE_KEY, checks);
}

function onAgentsSseUpdate() {
  if (state.view === 'agents' && state.activeAgent) {
    modelHydrated.delete(state.activeAgent);
    void loadAgentModels(state.activeAgent, false);
  }
}

async function testAgent(engine, manual = false, login = false, verifyOverride = undefined) {
  const verify = verifyOverride !== undefined ? verifyOverride : (manual && (engine === 'workbuddy' || engine === 'dsh'));
  const kind = login ? 'login' : verify ? 'verify' : 'passive';
  if (testRequests.has(engine)) {
    const runningKind = testPendingKind[engine];
    if (!manual && !login) return testRequests.get(engine);
    if (runningKind === 'verify' || runningKind === 'login' || runningKind === kind) return testRequests.get(engine);
  }
  if (checks[engine]?.status === 'pending' && !manual && !login) return;
  const gen = (testGen[engine] = (testGen[engine] || 0) + 1);
  const hadOkCache = !manual && !login && checks[engine]?.status === 'ok';
  const prevMeta = pickCheckMeta(checks[engine]);
  testPendingKind[engine] = kind;
  if (!hadOkCache) {
    checks[engine] = {
      ...prevMeta,
      status: 'pending',
      detail: login ? '请在浏览器中完成登录，最多等待两分钟…'
        : verify ? '正在向助手发送验证消息，请稍候…'
          : engine === 'agy' ? '正在验证账号登录状态…' : '正在自动检测本机 CLI…',
    };
  }
  checksSynced.add(engine);
  const job = (async () => {
    try {
      const result = login
        ? await api('/api/agents/agy/login', { method: 'POST', body: { confirm: true } })
        : await api('/api/agents/test', { method: 'POST', body: { engine, force: manual || verifyOverride === false, verify } });
      if (testGen[engine] !== gen) return;
      if (engine === 'agy' && result.ok && result.account !== 'verified') {
        checks[engine] = { status: 'unknown', detail: '旧版服务仅检查 CLI，请运行桌面的「修复 Kairo 检测」启用账号验证', cachedAt: Date.now() };
      } else {
        checks[engine] = {
          status: result.account === 'unknown' ? 'unknown' : result.ok ? 'ok' : 'fail',
          detail: result.detail,
          account: result.account,
          cachedAt: result.cachedAt || Date.now(),
          ...pickCheckMeta(result),
        };
      }
      writeLocalCache(CHECK_STORAGE_KEY, checks);
      if ((login || verify) && result.ok) {
        delete loginGuides[engine];
        modelGen[engine] = (modelGen[engine] || 0) + 1;
        modelRequests.delete(engine);
        delete modelCache[engine];
        modelHydrated.delete(engine);
        writeLocalCache(MODEL_STORAGE_KEY, modelCache);
        if (state.activeAgent === engine) state.modelHostEngine = '';
      }
    } catch (error) {
      if (testGen[engine] !== gen) return;
      checks[engine] = {
        ...prevMeta,
        status: 'unknown',
        detail: error.message === '接口不存在'
          ? '当前服务缺少检测接口，请运行桌面的「修复 Kairo 检测」'
          : '检测请求失败：' + error.message,
        cachedAt: Date.now(),
      };
    } finally {
      if (testRequests.get(engine) === job) {
        testRequests.delete(engine);
        delete testPendingKind[engine];
      }
    }
    if (testGen[engine] !== gen) return;
    if (manual) {
      const result = checks[engine];
      toast(engines[engine] + ' · ' + result.detail, result.status === 'ok' ? 'success' : result.account === 'installed' ? 'info' : 'error');
    }
    renderAgents();
  })();
  testRequests.set(engine, job);
  renderAgents();
  return job;
}
async function launchAgentLogin(engine, mode) {
  const endpoint = engine === 'workbuddy' ? '/api/agents/workbuddy/login' : '/api/agents/dsh/login';
  const res = await api(endpoint, { method: 'POST', body: { confirm: true, mode } });
  if (res.needManualInstall) {
    loginGuides[engine] = res;
    toast(res.detail || '请按页面提示手动安装 CLI', 'info');
  } else if (res.launched) {
    delete loginGuides[engine];
    toast(res.detail || '已打开终端窗口，完成登录后点「验证回复」即可。', 'success');
  } else {
    toast(res.detail || '未能启动登录流程', 'error');
  }
  renderAgents();
  return res;
}
function agentStatusBadge(key) {
  const info = checks[key] || { status: 'pending', detail: '' };
  const { status, detail, account } = info;
  const label = { ok: '可用', fail: '不可用', unknown: '未检测', pending: '检测中' }[status];
  if (account === 'installed') {
    const needsConfig = info.effectiveAuthMode === 'apikey' || (key === 'workbuddy' && info.canInteractiveLogin === false);
    return { status, tone: 'neutral', detail, account, badge: needsConfig ? '待配置' : '待验证', info };
  }
  if (account === 'configured') return { status, tone: 'ok', detail, account, badge: '已配置', info };
  if (account === 'signedOut') return { status, tone: 'fail', detail, account, badge: '待登录', info };
  if (account === 'missing') return { status, tone: 'fail', detail, account, badge: '未安装', info };
  return { status, tone: status, detail, account, badge: label, info };
}
function sourceLabel(engine, info) {
  const s = info?.source;
  if (s === 'standalone') return engine === 'workbuddy' ? '独立 WorkBuddy/CodeBuddy CLI' : '独立 DeepSeek Harness CLI (dsh)';
  if (s === 'desktop_v5') return 'WorkBuddy 桌面端内置 CLI（5.x）';
  if (s === 'desktop_legacy') return 'WorkBuddy 桌面端内置 CLI（旧版）';
  if (s === 'custom') return '自定义 CLI 路径';
  if (s === 'missing') return engine === 'workbuddy' ? '未检测到本机 WorkBuddy CLI' : '未检测到本机 dsh CLI';
  return '正在自动检测…';
}
function renderManualGuideHtml(guide, fallbackUrl) {
  if (!guide?.needManualInstall) return '';
  const cmds = [];
  if (guide.powershellCmd) {
    cmds.push(`<div class="agent-cmd-box"><code>${esc(guide.powershellCmd)}</code><button type="button" class="btn" data-copy-cmd="${esc(guide.powershellCmd)}">复制</button></div>`);
  }
  if (guide.npmCmd) {
    cmds.push(`<div class="agent-cmd-box"><code>${esc(guide.npmCmd)}</code><button type="button" class="btn" data-copy-cmd="${esc(guide.npmCmd)}">复制</button></div>`);
  }
  const url = guide.installUrl || fallbackUrl;
  return `<div class="agent-manual-box">
    <p><b>手动安装指引：</b>${esc(guide.detail || '')}</p>
    ${cmds.join('')}
    ${url ? `<div class="agent-guide-actions"><a class="link" href="${esc(url)}" target="_blank" rel="noopener noreferrer">查看官方安装文档 ↗</a></div>` : ''}
  </div>`;
}
function renderWorkbuddyPanel(info, cfg) {
  const authMode = cfg?.workbuddyAuthMode || info?.authMode || 'auto';
  const hasKey = Boolean(cfg?.hasWorkbuddyKey ?? info?.hasApiKey);
  const detected = info?.source && info.source !== 'missing';
  const busyAttr = (info?.status === 'pending' || testRequests.has('workbuddy')) ? 'disabled' : '';
  const ver = info?.cliVersion ? ` · CLI v${info.cliVersion}` : '';
  const detectEl = $('agent-wb-detect');
  if (detectEl) {
    detectEl.innerHTML = `<div class="agent-detect-copy">
      <strong>${esc(sourceLabel('workbuddy', info))}${esc(ver)}</strong>
      ${info?.cliPath ? `<span class="agent-detect-path">${esc(info.cliPath)}</span>` : '<span class="meta">支持自动识别独立 codebuddy CLI 与任意盘符安装的 WorkBuddy 桌面端</span>'}
    </div>
    <button type="button" class="btn" data-redetect="workbuddy" ${busyAttr}>重新检测</button>`;
  }
  for (const btn of document.querySelectorAll('#wb-auth-picker [data-wb-auth]')) {
    btn.setAttribute('aria-checked', String(btn.dataset.wbAuth === authMode));
  }
  const cliBox = $('agent-wb-cli-box');
  const wbForm = $('agent-wb-form');
  if (wbForm) wbForm.hidden = authMode === 'cli';
  if (cliBox) {
    const showCliBox = authMode !== 'apikey' || !detected;
    cliBox.hidden = !showCliBox;
    if (showCliBox) {
      const guide = loginGuides.workbuddy;
      let body = '';
      if (detected && info.canInteractiveLogin) {
        body = `<p>已就绪独立 CLI，支持免 API Key 网页扫码登录。点下方按钮打开终端选国内站回车，浏览器扫码授权完成后点右上角「验证回复」即可。</p>
          <div class="agent-guide-actions">
            <button type="button" class="btn primary" data-wb-login="login" ${busyAttr}>一键打开终端登录账号</button>
            <button type="button" class="btn" data-test="workbuddy" ${busyAttr}>验证回复</button>
          </div>`;
      } else if (detected && !info.canInteractiveLogin) {
        body = `<p>已自动发现 WorkBuddy 桌面端内置引擎（可直接用于 API Key 模式）。如果想免 Key 走 CLI 账号扫码登录，点击一键安装官方独立 CLI（约 15 秒）；或者直接下方粘贴 API Key 立即可用。</p>
          <div class="agent-guide-actions">
            <button type="button" class="btn primary" data-wb-login="install_and_login" ${busyAttr}>一键安装并登录 CLI</button>
            <button type="button" class="btn" data-copy-cmd="npm install -g @tencent-ai/codebuddy-code">复制安装命令</button>
            ${hasKey ? `<button type="button" class="btn" data-test="workbuddy" ${busyAttr}>验证 API Key 回复</button>` : ''}
          </div>`;
      } else {
        body = `<p>暂未检测到本机 WorkBuddy CLI。你可以一键安装官方 CLI 并登录，或先安装 WorkBuddy 桌面客户端后再点「重新检测」。</p>
          <div class="agent-guide-actions">
            <button type="button" class="btn primary" data-wb-login="install_and_login" ${busyAttr}>一键安装并登录 CLI</button>
            <button type="button" class="btn" data-copy-cmd="npm install -g @tencent-ai/codebuddy-code">复制安装命令</button>
            <a class="link" href="https://www.workbuddy.cn" target="_blank" rel="noopener noreferrer">下载 WorkBuddy 桌面端 ↗</a>
          </div>`;
      }
      cliBox.innerHTML = body + renderManualGuideHtml(guide, 'https://www.codebuddy.cn/docs/cli/installation');
    }
  }
}
function renderDshPanel(info, cfg) {
  const authMode = cfg?.dshAuthMode || info?.authMode || 'auto';
  const detected = info?.source && info.source !== 'missing';
  const busyAttr = (info?.status === 'pending' || testRequests.has('dsh')) ? 'disabled' : '';
  const ver = info?.cliVersion ? ` · v${info.cliVersion}` : '';
  const detectEl = $('agent-dsh-detect');
  if (detectEl) {
    const nodeNote = info?.nodeCompatible === false
      ? `<span class="meta">本机 Node.js v${esc(info.nodeVersion || '')} 低于官方要求，点下方一键按钮将自动下载独立便携版 Node.js 24（无需管理员权限，不影响系统环境）。</span>`
      : '';
    detectEl.innerHTML = `<div class="agent-detect-copy">
      <strong>${esc(sourceLabel('dsh', info))}${esc(ver)}</strong>
      ${info?.cliPath ? `<span class="agent-detect-path">${esc(info.cliPath)}</span>` : '<span class="meta">自动扫描 Kairo 独立运行环境、PATH 与 npm 目录中的 dsh 命令</span>'}
      ${nodeNote}
    </div>
    <button type="button" class="btn" data-redetect="dsh" ${busyAttr}>重新检测</button>`;
  }
  for (const btn of document.querySelectorAll('#dsh-auth-picker [data-dsh-auth]')) {
    btn.setAttribute('aria-checked', String(btn.dataset.dshAuth === authMode));
  }
  const cliBox = $('agent-dsh-cli-box');
  const dshForm = $('agent-dsh-form');
  if (dshForm) dshForm.hidden = authMode === 'account';
  if (cliBox) {
    const showCliBox = authMode !== 'apikey' || !detected || info?.nodeCompatible === false;
    cliBox.hidden = !showCliBox;
    if (showCliBox) {
      const guide = loginGuides.dsh;
      let body = '';
      if (detected && info?.nodeCompatible === false) {
        body = `<p>已检测到 DeepSeek Harness CLI，但当前运行环境缺少兼容版 Node.js 24。点击下方按钮会自动准备独立便携版 Node.js 并打开本地登录台。</p>
          <div class="agent-guide-actions">
            <button type="button" class="btn primary" data-dsh-login="install_and_login" ${busyAttr}>一键配置兼容环境并登录</button>
            <button type="button" class="btn" data-test="dsh" ${busyAttr}>验证回复</button>
          </div>`;
      } else if (detected) {
        body = `<p>已检测到 DeepSeek Harness CLI。点击下方按钮启动本地 Web 控制台登录 DeepSeek 账号，完成后回 Kairo 点「验证回复」即可免 Key 使用（也可直接在下方填 API Key）。</p>
          <div class="agent-guide-actions">
            <button type="button" class="btn primary" data-dsh-login="web_login" ${busyAttr}>一键打开 Harness 登录（dsh web）</button>
            <button type="button" class="btn" data-test="dsh" ${busyAttr}>验证回复</button>
          </div>`;
      } else {
        body = `<p>尚未检测到本机 <code>dsh</code>（DeepSeek Harness CLI）。点击一键安装会自动准备独立兼容环境、安装 DSH 并打开登录台，完成后点「重新检测」即可自动接通。</p>
          <div class="agent-guide-actions">
            <button type="button" class="btn primary" data-dsh-login="install_and_login" ${busyAttr}>一键安装并打开 Harness</button>
            <button type="button" class="btn" data-copy-cmd="npm install -g @deepseek-ai/dsh">复制安装命令</button>
            <a class="link" href="https://github.com/deepseek-ai/deepseek-harness" target="_blank" rel="noopener noreferrer">官方项目与安装说明 ↗</a>
          </div>`;
      }
      cliBox.innerHTML = body + renderManualGuideHtml(guide, 'https://github.com/deepseek-ai/deepseek-harness');
    }
  }
}
function renderAgentDetail() {
  const overview = $('agents-overview');
  const detailEl = $('agent-detail');
  if (!state.activeAgent || !Object.hasOwn(engines, state.activeAgent)) {
    overview.hidden = false;
    detailEl.hidden = true;
    return;
  }
  overview.hidden = true;
  detailEl.hidden = false;
  const key = state.activeAgent;
  const { status, tone, detail, account, badge, info } = agentStatusBadge(key);
  const buddy = key === 'workbuddy';
  const dsh = key === 'dsh';
  $('agent-detail-icon').innerHTML = agentIcons[key] || '';
  $('agent-detail-name').textContent = engines[key];
  const statusEl = $('agent-detail-status');
  statusEl.textContent = badge;
  statusEl.className = 'agent-status ' + tone;
  $('agent-detail-meta').textContent = detail || '正在检测状态…';
  const showWbLoginBtn = buddy && info?.canInteractiveLogin && ['installed', 'signedOut'].includes(account) && info?.effectiveAuthMode === 'cli';
  const showDshLoginBtn = dsh && info?.source && info.source !== 'missing' && ['installed', 'signedOut'].includes(account) && info?.effectiveAuthMode === 'account';
  $('agent-detail-actions').innerHTML =
    (key === 'agy' && account === 'signedOut' ? '<button type="button" class="btn primary" data-login="agy">登录账号</button>' : '') +
    (showWbLoginBtn ? '<button type="button" class="btn primary" data-login="workbuddy">登录账号</button>' : '') +
    (showDshLoginBtn ? '<button type="button" class="btn primary" data-login="dsh">打开登录</button>' : '') +
    `<button type="button" class="btn" data-test="${key}" ${status === 'pending' || testRequests.has(key) ? 'disabled' : ''}>${(buddy || dsh) ? '验证回复' : key === 'agy' ? '验证账号' : '测试连接'}</button>`;
  $('agent-wb-panel').hidden = !buddy;
  $('agent-dsh-panel').hidden = !dsh;
  $('codex-settings').hidden = key !== 'default';
  $('agent-readonly-perm').hidden = key === 'default';
  if (key === 'default') {
    if (state.data) renderCodexSettings(state.data);
  } else if (key === 'agy') {
    $('agent-readonly-pill').textContent = '固定只读';
    $('agent-readonly-desc').textContent = 'Antigravity 运行在受限只读环境中，仅负责分析与问答，CLI 保持只读。外部工具请在「设置 → 技能」管理。';
  } else if (buddy) {
    renderWorkbuddyPanel(info, state.data?.config);
    $('agent-readonly-pill').textContent = '受限只读';
    $('agent-readonly-desc').textContent = 'WorkBuddy 以禁用工具与无持久化会话的受限模式运行，外部工具请在「设置 → 技能」管理。';
  } else {
    renderDshPanel(info, state.data?.config);
    $('agent-readonly-pill').textContent = '严格只读 · 零云日志';
    $('agent-readonly-desc').textContent = 'DeepSeek Harness 强制启用空白名单无工具只读沙箱，并关闭遥测与云端会话日志上传，保障 100% 本地数据主权。';
  }
  void loadAgentModels(key, false);
}
function renderAgents() {
  const keys = Object.keys(engines);
  const unsynced = keys.filter(key => !checksSynced.has(key));
  if (unsynced.length) {
    for (const key of unsynced) void testAgent(key);
    if (!checks.default) return;
  }
  threads.choices();
  if (state.view === 'settings') void weixin.refresh();
  $('agent-list').innerHTML = keys.map(agentRow).join('');
  renderAgentDetail();
}
function agentRow(key) {
  const { status, tone, detail, account, badge, info } = agentStatusBadge(key);
  const name = esc(engines[key]);
  const buddy = key === 'workbuddy';
  const dsh = key === 'dsh';
  let accessTag = '';
  if ((buddy || dsh) && info?.effectiveAuthMode) {
    const pill = info.effectiveAuthMode === 'apikey' ? 'API Key' : buddy ? 'CLI 账号' : 'Harness 账号';
    accessTag = `<span class="access-pill">${esc(pill)}</span>`;
  }
  const showWbLogin = buddy && info?.canInteractiveLogin && ['installed', 'signedOut'].includes(account) && info?.effectiveAuthMode === 'cli';
  const showDshLogin = dsh && info?.source && info.source !== 'missing' && ['installed', 'signedOut'].includes(account) && info?.effectiveAuthMode === 'account';
  return `<article data-row="${key}">
    <span class="agent-symbol">${agentIcons[key] || ''}</span>
    <div class="agent-info">
      <b>${name}</b>
      <span class="agent-dot ${tone}" title="${esc(badge)}" aria-label="${esc(badge)}"></span>
      ${accessTag}
      ${detail ? `<span class="agent-tip" data-tip="${esc(detail)}" title="${esc(detail)}" tabindex="0" aria-label="${esc(detail)}">${icon('info')}</span>` : ''}
    </div>
    <div class="agent-actions">
      ${key === 'agy' && account === 'signedOut' ? '<button class="btn primary" data-login="agy">登录账号</button>' : ''}
      ${showWbLogin ? '<button class="btn primary" data-login="workbuddy">登录账号</button>' : ''}
      ${showDshLogin ? '<button class="btn primary" data-login="dsh">打开登录</button>' : ''}
      <button class="btn" data-test="${key}" ${status === 'pending' || testRequests.has(key) ? 'disabled' : ''}>${(buddy || dsh) ? '验证回复' : key === 'agy' ? '验证账号' : '测试连接'}</button>
      <button class="btn" data-agent-config="${key}">配置</button>
    </div>
  </article>`;
}

export { renderAgents, loadAgentModels, modelCache, modelHydrated, writeLocalCache, MODEL_STORAGE_KEY, checks, CHECK_STORAGE_KEY, testAgent, launchAgentLogin, hydrateAgentsSummary, onAgentsSseUpdate }
