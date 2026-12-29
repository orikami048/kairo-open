import { esc, stamp, $, replace, state, icon, engines, api, blank, on, input, toast, tabs, search, rich, busy } from './shared.js'
import { renderAll, refreshState } from './updates.js'
import { navigate } from './navigation.js'
import { toggleFind, showEngine, focusChat } from './chat.js'

const memory = { view: 'rules', subject: '', domain: '', offset: 0, version: 0 };
const memoryLabels = [['rules', '长期规则'], ['automations', '自动规则'], ['subjects', '业务档案'], ['sessions','会话交接'], ['history','历史消息']];
const dateTime = (raw) => esc(new Date(raw).toLocaleDateString('sv-SE') + ' ' + stamp(raw, true));
function setMemory(view, subject = '', domain = '', q = '') {
  Object.assign(memory, { view, subject, domain, offset: 0 });
  $('memory-query').value = q;
  $('view-tags').scrollTop = 0;
  replace('memory-rows', '');
  $('memory-pages').hidden = true;
  if (state.view === 'tags') renderAll();
  else navigate('tags');
}
function memoryRow(r, data, index) {
  if (memory.view === 'history') {
    const role = { boss: '你', assistant: 'Kairo', system: '系统' }[r.sender];
    return `<article class="card"><div class="row"><b>${esc(role)}</b><span class="meta">${r.channel === 'web' ? '网页' : '飞书'} · ${esc(r.domain || '对话')}${r.legacy ? ' · 升级前' : ''}</span><time>${dateTime(r.created)}</time></div><div class="plain">${esc(r.text)}</div>
      <div class="actions"><button class="link" data-quote="${index}">${icon('reply')}引用到对话</button></div></article>`;
  }
  if (memory.view === 'sessions') {
    const full = r.turns >= data.turnLimit || r.usage >= data.inputLimit;
    const line = r.engine !== 'default' ? '单轮调用' : `本段 ${r.turns} / ${data.turnLimit} 轮`;
    return `<details class="card handover"><summary>
      <span class="row"><span class="chip purple">${esc(r.domain)}</span><b>${esc(r.subjects.join(' · ') || r.issue)}</b>
      <span class="meta">${esc(engines[r.engine] || '历史执行器')}</span><time>${dateTime(r.updated)}</time></span>
      <span class="row meta">${line} · 已交接 ${r.switches} 次${r.reason ? ' · ' + esc(r.reason) : ''}
        ${full ? '<span class="chip amber">下轮自动交接</span>' : ''}</span>
      <span class="link">查看 ${r.summary.length} 条摘录</span></summary>
      ${r.summary.map((m) => `<div class="memory-line"><time>${dateTime(m.time)}</time><p>${esc(m.text)}</p><span class="meta">AI 回复 · ${esc(m.note)}</span></div>`).join('')}</details>`;
  }
  if (memory.subject) {
    const status = { verified:'已交证据', unverified_claim:'待核实', in_progress:'进行中', blocked:'有卡点' };
    return `<article class="card"><div class="row"><span class="chip purple">${esc(r.kind)}</span><strong>${esc(r.issue)}</strong>
      <time>${dateTime(r.created)}</time></div><div class="plain">${esc(r.question)}</div>
      <p class="meta">${esc(r.kind === '汇报' ? status[r.reply] || r.reply : 'AI 回复 · ' + r.reply)}</p></article>`;
  }
  const [type, ...name] = r.subject.split(':');
  return `<article class="card subject"><div class="row"><span class="chip purple">${esc(type)}</span><strong>${esc(name.join(':'))}</strong>
    <span class="meta">${esc(r.domain)}</span><time>${dateTime(r.created)}</time></div>
    <p class="plain">${esc(r.question)}</p><div class="actions"><button class="link" data-subject="${esc(r.subject)}" data-domain="${esc(r.domain)}">查看 ${r.total} 条记录 ${icon('right')}</button>
    <button class="quiet" data-follow="${esc(r.subject)}" data-domain="${esc(r.domain)}">${icon('chat')}继续讨论</button></div></article>`;
}
async function loadMemory() {
  const version = ++memory.version;
  const { view, subject, domain, offset } = memory;
  const q = $('memory-query').value.trim();
  $('memory-query').placeholder = subject ? '在记录中查找' :
    { subjects: '搜索客户、项目或员工', sessions: '搜索会话摘录', history: '搜索全部历史消息' }[view];
  $('subject-back').hidden = !subject;
  $('subject-heading').textContent = subject ? domain + ' · ' + subject : '';
  $('memory-hint').textContent = subject ? '' : {
    subjects: '按客户、项目和员工整理讨论与汇报。可在消息里写「【项目:北斗】」。',
    sessions: '自动摘录关键原话和近期回复。换会话或切换执行器时随问题带入。',
    history: '查找聊天原文。升级前的消息可手动引用，发送前可以编辑。',
  }[view];
  try {
    const data = await api('/api/memory?' + new URLSearchParams({ view, q, offset, subject, domain }));
    if (version !== memory.version) return;
    const empty = q ? '没有匹配的记录' :
      { subjects: '还没有业务档案', sessions: '还没有会话摘录', history: '暂无历史消息' }[view];
    memory.rows = data.rows;
    replace('memory-rows', data.rows.map((r,i) => memoryRow(r, data, i)).join('') ||
      blank(q ? 'search' : 'layers', empty, q ? '试试更短的关键词。' : view === 'subjects' ?
        '例如在对话里说「小王负责跟进 A 客户」，完成讨论后会自动建档。' : '完成讨论后可以在这里查看。'));
    $('memory-pages').hidden = !data.more && !offset;
    $('memory-prev').disabled = !offset;
    $('memory-next').disabled = !data.more;
    $('memory-page').textContent = '第 ' + (offset / 20 + 1) + ' 页';
  } catch (e) {
    if (version === memory.version) replace('memory-rows', blank('warn', e.message));
  }
}
function bindMemory() {
  on('memory-tabs', (e) => {
    const button = e.target.closest('[data-filter]');
    if (button) setMemory(button.dataset.filter);
  });
  on('subject-back', () => setMemory('subjects'));
  on('archive-search', () => {
    const q = $('search-chat').value.trim();
    toggleFind(false);
    setMemory('history', '', '', q);
  });
  let timer;
  on('memory-query', () => {
    clearTimeout(timer);
    memory.version++;
    memory.offset = 0;
    timer = setTimeout(() => {
      if (memory.view === 'automations' && state.data) renderAutomations(state.data);
      else if (memory.view !== 'rules') void loadMemory();
    }, 180);
  }, 'input');
  for (const [id, diff] of [['memory-prev', -20], ['memory-next', 20]]) {
    on(id, () => {
      memory.offset = Math.max(0, memory.offset + diff);
      $('view-tags').scrollTop = 0;
      void loadMemory();
    });
  }
  on('memory-rows', (e) => {
    const button = e.target.closest('button');
    if (!button) return;
    const { subject, domain, follow, quote } = button.dataset;
    if (quote !== undefined) {
      const entry = memory.rows?.[Number(quote)];
      if (!entry || state.sending || state.noteId || input.value.trim()) return toast('请先处理当前对话里未发送的内容。');
      navigate('cockpit');
      $('chat-domain').value = entry.domain || 'auto';
      showEngine();
      const role = { boss: '老板', assistant: 'AI', system: '系统' }[entry.sender];
      input.value = '参考历史消息（' + role + '，' + dateTime(entry.created) + '）\n「' + entry.text + '」\n我的问题是';
      focusChat();
    }
    if (subject) setMemory('subjects', subject, domain);
    if (follow) {
      if (state.sending || input.value.trim() || state.noteId) return toast('请先处理当前对话里未发送的内容。');
      navigate('cockpit');
      $('chat-domain').value = domain;
      input.value = '【' + follow + '】';
      focusChat();
    }
  });
}
function renderAutomations(d) {
  memory.version++;
  const items = Array.isArray(d.automations) ? d.automations : [];
  const q = $('memory-query').value.trim().toLowerCase();
  $('memory-query').placeholder = '搜索自动规则、场景或回复话术';
  $('subject-back').hidden = true;
  $('subject-heading').textContent = '';
  $('memory-pages').hidden = true;
  const autoHits = items.reduce((sum, a) => sum + (a.autoCount || 0), 0);
  $('memory-hint').textContent = `员工同类常规请示一致拍板 3 次后将提示开启自动处理，自动代办后会主动发消息告知你处理结果（资金、签约等高敏事项永不自动）。累计自动代办 ${autoHits} 次。`;
  const filtered = items.filter((a) => !q || [a.domain, a.scenario, a.actionLabel, a.replyTemplate].join(' ').toLowerCase().includes(q));
  const badge = (a) => ({
    auto: ['green', '自动代办中'],
    offered: ['amber', `待确认开启 (${a.hitCount}/3)`],
    learning: ['blue', `学习中 (${a.hitCount}/3)`],
    paused: ['', '已暂停'],
    declined: ['', '每次人工拍板'],
  })[a.status] || ['', a.status];
  replace(
    'memory-rows',
    filtered.map((a) => {
      const [tone, label] = badge(a);
      const toggleBtn = a.status === 'auto'
        ? `<button class="btn" data-auto-toggle="${esc(a.id)}" data-auto-status="paused">暂停自动</button>`
        : `<button class="btn primary" data-auto-toggle="${esc(a.id)}" data-auto-status="auto">开启自动</button>`;
      return `<article class="card">
        <div class="row"><span class="chip purple">${esc(a.domain)}</span><strong>${esc(a.scenario)}</strong>
          <span class="chip ${tone}">${label}</span><time>${dateTime(a.updatedAt)}</time></div>
        <div class="plain">${esc(a.replyTemplate)}</div>
        <p class="meta">一致选择 ${a.hitCount} 次 · 已自动代办 ${a.autoCount} 次${a.lastSample ? ' · 最近请示：' + esc(a.lastSample.slice(0, 60)) : ''}</p>
        <div class="actions">${toggleBtn}<button class="quiet danger" data-auto-del="${esc(a.id)}">删除</button></div>
      </article>`;
    }).join('') || blank('spark', q ? '没有匹配的自动规则' : '还没有学到的自动规则',
      q ? '换个关键词试试。' : '员工通过飞书发请示并由你拍板后，这里会自动累计你的偏好；同类满 3 次即可一键开启自动代办。'),
  );
}
function renderTags(d) {
  tabs('memory-tabs', memoryLabels, memory.view);
  const rules = memory.view === 'rules';
  $('btn-new-tag').hidden = $('tag-tools').hidden = $('tags-grid').hidden = !rules;
  $('memory-extra').hidden = rules;
  if (memory.view === 'automations') return renderAutomations(d);
  if (!rules) return void loadMemory();
  memory.version++;
  const domains = Array.isArray(d.domains) ? d.domains : [];
  if (state.tagFilter !== '全部' && state.tagFilter !== '全局' && !domains.includes(state.tagFilter)) {
    state.tagFilter = '全部';
  }
  tabs(
    'tag-domain-filters',
    ['全部', '全局', ...domains].map((v) => [v, v]),
    state.tagFilter,
  );
  const list = d.tags.filter(
    (t) =>
      (state.tagFilter === '全部' || t.domain === state.tagFilter) &&
      search('tag-query', t.content, t.domain, t.issueType),
  );
  replace(
    'tags-grid',
    list
      .map(
        (t) => `<article class="card tag ${t.active ? '' : 'muted'}">
    <div class="row"><span class="chip purple">${esc(t.domain)}</span><b>${esc(t.issueType)}</b>
      <span class="tag-status ${t.active ? 'green' : ''}">${t.active ? '长期生效' : '已停用'}</span></div>
    <div class="plain rich">${rich(t.content)}</div>
    <footer class="row"><span class="meta">创建于 ${new Date(t.createdAt).toLocaleDateString('sv-SE')} · 自动长期记忆</span>
      <button class="quiet" data-edit-tag="${esc(t.id)}">编辑</button><button class="quiet danger" data-del-tag="${esc(t.id)}">删除</button></footer>
    </article>`,
      )
      .join('') ||
      ($('tag-query').value
        ? blank('search', '没有匹配的规则', '', '<button class="btn" data-reset="tag">清除筛选</button>')
        : blank(
            'tag',
            '还没有记忆标签',
            '添加一条规则，让 Kairo 在相关讨论中参考。',
            '<button class="btn" data-new-tag>添加第一条规则</button>',
          )),
  );
}
function editTag(t) {
  $('tag-modal-title').textContent = t ? '编辑记忆标签' : '新建记忆标签';
  $('tag-edit-id').value = t?.id || '';
  const domains = Array.isArray(state.data?.domains) ? state.data.domains : [];
  const defaultDomain = domains[0] || '综合';
  $('tag-domain').value = t?.domain || (state.tagFilter === '全部' ? defaultDomain : state.tagFilter);
  $('tag-issue').value = t?.issueType || '通用';
  $('tag-active').checked = t?.active ?? true;
  $('tag-content').value = t?.content || '';
  $('tag-modal').showModal();
}
async function saveTag(e) {
  e.preventDefault();
  const id = $('tag-edit-id').value;
  const body = {
    domain: $('tag-domain').value,
    issueType: $('tag-issue').value,
    content: $('tag-content').value.trim(),
    active: $('tag-active').checked,
  };
  if (!body.content) return toast('请填写规则内容', 'error');
  await busy(e.currentTarget.querySelector('[type=submit]'), async () => {
    await api(id ? `/api/tags/${encodeURIComponent(id)}` : '/api/tags', { method: id ? 'PATCH' : 'POST', body });
    $('tag-modal').close();
    if (state.tagFilter !== '全部') state.tagFilter = body.domain;
    $('tag-query').value = '';
    toast(id ? '已更新标签' : '已创建标签', 'success');
    await refreshState();
  });
}

export { renderTags, bindMemory, editTag, saveTag, memory }
