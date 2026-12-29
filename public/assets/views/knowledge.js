import { search, $, icon, esc, state, replace, blank, rich, api, toast, busy, stamp } from './shared.js'
import { refreshState } from './updates.js'
import { askConfirm, askText } from './dialog.js'

const memoryNames = { 'decisions.md': '决策记录', 'declined.md': '拒绝清单' };
const protectedFolders = new Set(['私人', '综合', 'memory']);

function closeDocView() {
  state.activeDoc = null;
  $('doc-editor').hidden = true;
  $('doc-welcome').hidden = false;
  $('view-knowledge').classList.remove('reading');
}

function renderDomainsModal(d = state.data) {
  const host = $('domains-list');
  if (!host || !d) return;
  const domains = Array.isArray(d.domains) ? d.domains : [];
  host.innerHTML = domains.map((name) => {
    const isProtected = protectedFolders.has(name);
    const count = d.knowledge?.[name]?.length ?? 0;
    return `<div class="domain-row">
      <div class="domain-info">
        ${icon('folder')}
        <strong>${esc(name)}</strong>
        <span class="meta">${count} 篇文档</span>
      </div>
      <div class="domain-actions">
        ${isProtected
          ? '<span class="chip">系统保护</span>'
          : `<button type="button" class="quiet" data-rename-domain="${esc(name)}">重命名</button>
             <button type="button" class="quiet danger" data-delete-domain="${esc(name)}">删除</button>`}
      </div>
    </div>`;
  }).join('') || '<p class="empty">暂无业务线</p>';
}

function openDomainsModal() {
  if (!state.data) return;
  renderDomainsModal(state.data);
  $('new-domain-name').value = '';
  $('domains-modal').showModal();
  $('new-domain-name').focus();
}

function renderTree(d) {
  if (state.activeDoc && state.activeDoc.scope !== 'memory') {
    const files = d.knowledge?.[state.activeDoc.scope];
    if (!files || !files.includes(state.activeDoc.file)) closeDocView();
  }
  const groups = [...Object.keys(d.knowledge), 'memory'].map((domain) => {
    const memory = domain === 'memory';
    const isProtected = protectedFolders.has(domain);
    const files = (memory ? Object.keys(memoryNames) : d.knowledge[domain]).filter((f) =>
      search('doc-query', domain, f, memory ? memoryNames[f] : ''),
    );
    if (!files.length && $('doc-query').value) return '';
    const actions = memory
      ? ''
      : `<span class="doc-group-actions">${isProtected
          ? ''
          : `<button class="icon-btn doc-act" data-rename-domain="${esc(domain)}" title="重命名「${esc(domain)}」" aria-label="重命名${esc(domain)}">${icon('edit')}</button>
             <button class="icon-btn doc-act danger" data-delete-domain="${esc(domain)}" title="删除「${esc(domain)}」" aria-label="删除${esc(domain)}">${icon('trash')}</button>`}
         <button class="icon-btn" data-new-doc="${esc(domain)}" title="新建${esc(domain)}文档" aria-label="新建${esc(domain)}文档">${icon('plus')}</button></span>`;
    return `<div class="doc-group"><div class="row">${icon('folder')}<span class="doc-folder-name">${memory ? '记忆文件' : esc(domain)}</span><small>${files.length}</small>${actions}</div>
      ${files.map((f) => `<button class="doc-item" title="${esc(f)}" data-scope="${esc(domain)}" data-file="${esc(f)}" ${state.activeDoc?.scope === domain && state.activeDoc?.file === f ? 'aria-current="page"' : ''}>${icon('file')}<span>${esc(memory ? memoryNames[f] : f.replace(/\.md$/i, ''))}</span></button>`).join('')}</div>`;
  });
  replace('doc-tree', groups.join('') || '<p class="empty">没有匹配的文档</p>');
  if ($('domains-modal')?.open) renderDomainsModal(d);
  const noDocs = Object.values(d.knowledge).every(files => !files.length);
  replace(
    'doc-welcome',
    blank(
      'book',
      noDocs ? '创建第一篇业务文档' : '选择一篇文档',
      noDocs ? '可以直接新建，也可以从待拍板中把讨论存入知识库。' : '选择业务文档或记忆文件，查看和编辑内容。',
      '<button class="btn" data-new-doc="">创建业务文档</button>',
    ),
  );
}
const editor = $('doc-content');
const changed = () => state.activeDoc && editor.value !== state.activeDoc.original;
function docStatus() {
  $('btn-save-doc').disabled = !changed() || !!state.savingDoc;
  $('saved').textContent = state.savingDoc ? '保存中…' : changed() ? '未保存' : state.activeDoc?.saved || '';
  $('saved').classList.toggle('dirty', !!changed());
  $('btn-save-doc').title = '保存 (Ctrl S)';
}
function preview(show) {
  editor.hidden = show;
  $('doc-preview').hidden = !show;
  $('preview-doc').textContent = show ? '编辑' : '预览';
  if (show) $('doc-preview').innerHTML = rich(editor.value) || '<p class="meta">文档为空</p>';
}
const canLeaveDoc = async () =>
  !state.savingDoc && (!changed() || await askConfirm('当前文档有未保存的修改。放弃修改并继续吗？'));
