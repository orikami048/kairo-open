import { $, on, state, esc, api, toast, busy } from './shared.js'
import { askConfirm } from './dialog.js'
import { refreshState } from './updates.js'

const picker = $('ext-picker')
const editModal = $('skill-edit-modal')
const collabModal = $('boss-collab-modal')
let data = null
let activeTab = 'common'
let importKind = 'skills'
let loadSeq = 0
let loadedOwner = ''
let saving = false
let collabEditOwner = ''
let collabEditRevision = ''
const inspectionReports = new Map()
let inspectionRevision

function syncOwnerBoundary() {
  const currentOwner = state.data?.config?.confirmedBossOpenId || 'local'
  if (inspectionRevision !== state.data?.configRevision) {
    inspectionRevision = state.data?.configRevision
    inspectionReports.clear()
  }
  if (loadedOwner && loadedOwner !== currentOwner) {
    data = null
    loadedOwner = ''
    loadSeq++
    inspectionReports.clear()
    $('skills-mcp-list').replaceChildren()
    $('skills-mcp-group').hidden = true
    if (editModal?.open) editModal.close()
    if (collabModal?.open) collabModal.close()
  }
  return currentOwner
}

function setTab(next) {
  activeTab = next
  $('skills-tabs')?.querySelectorAll('[data-skills-tab]').forEach(btn => {
    const selected = btn.dataset.skillsTab === activeTab
    btn.setAttribute('aria-pressed', String(selected))
    btn.setAttribute('aria-selected', String(selected))
    const panel = $('skills-panel-' + btn.dataset.skillsTab)
    if (panel) panel.hidden = !selected
  })
  renderSkills()
}

let market = null
let marketFilter = 'all'
let marketError = ''
let marketSeq = 0

function renderCatalog() {
  const items = (market?.items || []).filter(item => marketFilter === 'all' || item.kind === marketFilter)
  const list = $('catalog-list')
  if (!items.length) {
    const msg = marketError || (market ? '暂无此类扩展' : '正在加载官方市场…')
    list.innerHTML = `<div class="skill-empty-box">${esc(msg)}</div>`
    return
  }
  list.innerHTML = items.map(item => {
    const title = item.kind === 'skill' ? 'Skill' : 'MCP'
    const version = item.hasUpdate ? `v${item.installedVersion} → v${item.version}` : 'v' + (item.installedVersion || item.version)
    const blocked = !item.compatible ? '需升级 Kairo' : item.blockedReason
    const action = blocked
      ? `<button type="button" class="btn" disabled>${esc(blocked)}</button>`
      : !item.installed || item.hasUpdate
        ? `<button type="button" class="btn primary" data-catalog-install="${esc(item.id)}">${item.hasUpdate ? '更新' : '安装'}</button>`
        : '<span class="field-hint">已安装</span>'
    return `<article class="skill-item"><div class="skill-item-top">
      <div class="skill-item-main">
        <div class="skill-item-title"><b>${esc(item.name)}</b><span class="chip">${title}</span><span class="field-hint">${esc(version)}</span></div>
        <p class="skill-item-desc">${esc(item.description)}</p>
      </div>
      <div class="skill-item-actions">${action}
        ${item.downloaded ? `<button type="button" class="btn danger-ghost" data-catalog-uninstall="${esc(item.id)}">卸载</button>` : ''}
      </div>
    </div></article>`
  }).join('')
}

async function loadCatalog(refresh = false) {
  const seq = ++marketSeq
  marketError = ''
  market = null
  renderCatalog()
  try {
    const result = await api('/api/catalog' + (refresh ? '?refresh=1' : ''), { timeoutMs: 25000 })
    if (seq !== marketSeq) return
    market = result
  } catch (err) {
    if (seq !== marketSeq) return
    marketError = err.message
  }
  renderCatalog()
}

