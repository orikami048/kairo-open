import { $, api, esc, toast } from './shared.js'

let mcpState = null
let issuedTokenOnce = ''
let loading = false

function copyText(text, label) {
  if (!text) return
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(
      () => toast(`已复制${label}`, 'success'),
      () => toast('复制失败，请手动选中复制', 'error'),
    )
    return
  }
  toast('当前环境不支持自动复制，请手动选中复制', 'error')
}

function renderMcpPanel() {
  const card = $('mcp-settings-card')
  if (!card) return
  const badge = $('mcp-status-badge')
  const summary = $('mcp-status-summary')
  const toggle = $('btn-mcp-toggle')
  const endpointEl = $('mcp-endpoint-url')
  const authModeEl = $('mcp-auth-mode')
  const tokenList = $('mcp-token-list')
  const issuedBox = $('mcp-issued-token-box')
  const issuedValue = $('mcp-issued-token-value')
  const snippetCodex = $('mcp-snippet-codex')
  const snippetJson = $('mcp-snippet-json')
  const auditEl = $('mcp-audit-list')
  const toolCount = $('mcp-tool-count')

  if (!mcpState) {
    if (badge) { badge.textContent = '检测中'; badge.className = 'channel-state' }
    if (summary) summary.textContent = '正在读取外部 MCP 服务状态…'
    return
  }

  const enabled = Boolean(mcpState.enabled)
  if (badge) {
    badge.textContent = enabled ? '已开启' : '已暂停'
    badge.className = 'channel-state'
    badge.dataset.status = enabled ? 'connected' : 'offline'
  }
  if (toggle) toggle.textContent = enabled ? '暂停' : '开启'
  if (summary) {
    summary.textContent = enabled
      ? `允许本机 Codex、Claude、Cursor、Antigravity 等通过 MCP 安全读取和操控 Kairo（${mcpState.tools?.length || 0} 个受控工具）。`
      : '外部 MCP 接入已暂停，所有外部客户端请求将被拒绝。'
  }
  if (endpointEl) endpointEl.textContent = mcpState.endpointUrl || ''
  if (authModeEl) {
    authModeEl.textContent = mcpState.authMode === 'token'
      ? '鉴权模式：Bearer Token（已开启强校验）'
      : '鉴权模式：本机默认放行（创建首个 Token 后自动切为强校验）'
  }
  if (toolCount) {
    const readCount = (mcpState.tools || []).filter(t => t.scope === 'read').length
    const ctrlCount = (mcpState.tools || []).filter(t => t.scope === 'control').length
    toolCount.textContent = `只读 ${readCount} · 受控写入 ${ctrlCount}`
  }
  if (issuedBox && issuedValue) {
    issuedBox.hidden = !issuedTokenOnce
    issuedValue.textContent = issuedTokenOnce
  }
  if (snippetCodex) snippetCodex.textContent = mcpState.snippets?.codexStdioToml || ''
  if (snippetJson) snippetJson.textContent = mcpState.snippets?.claudeCursorStdioJson || ''

  if (tokenList) {
    const tokens = Array.isArray(mcpState.tokens) ? mcpState.tokens : []
    tokenList.innerHTML = tokens.length
      ? tokens.map(t => {
          const scopeLabel = t.scope === 'control' ? 'read + control' : '仅只读'
          const status = t.revokedAt ? '已撤销' : '有效'
          const act = t.revokedAt
            ? `<span class="meta">已撤销</span>`
            : `<button type="button" class="btn danger-ghost" data-mcp-revoke="${esc(t.id)}">撤销</button>`
          return `<div class="runtime-item" style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 0;border-bottom:1px solid var(--line, rgba(128,128,128,.16));">
            <div>
              <b>${esc(t.label)}</b> <span class="chip">${esc(scopeLabel)}</span>
              <div class="meta">前缀 ${esc(t.prefix)}… · ${esc(status)}${t.lastUsedAt ? ' · 最近调用 ' + new Date(t.lastUsedAt).toLocaleString() : ''}</div>
            </div>
            ${act}
          </div>`
        }).join('')
      : '<p class="meta">尚未签发独立客户端 Token。建议为 Codex / Cursor / Claude 分别签发。</p>'
  }

  if (auditEl) {
    const rows = Array.isArray(mcpState.audit) ? mcpState.audit : []
    auditEl.innerHTML = rows.length
      ? rows.slice(0, 20).map(r => {
          const time = new Date(r.ts).toLocaleTimeString()
          const flag = r.ok ? '成功' : `失败${r.errorCode ? '(' + r.errorCode + ')' : ''}`
          return `<div class="meta" style="padding:3px 0;border-bottom:1px dashed var(--line, rgba(128,128,128,.12));">${esc(time)} · ${esc(r.clientLabel)} · <b>${esc(r.tool)}</b> · ${esc(flag)} · ${r.durationMs}ms</div>`
        }).join('')
      : '<p class="meta">暂无外部 AI 调用记录。</p>'
  }
}

