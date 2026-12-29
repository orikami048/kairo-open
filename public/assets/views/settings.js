import { $, state, esc, api, on, toast, busy, assistantNames } from './shared.js'
import { refreshState } from './updates.js'
import { expandChannel, renderCodexSettings, openAgentDetail, accessMeta } from './navigation.js'
import { loadAgentModels, modelCache, modelHydrated, writeLocalCache, MODEL_STORAGE_KEY, checks, CHECK_STORAGE_KEY, testAgent, launchAgentLogin } from './agents.js'
import { askConfirm } from './dialog.js'
import { bindRuntime } from './runtime.js'

let lastQuickSetupCompletedAt = 0
let lastPermsAppId = ''
let permJsonTemplates = null
let activePermPreset = 'docs'
const dirtyFields = new Set()

const CONFIG_FIELD_MAP = {
  'cfg-feishu-domain': 'feishuDomain',
  'cfg-app-id': 'appId',
  'cfg-app-secret': 'appSecret',
  'cfg-boss-id': 'bossOpenId',
  'cfg-finance-name': 'financeName',
  'cfg-finance-openid': 'financeOpenId',
}

function renderFeishuQuickSetup(d) {
  const panel = $('feishu-qr-panel');
  const startBtn = $('btn-feishu-qr-start');
  const confirmBtn = $('btn-feishu-qr-confirm');
  const cancelBtn = $('btn-feishu-qr-cancel');
  const hint = $('feishu-qr-hint');
  const img = $('feishu-qr-img');
  const statusEl = $('feishu-qr-status');
  const actionsEl = $('feishu-qr-actions');
  const linkEl = $('feishu-qr-link');
  const codeEl = $('feishu-qr-code');
  const errEl = $('feishu-qr-error');
  if (!panel || !startBtn) return;

  const setup = d.feishuSetup || { status: 'idle' };
  const connected = d.feishu?.status === 'connected';
  const sameBot = !setup.appId || !d.config?.appId || setup.appId === d.config.appId;
  const effectiveStatus = setup.status === 'connected' && (!connected || !sameBot) ? 'idle' : setup.status;
  const cancellable = effectiveStatus === 'loading' || effectiveStatus === 'waiting' || effectiveStatus === 'pending_confirmation';
  const configured = Boolean(d.config?.appId && d.config?.hasAppSecret);
  const idle = effectiveStatus === 'idle' || effectiveStatus === 'connected';

  startBtn.disabled = !d.config || effectiveStatus === 'loading' || effectiveStatus === 'configuring';
  startBtn.classList.toggle('primary', !configured && !['pending_confirmation', 'waiting'].includes(effectiveStatus));
  startBtn.textContent = effectiveStatus === 'loading'
    ? '正在生成二维码…'
    : effectiveStatus === 'waiting'
      ? '刷新二维码'
      : effectiveStatus === 'pending_confirmation'
        ? '重新扫码'
        : effectiveStatus === 'configuring'
          ? '正在绑定并连接…'
          : configured ? '扫码更换机器人' : '显示二维码';
  if (confirmBtn) {
    confirmBtn.hidden = effectiveStatus !== 'pending_confirmation';
    confirmBtn.disabled = effectiveStatus !== 'pending_confirmation';
    confirmBtn.dataset.sessionId = setup.sessionId || '';
  }
  if (cancelBtn) cancelBtn.hidden = !cancellable;
  $('feishu-setup-title').textContent = !idle ? '扫码连接飞书' : connected ? '飞书已连接' : configured ? '已保存机器人' : '扫码连接飞书';
  hint.hidden = !idle || configured;

  if (effectiveStatus === 'idle') {
    panel.hidden = true;
    if (img) { img.hidden = true; img.removeAttribute('src'); }
    if (linkEl) linkEl.removeAttribute('href');
    return;
  }

  panel.hidden = false;
  panel.dataset.status = effectiveStatus;
  if (img) {
    if (setup.qr && effectiveStatus === 'waiting') {
      if (img.getAttribute('src') !== setup.qr) img.src = setup.qr;
      img.hidden = false;
    } else {
      img.hidden = true;
      img.removeAttribute('src');
    }
  }
  if (statusEl) {
    statusEl.textContent = effectiveStatus === 'waiting' && setup.qr
      ? '请老板本人用飞书扫码，随后在这里确认身份。'
      : setup.detail || ({
      loading: '正在向飞书申请扫码配置二维码…',
      waiting: '请由老板本人用手机飞书扫码确认。',
      pending_confirmation: '扫码已完成，请核对上方应用与身份信息后点击「确认绑定为本机老板并连接」。',
      configuring: '正在写入本机配置并连接飞书…',
      awaiting_boss: '机器人已创建，请在飞书私聊该机器人发任意一句话，系统会自动填入你的老板 Open ID。',
      connected: '飞书机器人已绑定并连接成功！',
      expired: '二维码已过期，点击上方按钮重新生成。',
      error: '扫码配置未完成，可重新扫码或展开下方手动填写。',
    })[effectiveStatus] || '';
  }
  if (actionsEl) {
    const showLink = effectiveStatus === 'waiting' && Boolean(setup.verificationUrl);
    actionsEl.hidden = !showLink;
    if (showLink && linkEl) linkEl.href = setup.verificationUrl;
    else if (linkEl) linkEl.removeAttribute('href');
    if (codeEl) codeEl.textContent = showLink && setup.userCode ? `验证码：${setup.userCode}` : '';
  }
  if (errEl) {
    errEl.hidden = !setup.error;
    errEl.textContent = setup.error || '';
  }
  if (effectiveStatus === 'awaiting_boss' && $('feishu-manual-details')) {
    $('feishu-manual-details').open = true;
  }
  if ((effectiveStatus === 'connected' || effectiveStatus === 'awaiting_boss') && setup.completedAt && setup.completedAt !== lastQuickSetupCompletedAt) {
    lastQuickSetupCompletedAt = setup.completedAt;
    if (setup.permissions) {
      lastPermsAppId = setup.appId || d.config?.appId || '';
      renderFeishuPermissions(setup.permissions);
    }
  }
}