const readDoc = (scope, file) =>
  api(`/api/knowledge/doc?scope=${encodeURIComponent(scope)}&file=${encodeURIComponent(file)}`);
function displayDoc(scope, file, content) {
  state.activeDoc = { scope, file, original: content };
  $('doc-welcome').hidden = true;
  $('doc-editor').hidden = false;
  $('view-knowledge').classList.add('reading');
  $('doc-scope-badge').textContent = scope === 'memory' ? '记忆' : scope;
  $('doc-filename-label').textContent = file;
  $('doc-filename-label').title = file;
  const isMemory = scope === 'memory';
  $('btn-rename-doc').hidden = isMemory;
  $('btn-delete-doc').hidden = isMemory;
  editor.value = content;
  editor.scrollTop = 0;
  preview(false);
  docStatus();
  renderTree(state.data);
}
let requestId = 0;
async function openDoc(scope, file) {
  const token = ++requestId;
  if (state.activeDoc?.scope === scope && state.activeDoc?.file === file) {
    $('view-knowledge').classList.add('reading');
    return;
  }
  try {
    const doc = await readDoc(scope, file);
    if (token === requestId && await canLeaveDoc() && token === requestId) displayDoc(scope, file, doc.content);
  } catch (e) {
    toast(e.message, 'error');
  }
}
async function newDoc(scope) {
  ++requestId;
  if (!await canLeaveDoc()) return;
  const select = $('new-doc-domain');
  const folders = Object.keys(state.data.knowledge);
  select.replaceChildren(...folders.map(name => new Option(name, name)), new Option('＋ 自定义业务线', ''));
  const preferred = scope || state.activeDoc?.scope;
  select.value = folders.includes(preferred) ? preferred : (folders[0] || '综合');
  $('custom-domain').value = '';
  toggleCustomDomain();
  $('new-doc-title').value = '';
  $('doc-modal').showModal();
}
function toggleCustomDomain() {
  const custom = !$('new-doc-domain').value;
  $('custom-domain-field').hidden = !custom;
  $('custom-domain').disabled = !custom;
  $('custom-domain').setCustomValidity('');
  if (custom) $('custom-domain').focus();
}
async function createDoc(e) {
  e.preventDefault();
  const name = $('new-doc-domain').value || $('custom-domain').value.trim();
  const title = $('new-doc-title').value.trim();
  const custom = $('custom-domain');
  if (!name) {
    custom.setCustomValidity('请填写业务线名称');
    return custom.reportValidity();
  }
  if (!title) return $('new-doc-title').focus();
  await busy(e.currentTarget.querySelector('[type=submit]'), async () => {
    const { scope, file, content } = await api('/api/knowledge/doc', {
      method: 'POST', body: { scope: name, title },
    }).catch(error => {
      if (!custom.disabled) {
        custom.setCustomValidity(error.message);
        custom.reportValidity();
      }
      throw error;
    });
    $('doc-modal').close();
    $('doc-query').value = '';
    displayDoc(scope, file, content);
    editor.focus();
    editor.setSelectionRange(content.length, content.length);
    toast('已创建文档', 'success');
    await refreshState();
  });
}
async function saveDoc() {
  if (!changed() || state.savingDoc) return;
  const doc = state.activeDoc,
    content = editor.value;
  const { scope, file } = doc;
  state.savingDoc = true;
  docStatus();
  try {
    const check = await readDoc(scope, file);
    if (check.content !== doc.original && !await askConfirm('文件在其他位置被修改过。仍用当前内容覆盖吗？')) return;
    await api('/api/knowledge/doc', { method: 'PUT', body: { scope, file, content } });
    doc.original = content;
    doc.saved = '已保存 ' + stamp(new Date().toISOString(), true);
    toast('文档已保存', 'success');
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    state.savingDoc = false;
    docStatus();
  }
}