async function refreshMcpStatus(silent = false) {
  if (loading) return
  loading = true
  try {
    mcpState = await api('/api/mcp/status')
    renderMcpPanel()
  } catch (err) {
    if (!silent) toast(err.message || '读取 MCP 状态失败', 'error')
  } finally {
    loading = false
  }
}

function bindMcpSettings() {
  const card = $('mcp-settings-card')
  if (!card) return
  void refreshMcpStatus(true)

  card.addEventListener('click', async e => {
    const toggleBtn = e.target.closest('#btn-mcp-toggle')
    if (toggleBtn && mcpState) {
      try {
        const res = await api('/api/mcp/toggle', { method: 'POST', body: { enabled: !mcpState.enabled } })
        mcpState.enabled = res.enabled
        renderMcpPanel()
        toast(res.enabled ? '已开启外部 MCP 接入' : '已暂停外部 MCP 接入', 'success')
      } catch (err) {
        toast(err.message || '切换 MCP 状态失败', 'error')
      }
      return
    }

    if (e.target.closest('#btn-mcp-refresh')) {
      void refreshMcpStatus(false)
      return
    }

    if (e.target.closest('#btn-mcp-issue-token')) {
      const labelEl = $('mcp-token-label')
      const scopeEl = $('mcp-token-scope')
      const label = (labelEl?.value || '').trim()
      if (!label) {
        toast('请先填写客户端名称（如 Codex / Cursor）', 'error')
        labelEl?.focus()
        return
      }
      try {
        const res = await api('/api/mcp/tokens', {
          method: 'POST',
          body: { label, scope: scopeEl?.value === 'control' ? 'control' : 'read' },
        })
        issuedTokenOnce = res.token || ''
        if (labelEl) labelEl.value = ''
        await refreshMcpStatus(true)
        toast('已生成 Token，请立即复制保存（仅展示这一次）', 'success')
      } catch (err) {
        toast(err.message || '生成 Token 失败', 'error')
      }
      return
    }

    const revokeBtn = e.target.closest('[data-mcp-revoke]')
    if (revokeBtn) {
      const id = revokeBtn.dataset.mcpRevoke
      try {
        await api('/api/mcp/tokens/' + encodeURIComponent(id), { method: 'DELETE' })
        await refreshMcpStatus(true)
        toast('Token 已撤销', 'success')
      } catch (err) {
        toast(err.message || '撤销失败', 'error')
      }
      return
    }

    if (e.target.closest('#btn-mcp-copy-token')) copyText(issuedTokenOnce, 'Token')
    if (e.target.closest('#btn-mcp-copy-codex')) copyText(mcpState?.snippets?.codexStdioToml || '', 'Codex TOML 配置')
    if (e.target.closest('#btn-mcp-copy-json')) copyText(mcpState?.snippets?.claudeCursorStdioJson || '', 'JSON 配置')
  })
}

export { bindMcpSettings, refreshMcpStatus }