function renderConnectionActions(d) {
  const configured = Boolean(d?.config?.appId && d.config.hasAppSecret);
  const editing = ['appId', 'appSecret', 'bossOpenId', 'feishuDomain'].some(field => dirtyFields.has(field));
  const ready = configured && d.config.bossOpenId;
  const connect = $('btn-save-connect');
  const actions = $(editing ? 'feishu-manual-actions' : 'feishu-connection-actions');
  if (connect.parentElement !== actions) actions.prepend(connect);
  connect.hidden = !editing && (!ready || d.feishu?.status === 'connected');
  connect.textContent = editing ? '保存并连接' : '连接飞书';
  $('btn-test-connection').hidden = !ready;
  $('btn-feishu-perms').hidden = !configured;
  $('save-config').hidden = !state.configDirty;
}

function renderSettings(d) {
  renderFeishuQuickSetup(d);
  const status = d.feishu?.status || 'disconnected';
  $('settings-feishu-status').dataset.status = status;
  $('settings-feishu-status').textContent = ({
    connected: '已连接', connecting: '连接中', whoami: '等待私聊', error: '连接异常',
  })[status] || '未连接';
  const active = status === 'connected' || status === 'whoami';
  $('switch-feishu').disabled = status === 'connecting';
  $('switch-feishu').setAttribute('aria-checked', String(active));
  $('btn-feishu-stop').hidden = !active;
  renderConnectionActions(d);
  const errEl = $('feishu-error-text');
  if (d.feishu?.error) {
    errEl.textContent = d.feishu.error;
    errEl.classList.remove('hidden');
  } else {
    errEl.classList.add('hidden');
  }

  $('btn-feishu-stop').disabled = status === 'disconnected';
  if (d.config) $('cfg-staff-engine').value = d.config.staffEngine || '';
  if (d.config && $('cfg-staff-effort')) $('cfg-staff-effort').value = d.config.staffEffort || 'medium';
  if (d.config) $('cfg-feishu-engine').value = d.config.feishuEngine || 'default';
  if (d.staffSecretaryPrompt && $('cfg-secretary-prompt')) {
    const badge = $('secretary-prompt-badge');
    if (badge) badge.textContent = d.staffSecretaryPrompt.isCustom ? '自定义 YAML' : '默认 YAML';
    const warnEl = $('secretary-prompt-warning');
    if (warnEl) {
      warnEl.textContent = d.staffSecretaryPrompt.warning || '';
      warnEl.hidden = !d.staffSecretaryPrompt.warning;
    }
    if (!state.secretaryPromptDirty) {
      $('cfg-secretary-prompt').value = d.staffSecretaryPrompt.prompt || '';
    }
  }
  renderFinanceBind(d.financeBind);
  if (d.config) {
    if (lastPermsAppId && d.config.appId && lastPermsAppId !== d.config.appId) {
      lastPermsAppId = '';
      if ($('feishu-perms-box')) {
        $('feishu-perms-box').hidden = true;
        $('feishu-perms-box').innerHTML = '';
      }
    }
    if (!dirtyFields.has('feishuDomain') && $('cfg-feishu-domain')) $('cfg-feishu-domain').value = d.config.feishuDomain || 'feishu';
    if (!dirtyFields.has('appId')) $('cfg-app-id').value = d.config.appId || '';
    if (!dirtyFields.has('appSecret')) {
      $('cfg-app-secret').value = '';
      $('cfg-app-secret').placeholder = d.config.hasAppSecret
        ? '已保存密钥（留空则保持不变）'
        : '输入飞书 App Secret';
    }
    if (!dirtyFields.has('bossOpenId')) $('cfg-boss-id').value = d.config.bossOpenId || '';
    if (!dirtyFields.has('financeName')) $('cfg-finance-name').value = d.config.financeName || '';
    if (!dirtyFields.has('financeOpenId')) $('cfg-finance-openid').value = d.config.financeOpenId || '';
  }
}
function renderFinanceBind(bind) {
  const box = $('finance-bind-box');
  const text = $('finance-bind-text');
  if (!box || !text) return;
  if (bind?.phrase) {
    box.hidden = false;
    box.dataset.phrase = bind.phrase;
    text.innerHTML = `等待财务私聊机器人（5 分钟内有效）：请让财务发送 <strong>${esc(bind.phrase)}</strong>`;
  } else {
    box.hidden = true;
    delete box.dataset.phrase;
    text.textContent = '';
  }
}

