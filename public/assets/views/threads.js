import { assistantNames, $, state, input, esc, replace, icon, api, toast, on } from './shared.js'
import { showEngine, fitInput, stopWaiting, focusChat, toggleFind } from './chat.js'
import { checks, renderAgents } from './agents.js'
import { navigate } from './navigation.js'
import { schedules } from './schedules.js'
import { refreshState } from './updates.js'

const threads = (() => {
  const names = assistantNames;
  const el = $('view-cockpit');
  const options = $('assistant-options');
  const drafts = new Map();
  let owner, selected = '', list = [], local = '', defaultEngine = 'default', visiting = false, ready = false;
  const key = () => 'kairo.conversation.' + owner;
  const isWechat = () => list.some(t => t.id === selected && t.channel === 'weixin');
  const engine = () => selected === 'legacy' ? defaultEngine : selected ? list.find(t => t.id === selected)?.engine : local;
  function remember(id) {
    selected = id;
    try { localStorage.setItem(key(), id); } catch {}
  }
  function draw() {
    if (state.data?.config) defaultEngine = state.data.config.feishuEngine || 'default';
    const fresh = !selected && !state.noteId;
    el.classList.toggle('new-chat', fresh);
    $('conversation-start').hidden = !fresh;
    $('find').hidden = fresh;
    $('current-assistant').hidden = fresh;
    const wx = isWechat();
    const legacy = selected === 'legacy';
    $('current-assistant').textContent = (wx ? '微信 · ' : legacy ? '飞书 · ' : '') + (names[engine()] || '');
    input.dataset.channel = wx ? 'weixin' : '';
    if (!state.noteId) input.placeholder = wx ? '在电脑上继续提问…' : '问 Kairo，输入 / 查看命令…';
    $('chat-domain').closest('label').hidden = $('prompts').hidden = wx;
    showEngine();
    $('current-assistant').title = legacy ? '飞书当前使用的助手，可在「设置 → 远程连接 → 飞书」切换' : '此会话的助手已固定，换助手请新建会话';
    if (state.view === 'cockpit') $('nav').querySelector('[data-view="cockpit"]')?.removeAttribute('aria-current');
    $('chat-input').dataset.assistant = engine() || '';
    $('assistant-options').querySelectorAll('button').forEach(btn => {
      btn.setAttribute('aria-pressed', String(btn.dataset.assistant === local));
      btn.disabled = state.sending;
    });
    const rows = list.map(item => '<button data-thread="' + esc(item.id) + '" title="' + esc(item.title) +
      '" ' + (item.id === selected ? 'aria-current="true"' : '') + '>' +
      (item.channel === 'weixin' ? '<b class="wx-source">微信</b>' : '') + '<span>' + esc(item.title) + '</span><small>' +
      (names[item.engine]) + '</small></button>').join('');
    const legacyBadge = names[defaultEngine];
    replace('thread-list', rows + '<button data-thread="legacy" title="飞书与历史对话 · ' + legacyBadge + '" ' +
      (selected === 'legacy' && state.view === 'cockpit' ? 'aria-current="true"' : '') + '>' +
      icon('chat') + '<span>飞书与历史对话</span><small>' + legacyBadge + '</small></button>');
    if (state.view === 'cockpit') {
      $('page-title').textContent = fresh ? '新建会话' : selected === 'legacy' ? '飞书与历史对话' : list.find(t => t.id === selected)?.title || '对话';
    }
  }
  function choices() {
    if (!ready || selected) return;
    const order = Object.keys(names);
    const available = order.filter(k => checks[k]?.status === 'ok');
    const scanning = order.some(k => !checks[k] || checks[k].status === 'pending');
    if (!available.includes(local)) local = '';
    if (!local) {
      const first = order.find(k => !checks[k] || ['pending','ok'].includes(checks[k].status));
      if (checks[first]?.status === 'ok') local = first;
    }
    const markOf = k => k === 'default' ? '&gt;_' : k === 'workbuddy' ? 'W' : k === 'dsh' ? 'D' : 'Λ';
    const optionsHtml = order.map(k => {
      const info = checks[k];
      if (info?.status === 'ok') {
        return '<button type="button" data-assistant="' + k + '" aria-pressed="' + (local === k) + '">' +
          '<span class="assistant-mark ' + k + '" aria-hidden="true">' + markOf(k) + '</span>' + names[k] + '</button>';
      }
      const pending = !info || info.status === 'pending';
      const tag = pending ? '检测中' : info.account === 'signedOut' ? '待登录' : info.account === 'installed' ? '待验证' : '去连接';
      const title = pending
        ? '正在检测 ' + names[k] + ' 状态…'
        : names[k] + ' 尚未就绪，点击前往安装、登录或配置';
      return '<button type="button" class="assistant-setup" data-agent-setup="' + k + '" title="' + esc(title) + '">' +
        '<span class="assistant-mark ' + k + '" aria-hidden="true">' + markOf(k) + '</span>' + names[k] +
        '<small class="assistant-setup-tag">' + tag + '</small></button>';
    }).join('');
    replace('assistant-options', optionsHtml);
    $('assistant-help').textContent = local ? '发送后助手将固定。要换助手，请新建会话。'
      : scanning ? '正在查找已就绪的助手…' : '暂未检测到可用助手，点击上方任一助手即可前往一键连接。';
    draw();
    fitInput();
  }
  async function hydrate(data, version) {
    defaultEngine = data.config?.feishuEngine || 'default';
    const identity = data.config.bossOpenId || 'local';
    const index = await api('/api/conversations');
    if (version !== state.revision) return;
    list = index.conversations;
    if (owner !== identity) {
      if (owner !== undefined) { drafts.clear(); input.value = ''; stopWaiting(); }
      owner = identity;
      selected = '';
      try { selected = localStorage.getItem(key()) || ''; } catch {}
    }
    if (selected && selected !== 'legacy' && !list.some(t => t.id === selected)) remember('');
    const id = selected;
    if (id === 'legacy') data.messages = index.legacy;
    else if (id) {
      const details = await api('/api/conversations/' + encodeURIComponent(id));
      if (version !== state.revision || selected !== id) return;
      Object.assign(data, {messages:details.messages,grill:details.grill,thinking:details.thinking});
    } else Object.assign(data, {messages:[],grill:null,thinking:null});
    ready = true;
    if (!id && !checks.default) renderAgents();
    choices();
  }
  async function visit(id) {
    if (state.sending || visiting || state.noteId) return toast('请先完成当前发送或补充。');
    if (id === selected) { navigate('cockpit'); focusChat(); return; }
    if (schedules.hasDraft()) return toast('请先恢复定时任务创建前的草稿。');
    visiting = true;
    drafts.set(selected, { value: input.value, domain: $('chat-domain').value });
    const draft = drafts.get(id);
    input.value = draft?.value || '';
    $('chat-domain').value = draft?.domain || 'auto';
    stopWaiting();
    if (!$('search-row').hidden) toggleFind(false);
    state.bottom = true;
    remember(id);
    if (!id) local = '';
    input.readOnly = true;
    await refreshState();
    visiting = false;
    input.readOnly = false;
    navigate('cockpit');
    showEngine();
    focusChat();
  }
  async function send(text,domain) {
    if (/^\/(?:agy|workbuddy|dsh|deepseek|codex|wsl)(?:\s|$)/i.test(text)) throw Error('请在「新建会话」选择助手，正文里无需输入助手名称。');
    if (selected === 'legacy') return api('/api/chat',{method:'POST',body:{text,domain}});
    if (!engine()) throw Error('请先选择可用助手。');
    const first = !selected;
    const result = await api(first ? '/api/conversations' : '/api/conversations/' + selected + '/chat', {
      method:'POST', body:first ? {text,domain,engine:local} : { text,domain }
    });
    drafts.delete(selected);
    if (first) {
      remember(result.id);
      ++state.revision;
    }
    return result;
  }
  on('new-conversation', () => visit(''));
  on('thread-list', e => {
    const row = e.target.closest('[data-thread]');
    if (row) void visit(row.dataset.thread);
  });
  on('assistant-options',e=>{
    const setupBtn = e.target.closest('[data-agent-setup]');
    if (setupBtn) return navigate('agents', true, setupBtn.dataset.agentSetup);
    if (e.target.closest('[data-buddy-setup]')) return $('buddy-modal').showModal();
    const button = e.target.closest('button[data-assistant]');
    if (!button || selected || state.sending) return;
    local = button.dataset.assistant;
    choices();
    showEngine();
    focusChat();
  });
  return { hydrate, draw, choices, send, visit, engine, isWechat, currentId: () => selected, canSend:()=> !visiting && !!engine(), legacy:()=>selected==='legacy' };
})();

export { threads }