async function renameDoc() {
  const doc = state.activeDoc;
  if (!doc || doc.scope === 'memory' || state.savingDoc) return;
  const nextTitle = await askText('输入新的文档名称（无需 .md 后缀）：', doc.file.replace(/\.md$/i, ''));
  if (nextTitle === null) return;
  const trimmed = nextTitle.trim();
  if (!trimmed) return toast('文档名称不能为空', 'error');
  try {
    const res = await api('/api/knowledge/doc', {
      method: 'PATCH',
      body: { scope: doc.scope, file: doc.file, title: trimmed },
    });
    doc.file = res.file;
    $('doc-filename-label').textContent = res.file;
    $('doc-filename-label').title = res.file;
    toast('文档已重命名', 'success');
    await refreshState();
  } catch (e) {
    toast(e.message, 'error');
  }
}

async function deleteDoc() {
  const doc = state.activeDoc;
  if (!doc || doc.scope === 'memory' || state.savingDoc) return;
  const ok = await askConfirm(`删除文档「${doc.scope} / ${doc.file}」？删除后无法恢复。`);
  if (!ok) return;
  await busy($('btn-delete-doc'), async () => {
    await api('/api/knowledge/doc', {
      method: 'DELETE',
      body: { scope: doc.scope, file: doc.file },
    });
    closeDocView();
    toast('文档已删除');
    await refreshState();
  });
}

async function createDomain(e) {
  e.preventDefault();
  const inputEl = $('new-domain-name');
  const name = inputEl.value.trim();
  if (!name) return inputEl.focus();
  await busy(e.currentTarget.querySelector('[type=submit]'), async () => {
    await api('/api/knowledge/domains', { method: 'POST', body: { name } });
    inputEl.value = '';
    toast(`已创建业务线「${name}」`, 'success');
    await refreshState();
    renderDomainsModal();
  });
}

async function renameDomain(name) {
  if (!name || protectedFolders.has(name)) return toast('系统保护目录不可重命名', 'error');
  const next = await askText(`将业务线「${name}」重命名为：`, name);
  if (next === null) return;
  const to = next.trim();
  if (!to) return toast('业务线名称不能为空', 'error');
  if (to === name) return;
  try {
    const res = await api('/api/knowledge/domains', { method: 'PATCH', body: { from: name, to } });
    if (state.activeDoc?.scope === name) {
      state.activeDoc.scope = res.to;
      $('doc-scope-badge').textContent = res.to;
    }
    toast(`已将业务线「${name}」重命名为「${res.to}」`, 'success');
    await refreshState();
    if ($('domains-modal')?.open) renderDomainsModal();
  } catch (e) {
    toast(e.message, 'error');
  }
}

async function deleteDomain(name) {
  if (!name || protectedFolders.has(name)) return toast('系统保护目录不可删除', 'error');
  const count = state.data?.knowledge?.[name]?.length ?? 0;
  const msg = count > 0
    ? `删除业务线「${name}」？该目录下共有 ${count} 篇文档，将一并永久删除且无法恢复。`
    : `删除业务线「${name}」？删除后将从知识库与对话业务线列表中移除。`;
  if (!await askConfirm(msg)) return;
  try {
    await api('/api/knowledge/domains', { method: 'DELETE', body: { name } });
    if (state.activeDoc?.scope === name) closeDocView();
    toast(`已删除业务线「${name}」`);
    await refreshState();
    if ($('domains-modal')?.open) renderDomainsModal();
  } catch (e) {
    toast(e.message, 'error');
  }
}

export {
  renderTree, newDoc, toggleCustomDomain, createDoc, saveDoc, renameDoc, deleteDoc,
  openDomainsModal, createDomain, renameDomain, deleteDomain, docStatus, preview, openDoc, changed,
}