if ($('catalog-refresh')) on('catalog-refresh', e => busy(e.currentTarget, () => loadCatalog(true)))
if ($('catalog-filter')) {
  on('catalog-filter', e => {
    const btn = e.target.closest('[data-kind]')
    if (!btn) return
    marketFilter = btn.dataset.kind
    for (const el of $('catalog-filter').children) el.setAttribute('aria-pressed', String(el === btn))
    renderCatalog()
  })
}

function renderInspection(container, text) {
  container.hidden = !text
  container.replaceChildren()
  if (!text) return
  for (const line of String(text).split('\n')) {
    const row = document.createElement('div')
    const parts = line.match(/^(已开通|缺少)  (.+)$/)
    const apply = line.match(/^一键开通链接：(https:\/\/open\.(?:feishu\.cn|larksuite\.com)\/app\/cli_[\w-]+\/auth\?\S+)$/)
    if (parts) {
      row.className = 'skill-line'
      const dot = document.createElement('span')
      dot.className = parts[1] === '已开通' ? 'skill-dot skill-granted' : 'skill-dot skill-missing'
      dot.title = parts[1]
      dot.setAttribute('aria-label', parts[1])
      dot.setAttribute('role', 'img')
      const detail = document.createElement('span')
      detail.textContent = parts[2]
      row.append(dot, detail)
    } else if (apply) {
      const link = document.createElement('a')
      link.href = apply[1]
      link.target = '_blank'
      link.rel = 'noopener noreferrer'
      link.textContent = '前往飞书开放平台申请缺少的权限 ↗'
      row.append(link)
    } else {
      row.textContent = line
    }
    container.append(row)
  }
}

function renderBuiltin() {
  const host = $('skills-builtin-list')
  if (!host) return
  syncOwnerBoundary()
  const collab = state.data?.bossCollaboration ?? data?.bossCollaboration ?? null
  const group = $('skills-builtin-group')
  if (group) group.hidden = !collab
  host.replaceChildren()

  if (collab) {
    const card = document.createElement('article')
    card.className = 'skill-item'
    card.dataset.enabled = String(!!collab.enabled)
    const chips = [
      '<span class="chip">内置技能</span>',
      '<span class="chip">YAML</span>',
      collab.customized ? '<span class="chip amber">已自定义</span>' : '',
    ].filter(Boolean).join('')
    card.innerHTML = `<div class="skill-item-top">
      <div class="skill-item-main">
        <div class="skill-item-title"><b>${esc(collab.name)}</b>${chips}</div>
        <p class="skill-item-desc">${esc(collab.description)}</p>
        ${collab.warning ? `<p class="error-inline">${esc(collab.warning)}</p>` : ''}
      </div>
      <button type="button" class="channel-switch" role="switch" data-toggle-boss-collab="1" aria-label="${esc(collab.name)}" aria-checked="${collab.enabled}"></button>
    </div>
    <div class="skill-item-actions">
      <button type="button" class="btn" data-edit-boss-collab="1">查看 / 编辑 YAML</button>
      ${collab.customized ? '<button type="button" class="btn" data-reset-boss-collab="1">恢复默认</button>' : ''}
      <span class="field-hint">${collab.enabled ? '已启用 · 桌面和飞书老板私聊自动生效（不进入群聊、员工与访谈）' : '已停用 · 开启后下一轮对话立刻生效'}</span>
    </div>`
    host.append(card)
  }
}