function markConfig(dirty = true, fieldName = '') {
  if (!dirty) {
    dirtyFields.clear();
  } else if (fieldName) {
    dirtyFields.add(fieldName);
  } else {
    for (const field of Object.values(CONFIG_FIELD_MAP)) dirtyFields.add(field);
  }
  const hasDirty = dirtyFields.size > 0;
  state.configDirty = hasDirty;
  $('config-flag').hidden = !hasDirty;
  $('fs-unsaved').hidden = !hasDirty;
  $('save-config').disabled = !hasDirty;
  renderConnectionActions(state.data);
}
async function saveConfig() {
  const body = {};
  if (typeof state.data?.configRevision === 'number') body.expectedConfigRevision = state.data.configRevision;
  const include = (field) => dirtyFields.size === 0 || dirtyFields.has(field);
  if (include('feishuDomain') && $('cfg-feishu-domain')) body.feishuDomain = $('cfg-feishu-domain').value;
  if (include('appId')) body.appId = $('cfg-app-id').value.trim();
  if (include('appSecret')) {
    const sec = $('cfg-app-secret').value.trim();
    if (sec) body.appSecret = sec;
  }
  if (include('bossOpenId')) body.bossOpenId = $('cfg-boss-id').value.trim();
  if (include('financeName')) body.financeName = $('cfg-finance-name').value.trim();
  if (include('financeOpenId')) body.financeOpenId = $('cfg-finance-openid').value.trim();
  await api('/api/config', { method: 'POST', body });
  $('cfg-app-secret').value = '';
  markConfig(false);
  await refreshState();
}
function renderFeishuPermissions(report) {
  const box = $('feishu-perms-box');
  if (!box) return;
  box.hidden = false;
  if (!report.ok) {
    box.innerHTML = `<p class="error-inline">${esc(report.error || '权限体检失败')}</p>`;
    return;
  }
  const s = report.summary || { total: 0, granted: 0, missingRequired: 0, missingTotal: 0 };
  const levelLabel = { required: '必需', recommended: '推荐', optional: '可选' };
  const headText = s.missingTotal === 0
    ? `全部 ${s.total} 项飞书权限均已开通`
    : `已开通 ${s.granted}/${s.total} 项${s.missingRequired > 0 ? `（缺少 ${s.missingRequired} 项核心必需权限）` : ''}`;
  const batchLink = report.batchApplyUrl
    ? `<a class="btn primary" href="${esc(report.batchApplyUrl)}" target="_blank" rel="noopener noreferrer">一键申请缺失权限 ↗</a>`
    : '';
  const rows = (report.items || []).map(item => `
    <div class="feishu-perm-row">
      <div class="feishu-perm-main">
        <div class="feishu-perm-title">
          <span class="chip ${item.granted ? 'green' : item.level === 'required' ? 'red' : 'amber'}">${item.granted ? '已开通' : '未开通'}</span>
          <b>${esc(item.label)}</b>
          <span class="chip">${esc(levelLabel[item.level] || item.level)}</span>
        </div>
        <p class="feishu-perm-desc">${esc(item.detail)}（<code>${esc(item.scopeHint || item.scopes[0])}</code>）</p>
      </div>
      ${item.granted || !item.applyUrl ? '' : `<a class="btn" href="${esc(item.applyUrl)}" target="_blank" rel="noopener noreferrer">去开通 ↗</a>`}
    </div>`).join('');
  const writeItem = (report.items || []).find(i => i.id === 'docx_write');
  const mcpTip = writeItem?.granted
    ? '<p class="field-hint">文档读写权限已就绪，可前往「设置 → 技能」开启预装的「飞书云文档 MCP」插件。</p>'
    : '<p class="field-hint">提示：如需让 AI 生成或写入飞书文档，请先开通「飞书云文档新建与写入」与「云空间管理与文档自动分享」，再前往「设置 → 技能」开启「飞书云文档 MCP」插件。</p>';
  box.innerHTML = `<div class="feishu-perms-head"><strong>${esc(headText)}</strong>${batchLink}</div>${rows}${mcpTip}`;
}

