import { state, on, $, toast, api, input, busy } from './shared.js'
import { staffDesk } from './staff.js'
import { bindDispatchEvents } from './dispatches.js'
import { renderAll, connect, refreshState } from './updates.js'
import { bindMemory, editTag, saveTag, memory } from './memory.js'
import { bindInterview, prompts, focusChat, setNote, submitCard, toggleFind } from './chat.js'
import {
  newDoc, toggleCustomDomain, createDoc, saveDoc, renameDoc, deleteDoc,
  openDomainsModal, createDomain, renameDomain, deleteDomain, docStatus, preview, openDoc, changed,
} from './knowledge.js'
import { schedules } from './schedules.js'
import { navigate, openSpecialist, reports, drawer } from './navigation.js'
import { askConfirm, askText } from './dialog.js'
import { bindSpecialistEvents } from './specialists.js'

const filters = {
  decision: ['decision-tabs', '待处理'],
  report: ['report-tabs', '全部'],
  tag: ['tag-domain-filters', '全部'],
};
function filter(key, value) {
  state[key + 'Filter'] = value;
  if (key === 'report') {
    void staffDesk.refresh({ resetPage: true });
    return;
  }
  renderAll();
}
function bindEvents() {
  bindMemory();
  bindInterview();
  bindDispatchEvents(refreshState);
  bindSpecialistEvents({ openSpecialist, refreshState });
  for (const [key, [id]] of Object.entries(filters)) {
    on(id, (e) => {
      const b = e.target.closest('[data-filter]');
      if (b) filter(key, b.dataset.filter);
    });
    on(key + '-query', key === 'report' ? () => staffDesk.scheduleSearch() : renderAll, 'input');
  }
  for (const name of ['tag', 'doc']) {
    on(`btn-close-${name}-modal`, () => $(name + '-modal').close());
    on('btn-cancel-' + name, () => $(name + '-modal').close());
  }
  on('close-sheet', () => $('sheet').close());
  on('btn-new-tag', () => editTag());
  on('tag-form', saveTag, 'submit');
  on('btn-manage-domains', openDomainsModal);
  on('btn-close-domains-modal', () => $('domains-modal').close());
  on('domains-create-form', createDomain, 'submit');
  on('btn-new-doc', () => newDoc());
  on('doc-query', renderAll, 'input');
  on('new-doc-domain', toggleCustomDomain, 'change');
  on('custom-domain', e => e.target.setCustomValidity(''), 'input');
  on('doc-form', createDoc, 'submit');
  on('btn-rename-doc', renameDoc);
  on('btn-delete-doc', deleteDoc);
  on('btn-save-doc', saveDoc);
  on('doc-content', docStatus, 'input');
  on('preview-doc', () => preview($('doc-preview').hidden));
  on('doc-back', () => $('view-knowledge').classList.remove('reading'));
  on('retry', () => {
    connect();
    schedules.refresh();
    void refreshState();
  });
  document.addEventListener('click', async (e) => {
    const el = e.target.closest('button');
    if (!el) return;
    const a = el.dataset;
    if (a.view) {
      if (a.tagScope) {
        memory.view = 'rules';
        state.tagFilter = a.tagScope;
        $('tag-query').value = '';
      }
      if (a.file) $('doc-query').value = '';
      if (a.view === 'decisions' && state.view !== 'decisions') {
        state.decisionFilter = '待处理';
        $('decision-query').value = '';
      }
      if (el.id === 'alert') {
        state.decisionFilter = '待处理';
        $('decision-query').value = '';
      }
      navigate(a.view, true, a.channel);
    }
    if ('brief' in a) {
      $('sheet').close();
      const key = Object.hasOwn(reports, a.brief) ? 'report' : 'decision';
      $(key + '-query').value = '';
      state[key + 'Filter'] = a.brief;
      navigate(key + 's');
    }
    if (a.reset) {
      $(a.reset + '-query').value = '';
      filter(a.reset, filters[a.reset][1]);
    }
    if (a.staffThread) {
      staffDesk.select(a.staffThread);
    }
    if (a.staffOlder) {
      staffDesk.loadOlder();
    }
    if (a.staffBack) {
      staffDesk.backToList();
    }
    if (a.refreshPersonName) {
      const openId = a.refreshPersonName;
      await busy(el, async () => {
        const res = await api(`/api/people/${encodeURIComponent(openId)}/refresh-name`, { method: 'POST' });
        await refreshState();
        await staffDesk.refresh({ force: true });
        toast(res.ok ? (res.detail || `已获取姓名「${res.name}」`) : (res.reason || '暂未获取到飞书姓名'), res.ok ? 'success' : 'error');
      });
    }
    if (a.renamePerson) {
      const openId = a.renamePerson;
      const current = a.personName || '';
      const nextName = await askText(`给员工（${openId}）设置显示姓名：\n保存后，该员工所有历史与后续汇报将自动显示此姓名。`, current);
      if (nextName === null) return;
      const trimmed = nextName.trim();
      if (!trimmed) return toast('姓名不能为空', 'error');
      try {
        await api(`/api/people/${encodeURIComponent(openId)}`, { method: 'PATCH', body: { name: trimmed } });
        toast(`已将员工备注为「${trimmed}」`);
        await refreshState();
        await staffDesk.refresh({ force: true });
      } catch (err) {
        toast(err.message || '保存姓名失败', 'error');
      }
    }
    if ('prompt' in a) {
      $('sheet').close();
      input.value += (input.value ? '\n' : '') + prompts[Number(a.prompt)];
      focusChat();
    }
    if (a.copy) {
      const m = state.data.messages.find((m) => m.id === a.copy);
      try {
        await navigator.clipboard.writeText(m.text);
        toast('已复制');
      } catch {
        toast('复制失败，请选中文字后复制', 'error');
      }
    }
    if (a.note && !state.sending) setNote(a.note);
    if (a.card) {
      if (state.noteId === a.card && input.value.trim())
        return toast('这条决策有未发出的补充，请先发送或取消。');
      const ok = await submitCard(a.card, { choiceIndex: Number(a.choice) });
      if (ok && state.noteId === a.card) setNote(null);
    }
    if ('newTag' in a) editTag();
    if (a.editTag) editTag(state.data.tags.find((t) => t.id === a.editTag));
    if (a.delTag && await askConfirm('删除这条记忆标签？删除后无法恢复。')) {
      await busy(el, async () => {
        await api('/api/tags/' + encodeURIComponent(a.delTag), { method: 'DELETE' });
        toast('标签已删除');
        await refreshState();
      });
    }
    if (a.autoToggle) {
      await busy(el, async () => {
        await api('/api/automations/' + encodeURIComponent(a.autoToggle), { method: 'PATCH', body: { status: a.autoStatus } });
        toast(a.autoStatus === 'auto' ? '已开启同类自动处理（资金与高敏事项永不自动）' : '已暂停自动处理，改为每次请你拍板', 'success');
        await refreshState();
      });
    }
    if (a.autoDel && await askConfirm('删除这条自动规则与偏好计数？删除后将重新学习。')) {
      await busy(el, async () => {
        await api('/api/automations/' + encodeURIComponent(a.autoDel), { method: 'DELETE' });
        toast('自动规则已删除');
        await refreshState();
      });
    }
    if ('newDoc' in a) newDoc(a.newDoc);
    if (a.renameDomain) void renameDomain(a.renameDomain);
    if (a.deleteDomain) void deleteDomain(a.deleteDomain);
    if (a.file) void openDoc(a.scope, a.file);
    if (a.finDispatch) {
      await busy(el, async () => {
        const result = await api('/api/finance/approvals/' + encodeURIComponent(a.finDispatch) + '/dispatch', { method: 'POST' });
        toast(result.detail, result.ok ? 'success' : 'error');
        await refreshState();
      });
    }
    if (a.finStatus) {
      const next = a.finNext;
      const promptText = next === 'paid'
        ? '填写打款水单号或备注（可留空）：'
        : next === 'returned'
          ? '请填写退回补材料的原因：'
          : '确认作废该审批单？可填写作废原因（可留空）：';
      const note = await askText(promptText, '');
      if (note === null) return;
      await busy(el, async () => {
        const payload = { status: next, voucherNote: note.trim() };
        if (a.finVersion) payload.expectedVersion = Number(a.finVersion);
        const res = await api('/api/finance/approvals/' + encodeURIComponent(a.finStatus) + '/status', {
          method: 'POST',
          body: payload,
        });
        if (next === 'cancelled') {
          toast('审批单已作废', 'success');
        } else if (res.notified === false) {
          toast((next === 'paid' ? '已标记打款' : '已退回补材料') + '，但飞书通知申请人未送达（' + (res.notifyDetail || '通道未连接') + '），请人工告知', 'error');
        } else {
          toast(next === 'paid' ? '已标记打款并同步通知申请人' : '已退回补材料并通知申请人', 'success');
        }
        await refreshState();
      });
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.isComposing || document.querySelector('dialog[open]')) return;
    if (e.key === 'Escape') {
      if (!$('scrim').hidden) drawer(false);
      else if (state.view === 'cockpit' && !$('search-row').hidden) toggleFind(false);
    }
    if (!(e.ctrlKey || e.metaKey)) return;
    const key = e.key.toLowerCase();
    if (key === 's' && state.view === 'knowledge') {
      e.preventDefault();
      void saveDoc();
    }
    if (key === 's' && state.view === 'settings' && !$('view-feishu').hidden) {
      e.preventDefault();
      $('save-config').click();
    }
    if (key === 'k' && state.view === 'cockpit') {
      e.preventDefault();
      toggleFind(true);
    }
  });
  window.addEventListener('beforeunload', (e) => {
    if (changed() || state.configDirty || schedules.hasDraft() || $('grill-answers')?.elements.other.value.trim() || input.value.trim() || (state.noteId && state.draft)) {
      e.preventDefault();
      e.returnValue = true;
    }
  });
}

export { bindEvents }