function addInspection(card, item) {
  const button = card.querySelector('[data-inspect-mcp]')
  const report = inspectionReports.get(item.id)
  if (report) {
    const details = document.createElement('details')
    details.className = 'skill-inspection'
    const summary = document.createElement('summary')
    summary.textContent = '读写权限体检报告'
    const lines = document.createElement('div')
    renderInspection(lines, report.text)
    details.append(summary, lines)
    details.open = report.open
    details.ontoggle = () => { report.open = details.open }
    card.append(details)
    button.disabled = report.pending
    button.textContent = report.pending ? '正在检测…' : '重新检测应用权限'
  }
  button.onclick = () => busy(button, async () => {
    if (state.configDirty) throw Error('请先在「远程连接 → 飞书」保存配置，再检测授权。')
    const owner = loadedOwner
    const current = { text: '正在查询当前应用的授权…', pending: true, open: true }
    inspectionReports.set(item.id, current)
    renderSkills()
    try {
      const result = await api('/api/extensions/mcp-plugin/inspect', {
        method: 'POST', body: { id: item.id, expectedOwner: owner }, timeoutMs: 28000,
      })
      current.text = result.report
    } catch (err) {
      current.text = err.message
    } finally {
      current.pending = false
      if (inspectionReports.get(item.id) === current) renderSkills()
    }
  })
}

function buildEntryCard(item) {
  const card = document.createElement('article')
  card.className = 'skill-item'
  card.dataset.enabled = String(!!item.enabled)
  const actions = []
  if (item.catalogId) actions.push(`<button type="button" class="btn danger-ghost" data-catalog-uninstall="${esc(item.catalogId)}">卸载</button>`)
  if (item.inspectable) actions.push('<button type="button" class="btn" data-inspect-mcp>检测应用权限</button>')
  if (item.editable) actions.push(`<button type="button" class="btn" data-edit-skill="${esc(item.id)}">查看 / 编辑</button>`)
  if (item.removable) actions.push(`<button type="button" class="btn danger-ghost" data-remove-ext="${esc(item.id)}">删除</button>`)
  const hint = item.preinstalled
    ? (item.enabled ? '已启用 · 桌面写入前逐次弹窗确认，飞书老板私聊仅可读取' : '已停用 · 开启后 AI 可直接读写飞书文档，写入前逐次弹窗确认')
    : item.kind === 'mcp'
      ? (item.enabled ? '已启用 · 仅桌面生效，每次调用前弹窗确认' : '已关闭')
      : (item.enabled ? '已启用 · 所有助手桌面与飞书自动生效' : '已关闭')
  card.innerHTML = `<div class="skill-item-top">
    <div class="skill-item-main">
      <div class="skill-item-title"><b>${esc(item.name)}</b><span class="chip">${esc(item.source)}</span></div>
      <p class="skill-item-desc">${esc(item.detail)}</p>
    </div>
    <button type="button" class="channel-switch" role="switch" data-toggle-ext="${esc(item.id)}" aria-label="${esc(item.name)}" aria-checked="${item.enabled}"></button>
  </div>
  <div class="skill-item-actions">
    ${actions.join('')}
    <span class="field-hint">${esc(hint)}</span>
  </div>`
  if (item.inspectable) addInspection(card, item)
  return card
}

function renderList(hostId, items, emptyText) {
  const host = $(hostId)
  if (!host) return
  host.replaceChildren()
  if (!items.length) {
    const box = document.createElement('div')
    box.className = 'skill-empty-box'
    box.textContent = emptyText
    host.append(box)
    return
  }
  for (const item of items) host.append(buildEntryCard(item))
}