function bindSettings() {
  bindRuntime();
  for (const id of ['weixin', 'feishu']) {
    on('expand-' + id, () => {
      const opening = $('view-' + id).hidden;
      expandChannel(opening ? id : '');
    });
  }
  on('switch-weixin', () => {
    expandChannel('weixin');
    if ($('switch-weixin').getAttribute('aria-checked') === 'true') $('wx-stop').click();
    else if (!$('wx-login').hidden && !$('wx-login').disabled) $('wx-login').click();
    else $('wx-engine').focus();
  });
  on('switch-feishu', () => {
    if (!state.data || state.configBusy) return;
    if ($('switch-feishu').getAttribute('aria-checked') === 'true') {
      $('btn-feishu-stop').click();
      return;
    }
    expandChannel('feishu');
    const cfg = state.data.config;
    if (!state.configDirty && cfg.appId && cfg.hasAppSecret && cfg.bossOpenId) $('btn-save-connect').click();
    else if (!cfg.appId && $('btn-feishu-qr-start')) $('btn-feishu-qr-start').focus();
    else {
      if ($('feishu-manual-details')) $('feishu-manual-details').open = true;
      if (!$('cfg-app-id').value.trim()) $('cfg-app-id').focus();
      else if (!cfg.hasAppSecret && !$('cfg-app-secret').value.trim()) $('cfg-app-secret').focus();
      else if (!$('cfg-boss-id').value.trim()) $('cfg-boss-id').focus();
      else $('btn-save-connect').focus();
    }
  });
  for (const [id, field] of Object.entries(CONFIG_FIELD_MAP)) {
    if ($(id)) on(id, () => markConfig(true, field), id === 'cfg-feishu-domain' ? 'change' : 'input');
  }
  markConfig(false);
  const action = (id, fn) =>
    on(id, async () => {
      if (!state.data || state.configBusy) return;
      state.configBusy = true;
      const button = $(id);
      button.disabled = true;
      $('expand-feishu').closest('.channel-card').inert = true;
      try {
        await fn();
      } catch (e) {
        toast(e.message, 'error');
      } finally {
        $('expand-feishu').closest('.channel-card').inert = false;
        button.disabled = false;
        state.configBusy = false;
        markConfig(state.configDirty);
        renderSettings(state.data);
      }
    });
  action('save-config', async () => {
    await saveConfig();
    toast('设置已保存', 'success');
  });
  action('btn-save-connect', async () => {
    if (state.configDirty) await saveConfig();
    await api('/api/feishu/start', { method: 'POST' });
    await refreshState();
    toast('飞书已连接', 'success');
  });
  action('btn-feishu-stop', async () => {
    if (!await askConfirm('断开飞书连接？断开后将暂停接收员工汇报和同步决策卡。')) return;
    await api('/api/feishu/stop', { method: 'POST' });
    await refreshState();
    toast('已断开飞书连接');
  });
  action('btn-whoami', async () => {
    if (state.configDirty && !await askConfirm('将先保存当前设置，再切换到 ID 获取模式。继续吗？')) return;
    if (state.configDirty) await saveConfig();
    await api('/api/feishu/whoami', { method: 'POST' });
    $('whoami-hint').textContent = '正在等待你的飞书私聊消息。收到后会自动填入 ID，请核对并保存。';
    await refreshState();
  });
  action('btn-bind-finance', async () => {
    if (state.configDirty) await saveConfig();
    const result = await api('/api/feishu/bind-finance', { method: 'POST' });
    renderFinanceBind(result);
    $('finance-bind-hint').textContent = `已生成一次性口令「${result.phrase}」，发给财务在飞书私聊机器人即可自动填入 ID。`;
    await refreshState();
    toast(`已开启财务绑定，请让财务发送「${result.phrase}」`, 'success');
  });
  on('btn-copy-finance-phrase', async () => {
    const phrase = $('finance-bind-box')?.dataset.phrase;
    if (!phrase) return;
    try {
      await navigator.clipboard.writeText(phrase);
      toast(`已复制「${phrase}」，直接发给财务即可`, 'success');
    } catch {
      toast('复制失败，请手动选中口令复制', 'error');
    }
  });
  on('btn-cancel-finance-bind', (e) => {
    void busy(e.currentTarget, async () => {
      await api('/api/feishu/bind-finance/cancel', { method: 'POST' });
      renderFinanceBind(null);
      $('finance-bind-hint').textContent = '点击「获取财务 ID」生成一次性口令发给财务，财务私聊机器人后会自动填入 ID，核对后保存即可。';
      await refreshState();
    });
  });
  on('cfg-staff-engine', async (e) => {
    if (!state.data || state.staffEngineSaving) return;
    const select = e.target;
    const next = select.value;
    state.staffEngineSaving = true;
    select.disabled = true;
    try {
      await api('/api/config', { method: 'POST', body: { staffEngine: next } });
      await refreshState();
      toast(`员工私人秘书助手已更新`, 'success');
    } catch (err) {
      toast(err.message, 'error');
      if (state.data) renderSettings(state.data);
    } finally {
      select.disabled = false;
      state.staffEngineSaving = false;
    }
  }, 'change');
  on('cfg-staff-effort', async (e) => {
    if (!state.data || state.staffEffortSaving) return;
    const select = e.target;
    const next = select.value;
    state.staffEffortSaving = true;
    select.disabled = true;
    try {
      await api('/api/config', { method: 'POST', body: { staffEffort: next } });
      await refreshState();
      toast('思考深度已更新', 'success');
    } catch (err) {
      toast(err.message, 'error');
      if (state.data) renderSettings(state.data);
    } finally {
      select.disabled = false;
      state.staffEffortSaving = false;
    }
  }, 'change');
  on('cfg-secretary-prompt', () => {
    state.secretaryPromptDirty = true;
    if ($('secretary-prompt-error')) $('secretary-prompt-error').hidden = true;
  }, 'input');
  on('btn-save-secretary-prompt', (e) => {
    const prompt = $('cfg-secretary-prompt')?.value ?? '';
    const errEl = $('secretary-prompt-error');
    if (errEl) { errEl.hidden = true; errEl.textContent = ''; }
    void busy(e.currentTarget, async () => {
      try {
        const expectedRevision = state.data?.staffSecretaryPrompt?.revision || undefined;
        await api('/api/staff/secretary-prompt', {
          method: 'PUT',
          body: { prompt, ...(expectedRevision ? { expectedRevision } : {}) },
        });
        state.secretaryPromptDirty = false;
        await refreshState();
        toast('员工消息处理规则已保存', 'success');
      } catch (err) {
        if (errEl) {
          errEl.textContent = err.message || 'YAML 校验失败';
          errEl.hidden = false;
        }
        throw err;
      }
    });
  });
  on('btn-reset-secretary-prompt', async (e) => {
    if (!await askConfirm('恢复默认规则？', '你修改过的员工消息处理规则将被替换。', '恢复默认')) return;
    if ($('secretary-prompt-error')) $('secretary-prompt-error').hidden = true;
    void busy(e.currentTarget, async () => {
      await api('/api/staff/secretary-prompt', { method: 'PUT', body: { reset: true } });
      state.secretaryPromptDirty = false;
      await refreshState();
      toast('已恢复默认规则', 'success');
    });
  });
  on('cfg-feishu-engine', async (e) => {
    if (!state.data || state.feishuEngineSaving) return;
    const select = e.target;
    const next = select.value;
    state.feishuEngineSaving = true;
    select.disabled = true;
    try {
      await api('/api/config', { method: 'POST', body: { feishuEngine: next } });
      await refreshState();
      toast(`飞书回复助手已切换为 ${assistantNames[next]}，实时生效`, 'success');
    } catch (err) {
      toast(err.message, 'error');
      if (state.data) renderSettings(state.data);
    } finally {
      select.disabled = false;
      state.feishuEngineSaving = false;
    }
  }, 'change');
  action('btn-test-connection', async () => {
    if (state.configDirty) return toast('请先保存设置，再发送测试消息。', 'error');
    const assistant = assistantNames[state.data?.config?.feishuEngine || 'default'];
    const banner = $('test-result-banner');
    banner.className = 'test-result';
    banner.textContent = `正在检查 ${assistant} 并向飞书发送测试消息…`;
    try {
      const result = await api('/api/connection/test', { method: 'POST' });
      banner.className = 'test-result ' + (result.ok ? 'ok' : 'fail');
      banner.textContent = `飞书 · ${result.feishu.detail}\n${assistant} · ${result.codex.detail}`;
      await refreshState();
    } catch (e) {
      banner.textContent = e.message;
      banner.className = 'test-result fail';
    }
  });
  if ($('btn-feishu-qr-start')) {
    on('btn-feishu-qr-start', async () => {
      if (!state.data?.config) return toast('正在载入当前配置，请稍候片刻再试');
      const hasDirtyCreds = ['appId', 'appSecret', 'bossOpenId', 'feishuDomain'].some(f => dirtyFields.has(f));
      if (hasDirtyCreds) {
        const drop = await askConfirm('你有未保存的飞书手动配置草稿，开始扫码将放弃这些凭证草稿。继续吗？');
        if (!drop) return;
        for (const f of ['appId', 'appSecret', 'bossOpenId', 'feishuDomain']) dirtyFields.delete(f);
        markConfig(dirtyFields.size > 0);
      }
      const btn = $('btn-feishu-qr-start');
      await busy(btn, async () => {
        const res = await api('/api/feishu/setup/start', { method: 'POST' });
        if (state.data) {
          state.data.feishuSetup = res;
          renderFeishuQuickSetup(state.data);
        }
        if (res.status === 'error') {
          toast(res.error || '二维码生成失败，请重试', 'error');
        }
      });
    });
  }
  if ($('btn-feishu-qr-confirm')) {
    on('btn-feishu-qr-confirm', async (e) => {
      const btn = e.currentTarget;
      const sessionId = btn.dataset.sessionId || state.data?.feishuSetup?.sessionId || '';
      if (!sessionId) return;
      const setup = state.data?.feishuSetup || {};
      const detail = setup.replacesExistingBot
        ? `确认将扫码获得的应用（${setup.appId || '新机器人'}）及老板身份（${setup.bossOpenId || '待私聊确认'}）绑定为本机老板吗？这将替换现有机器人，并按新机器人隔离历史会话与财务绑定。`
        : `确认将扫码获得的应用（${setup.appId || '新机器人'}）及老板身份（${setup.bossOpenId || '待私聊确认'}）绑定为本机最高权限老板并立即连接吗？`;
      if (!await askConfirm('确认绑定本机老板身份', detail, '确认绑定并连接')) return;
      await busy(btn, async () => {
        const res = await api('/api/feishu/setup/confirm', { method: 'POST', body: { sessionId } });
        for (const f of ['appId', 'appSecret', 'bossOpenId', 'feishuDomain']) dirtyFields.delete(f);
        markConfig(dirtyFields.size > 0);
        if (state.data) {
          state.data.feishuSetup = res;
          renderFeishuQuickSetup(state.data);
        }
        await refreshState();
        toast(res.status === 'connected' ? '飞书机器人已绑定并连接成功' : (res.detail || '请按提示完成后续确认'), res.status === 'error' ? 'error' : 'success');
      });
    });
  }
  if ($('btn-feishu-qr-cancel')) {
    on('btn-feishu-qr-cancel', (e) => {
      void busy(e.currentTarget, async () => {
        const res = await api('/api/feishu/setup/cancel', { method: 'POST' });
        if (state.data) {
          state.data.feishuSetup = res;
          renderFeishuQuickSetup(state.data);
        }
        toast('已取消飞书扫码配置');
      });
    });
  }
  const renderPermPreset = () => {
    const textEl = $('feishu-perm-json-text');
    const tabsEl = $('feishu-perm-json-tabs');
    if (!textEl || !permJsonTemplates) return;
    const item = permJsonTemplates[activePermPreset] || permJsonTemplates.docs || permJsonTemplates.core;
    textEl.value = item?.json || '';
    tabsEl?.querySelectorAll('[data-perm-preset]').forEach(btn => {
      btn.setAttribute('aria-pressed', String(btn.dataset.permPreset === activePermPreset));
    });
  };
  if ($('feishu-perm-json-tabs')) {
    on('feishu-perm-json-tabs', e => {
      const btn = e.target.closest('[data-perm-preset]');
      if (!btn) return;
      activePermPreset = btn.dataset.permPreset;
      renderPermPreset();
    });
  }
  if ($('btn-close-perm-json')) {
    on('btn-close-perm-json', () => { if ($('feishu-perm-json-box')) $('feishu-perm-json-box').hidden = true; });
  }
  if ($('btn-copy-perm-json-now')) {
    on('btn-copy-perm-json-now', async () => {
      const text = $('feishu-perm-json-text')?.value || '';
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        toast('已复制当前权限 JSON 模板', 'success');
      } catch {
        $('feishu-perm-json-text')?.select();
        toast('已为你选中全文，请按 Ctrl+C 复制');
      }
    });
  }
  if ($('btn-feishu-perm-json')) {
    on('btn-feishu-perm-json', (e) => {
      void busy(e.currentTarget, async () => {
        const res = await api('/api/feishu/permissions/template');
        permJsonTemplates = res?.templates || { docs: { json: res?.json || '' } };
        if ($('feishu-perm-json-box')) $('feishu-perm-json-box').hidden = false;
        renderPermPreset();
        const text = $('feishu-perm-json-text')?.value || res?.json || '';
        if (!text) throw Error('未能读取权限模板');
        try {
          await navigator.clipboard.writeText(text);
          toast('已复制推荐权限 JSON 模板，下方也可切换「基础通信 / 审批增强」查看复制', 'success');
        } catch {
          $('feishu-perm-json-text')?.select();
          toast('剪贴板受限，已在下方展开并选中 JSON，请按 Ctrl+C 复制');
        }
      });
    });
  }
  action('btn-feishu-perms', async () => {
    if (state.configDirty) return toast('请先保存飞书配置，再进行权限体检。', 'error');
    const box = $('feishu-perms-box');
    box.hidden = false;
    box.innerHTML = '<p class="meta">正在查询飞书开放平台应用授权…</p>';
    const report = await api('/api/feishu/permissions', { method: 'POST', timeoutMs: 22000 });
    lastPermsAppId = state.data?.config?.appId || '';
    renderFeishuPermissions(report);
  });

  async function saveCodexPatch(patch, message) {
    if (state.codexSaving) return;
    state.codexSaving = true;
    const body = $('codex-settings').querySelector('.codex-settings-list');
    body.inert = true;
    try {
      await api('/api/config', { method: 'POST', body: patch });
      await refreshState();
      toast(message || '已同步生效（飞书与桌面实时生效）', 'success');
    } catch (e) {
      toast(e.message, 'error');
      if (state.data) renderCodexSettings(state.data);
    } finally {
      body.inert = false;
      state.codexSaving = false;
    }
  }
  on('agent-detail-back', () => openAgentDetail(''));
  on('agent-refresh-models', () => { if (state.activeAgent) void loadAgentModels(state.activeAgent, true); });
  const buddyModal = $('buddy-modal');
  const engineSaveQueues = new Map();
  const saveEngineConfig = (engine, patch, successMsg, closeModal = false) => {
    const prev = engineSaveQueues.get(engine) || Promise.resolve();
    const task = prev.catch(() => {}).then(async () => {
      await api('/api/config', { method: 'POST', body: patch });
      if (closeModal) buddyModal.close();
      delete modelCache[engine];
      modelHydrated.delete(engine);
      writeLocalCache(MODEL_STORAGE_KEY, modelCache);
      delete checks[engine];
      writeLocalCache(CHECK_STORAGE_KEY, checks);
      if (state.activeAgent === engine) state.modelHostEngine = '';
      await refreshState();
      await testAgent(engine, false, false, false);
      if (state.activeAgent === engine) void loadAgentModels(engine, true);
      if (successMsg) toast(successMsg, 'success');
    });
    const settled = task.catch(() => {}).finally(() => {
      if (engineSaveQueues.get(engine) === settled) engineSaveQueues.delete(engine);
    });
    engineSaveQueues.set(engine, settled);
    return task;
  };
  const saveBuddyKey = (workbuddyKey, fromModal = false) =>
    saveEngineConfig('workbuddy', { workbuddyKey }, workbuddyKey ? 'WorkBuddy 密钥已保存' : '本机密钥已清除', fromModal);
  on('buddy-close', () => buddyModal.close());
  on('buddy-modal', () => $('buddy-form').reset(), 'close');
  on('buddy-form', e => {
    e.preventDefault();
    const key = $('buddy-key').value.trim();
    if (!key) return toast('请输入密钥', 'error');
    void busy(e.submitter, () => saveBuddyKey(key, true));
  }, 'submit');
  on('buddy-clear', async e => {
    if (await askConfirm('清除 Kairo 保存的 WorkBuddy 密钥？')) void busy(e.target, () => saveBuddyKey('', true));
  });
  on('agent-wb-form', e => {
    e.preventDefault();
    const key = $('agent-wb-key').value.trim();
    if (!key) return toast('请输入密钥', 'error');
    void busy(e.submitter, async () => {
      await saveBuddyKey(key, false);
      $('agent-wb-key').value = '';
    });
  }, 'submit');
  on('agent-wb-clear', async e => {
    if (await askConfirm('清除 Kairo 保存的 WorkBuddy 密钥？')) {
      void busy(e.target, async () => {
        await saveBuddyKey('', false);
        $('agent-wb-key').value = '';
      });
    }
  });
  on('wb-auth-picker', e => {
    const btn = e.target.closest('[data-wb-auth]');
    if (!btn) return;
    const mode = btn.dataset.wbAuth;
    if (mode === (state.data?.config?.workbuddyAuthMode || 'auto')) return;
    const label = { auto: '自动模式', cli: 'CLI 账号模式', apikey: 'API Key 模式' }[mode];
    void busy(btn, () => saveEngineConfig('workbuddy', { workbuddyAuthMode: mode }, `WorkBuddy 已切换为「${label}」`));
  });
  on('agent-dsh-form', e => {
    e.preventDefault();
    const key = $('agent-dsh-key').value.trim();
    if (!key) return toast('请输入 DeepSeek API Key', 'error');
    void busy(e.submitter, async () => {
      await saveEngineConfig('dsh', { dshKey: key }, 'DeepSeek API Key 已保存');
      $('agent-dsh-key').value = '';
    });
  }, 'submit');
  on('agent-dsh-clear', async e => {
    if (await askConfirm('清除 Kairo 保存的 DeepSeek API Key？')) {
      void busy(e.target, async () => {
        await saveEngineConfig('dsh', { dshKey: '' }, 'DeepSeek API Key 已清除');
        $('agent-dsh-key').value = '';
      });
    }
  });
  on('dsh-auth-picker', e => {
    const btn = e.target.closest('[data-dsh-auth]');
    if (!btn) return;
    const mode = btn.dataset.dshAuth;
    if (mode === (state.data?.config?.dshAuthMode || 'auto')) return;
    const label = { auto: '自动模式', account: 'Harness 账号模式', apikey: 'API Key 模式' }[mode];
    void busy(btn, () => saveEngineConfig('dsh', { dshAuthMode: mode }, `DeepSeek Harness 已切换为「${label}」`));
  });
  const handleConnectCardClick = async e => {
    const copyBtn = e.target.closest('[data-copy-cmd]');
    if (copyBtn) {
      const cmd = copyBtn.dataset.copyCmd;
      try {
        await navigator.clipboard.writeText(cmd);
        toast('命令已复制，可在终端直接粘贴运行', 'success');
      } catch {
        toast('复制失败，请手动选中复制', 'error');
      }
      return;
    }
    const redetect = e.target.closest('[data-redetect]')?.dataset.redetect;
    if (redetect) {
      return void busy(e.target.closest('[data-redetect]'), async () => {
        await testAgent(redetect, true, false, false);
        void loadAgentModels(redetect, true);
      });
    }
    const wbLogin = e.target.closest('[data-wb-login]');
    if (wbLogin) {
      const mode = wbLogin.dataset.wbLogin;
      const msg = mode === 'install_and_login'
        ? '将打开一个新的终端窗口运行 npm install -g @tencent-ai/codebuddy-code 并启动网页登录，过程完全可见。继续吗？'
        : '将打开终端窗口启动 WorkBuddy CLI 网页授权登录，完成后回这里点「验证回复」。继续吗？';
      if (!await askConfirm(msg)) return;
      return void busy(wbLogin, () => launchAgentLogin('workbuddy', mode));
    }
    const dshLogin = e.target.closest('[data-dsh-login]');
    if (dshLogin) {
      const mode = dshLogin.dataset.dshLogin;
      const msg = mode === 'install_and_login'
        ? '将打开一个新的终端窗口运行 npm install -g @deepseek-ai/dsh 并启动本地 dsh web 登录台，过程完全可见。继续吗？'
        : '将打开终端窗口启动 DeepSeek Harness 本地 Web 控制台（dsh web），登录后回这里点「验证回复」。继续吗？';
      if (!await askConfirm(msg)) return;
      return void busy(dshLogin, () => launchAgentLogin('dsh', mode));
    }
    const testKey = e.target.closest('button[data-test]')?.dataset.test;
    if (testKey) {
      const label = testKey === 'workbuddy' ? 'WorkBuddy' : 'DeepSeek Harness';
      if ((testKey === 'workbuddy' || testKey === 'dsh') && !await askConfirm(`向 ${label} 发送一句「请只回复 OK」验证连接，可能消耗少量额度。继续吗？`)) return;
      return void testAgent(testKey, true, false, true);
    }
  };
  on('agent-connect-card', handleConnectCardClick);
  const handleAgentAction = async e => {
    const cfg = e.target.closest('button[data-agent-config]')?.dataset.agentConfig;
    if (cfg) return openAgentDetail(cfg);
    if (e.target.closest('[data-test="workbuddy"]') && !await askConfirm('向 WorkBuddy 发送一句「请只回复 OK」验证连接，可能消耗少量额度。继续吗？')) return;
    if (e.target.closest('[data-test="dsh"]') && !await askConfirm('向 DeepSeek Harness 发送一句「请只回复 OK」验证连接，可能消耗少量额度。继续吗？')) return;
    if (e.target.closest('[data-login="agy"]')) return void testAgent('agy', true, true);
    const wbRowLogin = e.target.closest('[data-login="workbuddy"]');
    if (wbRowLogin) {
      if (!await askConfirm('将打开终端窗口启动 WorkBuddy CLI 网页授权登录，完成后请点「验证回复」。继续吗？')) return;
      return void busy(wbRowLogin, () => launchAgentLogin('workbuddy', 'login'));
    }
    const dshRowLogin = e.target.closest('[data-login="dsh"]');
    if (dshRowLogin) {
      if (!await askConfirm('将打开终端窗口启动 DeepSeek Harness 本地登录台（dsh web），完成后请点「验证回复」。继续吗？')) return;
      return void busy(dshRowLogin, () => launchAgentLogin('dsh', 'web_login'));
    }
    const key = e.target.closest('button[data-test]')?.dataset.test;
    if (key) void testAgent(key, true);
  };
  on('agent-list', handleAgentAction);
  on('agent-detail-actions', handleAgentAction);
  on('codex-sandbox-picker', (e) => {
    const btn = e.target.closest('[data-codex-access]');
    if (!btn) return;
    const mode = btn.dataset.codexAccess;
    if (mode === (state.data?.config?.codexAccess || 'read')) return;
    void saveCodexPatch({ codexAccess: mode }, `已切换为「${accessMeta[mode][0]}」，飞书与桌面实时生效`);
  });
  on(
    'codex-user-config-toggle',
    (e) =>
      void saveCodexPatch(
        { codexUseUserConfig: e.target.checked },
        e.target.checked ? '已开启本机 Codex 全局配置' : '已关闭本机 Codex 全局配置',
      ),
    'change',
  );
  on('btn-save-codex-cwd', () =>
    void saveCodexPatch({ codexCwd: $('codex-cwd-input').value.trim() }, '默认工作目录已实时同步'),
  );
  on(
    'codex-cwd-input',
    (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        $('btn-save-codex-cwd').click();
      }
    },
    'keydown',
  );
}

export { renderSettings, markConfig, renderFinanceBind, bindSettings }
