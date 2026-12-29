import { $, esc, icon, tabs, search, replace, blank, state, api, toast, input, on } from './shared.js'
import { threads } from './threads.js'
import { navigate } from './navigation.js'
import { focusChat, showEngine } from './chat.js'
import { askConfirm } from './dialog.js'

// 定时任务使用独立接口，只有列表随实时事件更新。
const schedules = (() => {
  const endpoint = '/api/schedules';
  const list = $('schedule-list');
  const query = $('schedule-query');
  const modal = $('schedule-modal');
  const form = $('schedule-form');
  const removeModal = $('schedule-delete-modal');
  const error = $('schedule-error');
  const formError = $('schedule-form-error');
  const example = '汇总昨天的员工汇报，列出需要我拍板的事项，并注明负责人。';
  const pending = new Set();
  let items = null;
  let filter = 'all';
  let version = 0;
  let ownerVersion = 0;
  let editing = null;
  let removing = null;
  let draft = null;
  let dirty = false;

  // 固定 UTC+8，避免使用浏览器所在时区解析表单日期或展示 UTC 时间戳。
  function singapore(ms) {
    return new Date(ms + 8 * 3600000).toISOString().slice(0, 16).replace('T', ' ');
  }
  function timestamp(iso) {
    if (!iso || !Number.isFinite(Date.parse(iso))) return '暂无';
    return `<time datetime="${esc(iso)}">${singapore(Date.parse(iso))}</time>`;
  }
  function frequency(task) {
    if (task.kind === 'once') return `${task.date} · 仅一次`;
    if (task.kind === 'weekly') return '每周' + '一二三四五六日'[task.weekday - 1];
    return task.kind === 'weekdays' ? '工作日' : '每天';
  }
  function pastOnce(task) {
    return task.kind === 'once' && Date.parse(task.date + 'T' + task.time + '+08:00') <= Date.now();
  }
  function result(task) {
    const failed = task.lastStatus === 'failed';
    if (!task.lastStatus && !task.lastResult) {
      return `<div class="schedule-no-result meta">${task.running ? '正在生成结果…' : '暂无运行结果'}</div>`;
    }
    const label = failed ? '最近错误' : '最近结果';
    return `<details class="schedule-result">
      <summary><span class="schedule-outcome ${failed ? 'error' : ''}">${icon(failed ? 'warn' : 'check')}${label}</span>
        ${timestamp(task.lastRunAt)}<span class="schedule-preview">${esc(task.lastResult?.slice(0, 120))}</span>${icon('down')}</summary>
      <div class="plain" tabindex="0">${esc(task.lastResult || (failed ? '运行失败，未返回错误详情。' : '运行成功，未返回内容。'))}</div>
    </details>`;
  }
  function card(task) {
    const { id, enabled, running, nextRunAt } = task;
    const ended = !enabled && !running && task.lastStatus && pastOnce(task);
    const disabled = pending.has(id) ? 'disabled' : '';
    const status = running ? '<span class="chip purple">运行中</span>'
      : ended ? '<span class="chip">已结束</span>'
      : enabled ? '<span class="chip green">已启用</span>' : '<span class="chip">已暂停</span>';
    const next = !enabled ? '已暂停' : nextRunAt ? timestamp(nextRunAt) : '暂无';
    return `<article class="card schedule-card" data-schedule="${esc(id)}">
      <div class="schedule-head"><h2>${esc(task.title)}</h2>${status}</div>
      <div class="schedule-actions">
        <button class="quiet" data-task-action="edit" ${disabled}>编辑</button>
        ${ended ? '' : `<button class="quiet" data-task-action="toggle" ${disabled}>${icon(enabled ? 'pause' : 'play')}${enabled ? '暂停' : '恢复'}</button>`}
        <button class="icon-btn danger" data-task-action="delete" title="删除任务" aria-label="删除「${esc(task.title)}」" ${disabled}>${icon('trash')}</button>
      </div>
      <div class="schedule-when">
        <strong>${icon('clock')}${esc(frequency(task))} ${esc(task.time)}</strong>
        <span>下次运行　${ended ? '无' : next}</span>
      </div>
      <p class="schedule-prompt">${esc(task.prompt)}</p>
      ${result(task)}
    </article>`;
  }
  function render() {
    if (!items) return;
    const enabled = items.filter((s) => s.enabled).length;
    tabs('schedule-tabs', [
      ['all', '全部', items.length], ['enabled', '已启用', enabled], ['paused', '未启用', items.length - enabled],
    ], filter);
    const visible = items.filter((s) =>
      (filter === 'all' || s.enabled === (filter === 'enabled')) &&
      search('schedule-query', s.title, s.prompt, s.lastResult, frequency(s), s.time)
    );
    if (!items.length) {
      replace('schedule-list', blank('clock', '创建第一个定时任务', '每个工作日 09:00，' + example,
        '<div class="row"><button class="btn primary" data-task-action="chat">通过对话创建</button><button class="btn" data-task-action="example">使用此示例</button></div>'));
    } else if (!visible.length) {
      replace('schedule-list', blank('search', '没有匹配的任务', '', '<button class="link" data-task-action="clear">清除筛选和搜索</button>'));
    } else {
      const html = visible.map(card).join('');
      if (list.rendered === html) return;
      const expanded = new Set([...list.querySelectorAll('details[open]')].map((d) => d.closest('article').dataset.schedule));
      const active = document.activeElement;
      const focusedId = active.closest('article')?.dataset.schedule;
      replace('schedule-list', html);
      for (const el of list.children) {
        if (expanded.has(el.dataset.schedule)) el.querySelector('details')?.setAttribute('open', '');
        if (focusedId === el.dataset.schedule) {
          const action = active.dataset.taskAction;
          el.querySelector(action ? `[data-task-action="${action}"]` : 'summary')?.focus({ preventScroll: true });
        }
      }
    }
  }

  async function refresh() {
    if (state.view !== 'schedules') return;
    const request = ++version;
    list.setAttribute('aria-busy', 'true');
    if (!items) replace('schedule-list', '<p class="empty">正在载入定时任务…</p>');
    try {
      const data = await api(endpoint, { cache: 'no-store' });
      if (request !== version) return;
      items = data.schedules;
      error.hidden = true;
      render();
    } catch (e) {
      if (request !== version) return;
      error.querySelector('span').textContent = '无法更新定时任务。' + e.message;
      error.hidden = false;
      if (!items) replace('schedule-list', '');
    } finally {
      if (request === version) list.setAttribute('aria-busy', 'false');
    }
  }
  function resetOwner() {
    ++version;
    ++ownerVersion;
    pending.clear();
    items = editing = removing = null;
    filter = 'all';
    query.value = '';
    error.hidden = true;
    for (const dialog of [modal, removeModal]) {
      dialog.close();
      lock(dialog, false);
    }
    form.reset();
    $('schedule-delete-text').textContent = formError.textContent = '';
    error.querySelector('span').textContent = '';
    replace('schedule-list', '');
    replace('schedule-tabs', '');
    refresh();
  }

  function syncFields() {
    const kind = $('schedule-kind').value;
    for (const [field, show] of [['date', kind === 'once'], ['weekday', kind === 'weekly']]) {
      const control = $('schedule-' + field);
      control.disabled = control.parentElement.hidden = !show;
    }
    $('schedule-length').textContent = $('schedule-prompt').value.length + ' / 4000';
  }
  function edit(task = null, useExample = false) {
    editing = task;
    dirty = false;
    $('schedule-modal-title').textContent = task ? '编辑定时任务' : '手动创建定时任务';
    $('schedule-save').textContent = task ? '保存修改' : '创建任务';
    $('schedule-title').value = task?.title ?? (useExample ? '工作日晨报' : '');
    $('schedule-prompt').value = task?.prompt ?? (useExample ? example : '');
    $('schedule-kind').value = task?.kind ?? 'weekdays';
    $('schedule-time').value = task?.time ?? '09:00';
    $('schedule-date').value = task?.date ?? singapore(Date.now() + 86400000).slice(0, 10);
    $('schedule-weekday').value = task?.weekday ?? 1;
    $('schedule-enabled').checked = task?.enabled ?? true;
    formError.hidden = true;
    syncFields();
    modal.showModal();
  }
  function invalid(field, message) {
    formError.textContent = message;
    formError.hidden = false;
    $('schedule-' + field).focus();
  }
  function save(event) {
    event.preventDefault();
    const body = {
      title: $('schedule-title').value.trim(),
      prompt: $('schedule-prompt').value.trim(),
      kind: $('schedule-kind').value,
      time: $('schedule-time').value.slice(0, 5),
      enabled: $('schedule-enabled').checked,
    };
    if (!body.title || body.title.length > 80) return invalid('title', '请填写 1 至 80 个字符的标题。');
    if (!body.prompt || body.prompt.length > 4000) return invalid('prompt', '请填写 1 至 4000 个字符的任务指令。');
    if (body.kind === 'weekly') body.weekday = Number($('schedule-weekday').value);
    if (body.kind === 'once') body.date = $('schedule-date').value;
    if (body.enabled && pastOnce(body)) return invalid('date', '请选择未来的新加坡日期和时间。');
    // 只提交编辑过的字段，避免覆盖编辑期间服务端更新的启用状态。
    if (editing) {
      for (const key of Object.keys(body)) {
        if (body[key] === editing[key]) delete body[key];
      }
      if (!Object.keys(body).length) return modal.close();
    }
    void change(editing, editing ? 'PATCH' : 'POST', body, editing ? '修改已保存' : '定时任务已创建', modal);
  }

  function lock(dialog, busy) {
    dialog.setAttribute('aria-busy', String(busy));
    dialog.querySelectorAll('button, input, textarea, select').forEach((el) => el.disabled = busy);
    if (dialog === modal) {
      $('schedule-save').textContent = busy ? '保存中…' : editing ? '保存修改' : '创建任务';
      if (!busy) syncFields();
    } else $('schedule-delete').textContent = busy ? '删除中…' : '确认删除';
  }
  async function change(task, method, body, message, dialog) {
    const id = task?.id;
    if (pending.has(id)) return;
    const owner = ownerVersion;
    pending.add(id);
    if (dialog === modal) formError.hidden = true;
    if (dialog) lock(dialog, true);
    else render();
    try {
      // 本地服务也会校验无正文 DELETE 请求的媒体类型。
      const data = await api(task ? endpoint + '/' + encodeURIComponent(id) : endpoint, {
        method, body, headers: { 'Content-Type': 'application/json' },
      });
      if (owner !== ownerVersion) return;
      dialog?.close();
      // 先使用写入响应，再读取最新列表，避免旧 GET 覆盖已确认的修改。
      ++version;
      if (items) {
        if (method === 'DELETE') items = items.filter((s) => s.id !== id);
        else if (items.some((s) => s.id === data.schedule.id))
          items = items.map((s) => s.id === data.schedule.id ? data.schedule : s);
        else items.unshift(data.schedule);
      }
      toast(message, 'success');
      refresh();
    } catch (e) {
      if (owner !== ownerVersion) return;
      if (dialog === modal) {
        formError.textContent = e.message;
        formError.hidden = false;
      } else toast(e.message, 'error');
    } finally {
      if (owner === ownerVersion) {
        pending.delete(id);
        if (dialog) lock(dialog, false);
        render();
      }
    }
  }

  async function startChat() {
    if ((threads.engine() !== 'default' || threads.isWechat()) && !state.sending && !state.noteId) {
      await threads.visit('');
      if (threads.engine() !== 'default') return toast('请在新会话中选择 Codex 来创建定时任务。');
    }
    navigate('cockpit');
    if (state.sending || state.noteId) {
      focusChat();
      return toast(state.sending ? '正在发送，请稍后再创建。' : '请先处理当前补充，内容已保留。');
    }
    if (!draft) {
      draft = { text: input.value };
      $('schedule-return').textContent = draft.text ? '恢复草稿' : '取消';
      $('schedule-hint').hidden = false;
      input.value = '/schedule ';
    } else if (!input.value.trim()) input.value = '/schedule ';
    showEngine();
    focusChat();
  }
  function restoreDraft() {
    if (!draft) return;
    input.value = draft.text;
    draft = null;
    $('schedule-hint').hidden = true;
    showEngine();
  }
  on('schedule-return', async () => {
    if (state.sending || state.noteId) return;
    if (input.value.trim() && input.value !== '/schedule ' && !await askConfirm('放弃当前输入并退出定时任务创建？')) return;
    restoreDraft();
    focusChat();
  });
  on('schedule-chat', startChat);
  on('schedule-new', () => edit());
  on('schedule-query', render, 'input');
  on('schedule-tabs', (event) => {
    const button = event.target.closest('[data-filter]');
    if (!button) return;
    filter = button.dataset.filter;
    render();
    $('schedule-tabs').querySelector('[aria-pressed="true"]')?.focus({ preventScroll: true });
  });
  on('schedule-retry', refresh);
  on('schedule-kind', syncFields, 'change');
  on('schedule-prompt', syncFields, 'input');
  on('schedule-form', () => { dirty = true; }, 'input');
  on('schedule-form', save, 'submit');
  on('schedule-cancel', () => modal.close());
  on('schedule-close', () => modal.close());
  on('schedule-keep', () => removeModal.close());
  on('schedule-delete', () => change(removing, 'DELETE', undefined, '任务已删除', removeModal));
  for (const dialog of [modal, removeModal]) {
    dialog.addEventListener('cancel', (event) => {
      if (dialog.querySelector('button:disabled')) event.preventDefault();
    });
  }
  on('schedule-list', (event) => {
    const action = event.target.closest('[data-task-action]')?.dataset.taskAction;
    if (!action) return;
    if (action === 'chat') return startChat();
    if (action === 'example') return edit(null, true);
    if (action === 'clear') {
      filter = 'all';
      query.value = '';
      render();
      return query.focus();
    }
    const id = event.target.closest('article')?.dataset.schedule;
    const task = items.find((s) => s.id === id);
    if (!task || pending.has(id)) return;
    if (action === 'edit') edit(task);
    if (action === 'toggle' && !task.enabled && pastOnce(task)) {
      edit(task);
      $('schedule-enabled').checked = true;
      return invalid('date', '原定时间已过，请选择新的运行日期和时间。');
    }
    if (action === 'toggle')
      void change(task, 'PATCH', { enabled: !task.enabled }, task.enabled ? '任务已暂停' : '任务已恢复');
    if (action === 'delete') {
      removing = task;
      $('schedule-delete-text').textContent = `「${task.title}」及其最近结果将被删除，删除后无法恢复。`;
      removeModal.showModal();
    }
  });
  return { refresh, render, resetOwner, restoreDraft, hasDraft: () => !!draft?.text || (modal.open && dirty) };
})();

export { schedules }