function renderSkills() {
  renderBuiltin()
  if (!data) return
  const entries = data.entries || []
  const mySkills = entries.filter(e => e.group === 'my')
  const localSkills = entries.filter(e => e.group === 'local')
  const advanced = activeTab === 'advanced'
  const mcpList = entries.filter(e => e.group === 'mcp' && (advanced || e.preinstalled))
  $('skills-mcp-group').hidden = !advanced && !mcpList.length
  $('skills-mcp-title').textContent = advanced ? 'MCP 插件 / 外部工具' : 'MCP 插件'
  $('skills-mcp-hint').hidden = !advanced
  $('btn-import-mcp').hidden = !advanced

  renderList(
    'skills-my-list',
    mySkills,
    '还没有自定义技能。下次和 Kairo 聊完一套顺手的流程，直接说「把这套流程做成技能」就会自动存到这里。',
  )

  const searchWrap = $('skills-local-search-wrap')
  if (searchWrap) searchWrap.hidden = localSkills.length <= 5
  const q = ($('skills-local-query')?.value || '').trim().toLowerCase()
  const filteredLocal = q
    ? localSkills.filter(e => [e.name, e.source, e.detail].join(' ').toLowerCase().includes(q))
    : localSkills
  renderList(
    'skills-local-list',
    filteredLocal,
    q ? '没有匹配的本机技能' : '未在本机目录发现其他技能。',
  )

  renderList(
    'skills-mcp-list',
    mcpList,
    '暂无已配置的 MCP 外部工具。点击右上角「添加 MCP」接入本机 stdio 或 Streamable HTTP 服务。',
  )

  const warnEl = $('skills-warnings')
  if (warnEl) {
    const text = (data.warnings || []).join(' ')
    warnEl.textContent = text
    warnEl.hidden = !text
  }
}

export async function loadSkills(force = false) {
  const owner = syncOwnerBoundary()
  if (!force && data && loadedOwner === owner) {
    renderSkills()
    return
  }
  const ticket = ++loadSeq
  if (!data) {
    renderBuiltin()
    const myHost = $('skills-my-list')
    if (myHost) myHost.innerHTML = '<div class="skill-empty-box">正在加载技能列表…</div>'
  }
  try {
    const res = await api('/api/extensions')
    if (ticket !== loadSeq) return
    data = res
    loadedOwner = res.owner || owner
    if (state.data && res.bossCollaboration) state.data.bossCollaboration = res.bossCollaboration
    renderSkills()
  } catch (err) {
    if (ticket !== loadSeq) return
    const myHost = $('skills-my-list')
    if (myHost) myHost.innerHTML = `<div class="skill-empty-box">无法读取技能列表：${esc(err.message)}</div>`
  }
}

function setImportError(msg = '') {
  $('ext-error').textContent = msg
  $('ext-error').hidden = !msg
}

function openImport(kind) {
  importKind = kind
  const isSkill = kind === 'skills'
  $('ext-create').reset()
  setImportError()
  $('ext-picker-title').textContent = isSkill ? '导入技能文件（.md）' : '添加 MCP 外部工具'
  $('ext-content-label').textContent = isSkill ? '技能说明 · SKILL.md' : '单个 MCP 服务配置 · JSON'
  $('ext-file').accept = isSkill ? '.md' : '.json'
  $('ext-content').placeholder = isSkill
    ? '粘贴技能说明，或点击下方选择本机 .md / SKILL.md 文件'
    : '{"command":"node","args":["D:/Tools/my-server.mjs"]}\n或\n{"url":"https://example.org/mcp","bearer_token_env_var":"MY_MCP_TOKEN"}'
  $('ext-add-hint').textContent = isSkill
    ? '导入后自动启用，对所有助手（Codex / Antigravity / WorkBuddy）生效。'
    : '添加后默认关闭，需手动开启。请使用环境变量引用凭据，不要直接粘贴密钥。'
  $('ext-submit').textContent = isSkill ? '导入并启用' : '添加（默认关闭）'
  picker.showModal()
  $('ext-name').focus()
}

async function openEditSkill(id) {
  $('skill-edit-error').hidden = true
  try {
    const detail = await api('/api/extensions/skill/' + encodeURIComponent(id))
    $('skill-edit-id').value = detail.id
    if ($('skill-edit-kind')) $('skill-edit-kind').value = 'my'
    $('skill-edit-title').textContent = '编辑技能'
    $('skill-edit-name').value = detail.name
    $('skill-edit-trigger').value = detail.trigger
    $('skill-edit-body').value = detail.body
    if ($('skill-edit-reset')) $('skill-edit-reset').hidden = true
    editModal.showModal()
    $('skill-edit-name').focus()
  } catch (err) {
    toast(err.message || '无法读取技能详情', 'error')
  }
}

async function openEditBossCollab() {
  if (!collabModal) return
  $('boss-collab-error').hidden = true
  $('boss-collab-error').textContent = ''
  try {
    const detail = await api('/api/extensions/boss-collaboration')
    collabEditOwner = detail.owner || ''
    collabEditRevision = detail.revision || ''
    $('boss-collab-yaml').value = detail.yaml || detail.defaultYaml || ''
    $('boss-collab-reset').hidden = !detail.customized
    collabModal.showModal()
    $('boss-collab-yaml').focus()
  } catch (err) {
    toast(err.message || '无法读取老板基础协同配置', 'error')
  }
}

on('skills-tabs', e => {
  const btn = e.target.closest('[data-skills-tab]')
  if (btn) setTab(btn.dataset.skillsTab)
})
on('skills-refresh', () => void loadSkills(true))
on('skills-local-query', () => renderSkills(), 'input')
on('btn-import-skill', () => openImport('skills'))
on('btn-import-mcp', () => openImport('mcp'))

on('view-skills', async e => {
  const marketBtn = e.target.closest('[data-catalog-install], [data-catalog-uninstall]')
  if (marketBtn) {
    const remove = !!marketBtn.dataset.catalogUninstall
    const id = marketBtn.dataset.catalogUninstall || marketBtn.dataset.catalogInstall
    const item = market?.items.find(entry => entry.id === id)
    const fallback = remove && item?.bundledVersion
    if (remove && !await askConfirm(fallback ? '卸载下载版并恢复内置插件？' : '确定卸载此扩展？')) return
    await busy(marketBtn, async () => {
      const action = marketBtn.textContent
      marketBtn.textContent = action + '中…'
      try {
        const result = await api('/api/catalog/' + (remove ? 'uninstall' : 'install'), {
          method: 'POST', body: { id }, timeoutMs: 45000,
        })
        if (item?.kind === 'mcp') inspectionReports.clear()
        if (result.owner === syncOwnerBoundary()) {
          loadSeq++
          loadedOwner = result.owner
          data = result
          renderSkills()
        } else await loadSkills(true)
        toast(fallback ? '已恢复内置版' : '已' + action, 'success')
        if (activeTab === 'catalog') await loadCatalog()
      } finally { marketBtn.textContent = action }
    })
    return
  }
  const collabToggle = e.target.closest('[data-toggle-boss-collab]')
  if (collabToggle) {
    const cur = state.data?.bossCollaboration ?? data?.bossCollaboration
    const nextEnabled = collabToggle.getAttribute('aria-checked') !== 'true'
    await busy(collabToggle, async () => {
      const res = await api('/api/extensions/boss-collaboration/toggle', {
        method: 'POST',
        body: {
          enabled: nextEnabled,
          ...(cur?.owner ? { expectedOwner: cur.owner } : {}),
          ...(cur?.revision ? { expectedRevision: cur.revision } : {}),
        },
      })
      if (state.data) state.data.bossCollaboration = res.bossCollaboration
      if (data) data.bossCollaboration = res.bossCollaboration
      renderSkills()
      await refreshState()
      toast(nextEnabled ? '老板基础协同已启用，下一轮对话生效' : '老板基础协同已停用', 'success')
    })
    return
  }
  const collabEdit = e.target.closest('[data-edit-boss-collab]')
  if (collabEdit) {
    await busy(collabEdit, () => openEditBossCollab())
    return
  }
  const collabReset = e.target.closest('[data-reset-boss-collab]')
  if (collabReset) {
    const cur = state.data?.bossCollaboration ?? data?.bossCollaboration
    if (!await askConfirm('恢复为 Kairo 默认老板基础协同 YAML？你的自定义偏好将被还原。')) return
    await busy(collabReset, async () => {
      const res = await api('/api/extensions/boss-collaboration/reset', {
        method: 'POST',
        body: {
          ...(cur?.owner ? { expectedOwner: cur.owner } : {}),
          ...(cur?.revision ? { expectedRevision: cur.revision } : {}),
        },
      })
      if (state.data) state.data.bossCollaboration = res.bossCollaboration
      if (data) data.bossCollaboration = res.bossCollaboration
      renderSkills()
      await refreshState()
      toast('已恢复默认老板基础协同 YAML', 'success')
    })
    return
  }
  const toggleBtn = e.target.closest('[data-toggle-ext]')
  if (toggleBtn) {
    const id = toggleBtn.dataset.toggleExt
    const nextEnabled = toggleBtn.getAttribute('aria-checked') !== 'true'
    await busy(toggleBtn, async () => {
      const owner = loadedOwner
      const next = await api('/api/extensions/toggle', { method: 'POST', body: { id, enabled: nextEnabled, expectedOwner: owner } })
      if (owner !== syncOwnerBoundary()) return
      data = next
      renderSkills()
      toast(nextEnabled ? '已启用，立即生效' : '已关闭', 'success')
    })
    return
  }
  const editBtn = e.target.closest('[data-edit-skill]')
  if (editBtn) {
    await busy(editBtn, () => openEditSkill(editBtn.dataset.editSkill))
    return
  }
  const removeBtn = e.target.closest('[data-remove-ext]')
  if (removeBtn) {
    const id = removeBtn.dataset.removeExt
    if (!await askConfirm('确定删除这项技能或工具？删除后不可恢复。')) return
    await busy(removeBtn, async () => {
      data = await api('/api/extensions/remove', { method: 'POST', body: { id } })
      renderSkills()
      toast('已删除', 'success')
    })
  }
})

on('ext-file', async e => {
  const file = e.target.files?.[0]
  if (!file) return
  if (file.size > 192000) return setImportError('文件过大（上限 192 KB）')
  const text = await file.text()
  $('ext-content').value = text
  $('ext-name').value = text.match(/^name:[ \t]*(.+)$/m)?.[1]?.replace(/^["']|["']$/g, '') || file.name.replace(/\.[^.]+$/, '')
}, 'change')

on('ext-create', async e => {
  e.preventDefault()
  if (saving) return
  let value = $('ext-content').value
  if (importKind === 'mcp') {
    try { value = JSON.parse(value) } catch { return setImportError('请检查 JSON 配置格式。') }
  }
  saving = $('ext-submit').disabled = true
  setImportError()
  try {
    data = await api('/api/extensions/import', {
      method: 'POST',
      body: { kind: importKind, name: $('ext-name').value.trim(), value },
    })
    picker.close()
    renderSkills()
    toast(importKind === 'skills' ? '技能已导入并自动启用' : 'MCP 已添加，可按需开启', 'success')
  } catch (err) {
    setImportError(err.message)
  } finally {
    saving = $('ext-submit').disabled = false
  }
}, 'submit')

for (const id of ['ext-cancel', 'ext-close']) on(id, () => { if (!saving) picker.close() })
picker.addEventListener('cancel', e => { if (saving) e.preventDefault() })
picker.addEventListener('close', () => $('ext-create').reset())

if ($('boss-collab-form')) {
  on('boss-collab-form', async e => {
    e.preventDefault()
    const errEl = $('boss-collab-error')
    errEl.hidden = true
    errEl.textContent = ''
    await busy($('boss-collab-save'), async () => {
      try {
        const res = await api('/api/extensions/boss-collaboration', {
          method: 'PATCH',
          body: {
            yaml: $('boss-collab-yaml').value,
            ...(collabEditOwner ? { expectedOwner: collabEditOwner } : {}),
            ...(collabEditRevision ? { expectedRevision: collabEditRevision } : {}),
          },
        })
        if (state.data) state.data.bossCollaboration = res.bossCollaboration
        if (data) data.bossCollaboration = res.bossCollaboration
        collabModal.close()
        renderSkills()
        await refreshState()
        toast('老板基础协同 YAML 已保存，下一轮对话生效', 'success')
      } catch (err) {
        errEl.textContent = err.message
        errEl.hidden = false
      }
    })
  }, 'submit')
}
if ($('boss-collab-reset')) {
  on('boss-collab-reset', async () => {
    if (!await askConfirm('恢复为 Kairo 默认老板基础协同 YAML？当前编辑会被覆盖。')) return
    await busy($('boss-collab-reset'), async () => {
      const res = await api('/api/extensions/boss-collaboration/reset', {
        method: 'POST',
        body: {
          ...(collabEditOwner ? { expectedOwner: collabEditOwner } : {}),
          ...(collabEditRevision ? { expectedRevision: collabEditRevision } : {}),
        },
      })
      if (state.data) state.data.bossCollaboration = res.bossCollaboration
      if (data) data.bossCollaboration = res.bossCollaboration
      collabEditOwner = res.bossCollaboration?.owner || collabEditOwner
      collabEditRevision = res.bossCollaboration?.revision || ''
      $('boss-collab-yaml').value = res.bossCollaboration?.yaml || ''
      $('boss-collab-reset').hidden = true
      $('boss-collab-error').hidden = true
      renderSkills()
      await refreshState()
      toast('已恢复默认 YAML', 'success')
    })
  })
}
for (const id of ['boss-collab-cancel', 'boss-collab-close']) {
  if ($(id)) on(id, () => collabModal?.close())
}

on('skill-edit-form', async e => {
  e.preventDefault()
  const errEl = $('skill-edit-error')
  errEl.hidden = true
  const id = $('skill-edit-id').value
  await busy($('skill-edit-save'), async () => {
    try {
      data = await api('/api/extensions/skill/' + encodeURIComponent(id), {
        method: 'PATCH',
        body: {
          name: $('skill-edit-name').value.trim(),
          trigger: $('skill-edit-trigger').value.trim(),
          body: $('skill-edit-body').value.trim(),
        },
      })
      editModal.close()
      renderSkills()
      toast('技能已更新并立刻生效', 'success')
    } catch (err) {
      errEl.textContent = err.message
      errEl.hidden = false
    }
  })
}, 'submit')
for (const id of ['skill-edit-cancel', 'skill-edit-close']) on(id, () => editModal.close())

const prompt = $('mcp-prompt')
let pendingId
export function showApprovals(items) {
  const item = items[0]
  if (item?.id === pendingId) return
  pendingId = item?.id
  if (!item) {
    prompt.close()
    $('mcp-args').textContent = ''
    if ($('mcp-reason')) { $('mcp-reason').textContent = ''; $('mcp-reason').hidden = true }
    return
  }
  if ($('mcp-heading')) $('mcp-heading').textContent = item.reason ? '安全防护拦截：是否仍允许本次调用？' : '允许这一次工具调用？'
  $('mcp-context').textContent = '会话 · ' + item.conversation
  $('mcp-tool').textContent = item.server + ' / ' + item.tool
  if ($('mcp-reason')) {
    $('mcp-reason').textContent = item.reason || ''
    $('mcp-reason').hidden = !item.reason
  }
  $('mcp-args').textContent = item.args
  if (!prompt.open) prompt.showModal()
  $('mcp-deny').focus()
}
async function decide(allow) {
  if (!pendingId || $('mcp-allow').disabled) return
  const id = pendingId
  $('mcp-allow').disabled = $('mcp-deny').disabled = true
  try {
    await api('/api/extensions/answer', { method: 'POST', body: { id, allow } })
    if (id === pendingId) showApprovals([])
  } catch (err) { toast(err.message, 'error') }
  finally { $('mcp-allow').disabled = $('mcp-deny').disabled = false }
}
on('mcp-deny', () => decide(false))
on('mcp-allow', () => decide(true))
prompt.addEventListener('cancel', e => { e.preventDefault(); void decide(false) })
