import { $, api, assistantNames, busy, esc, icon, rich, stamp, state, toast } from './shared.js'
import { askConfirm, askText } from './dialog.js'

const ENGINE_OPTIONS = [
  ['default', 'Codex（推荐）'],
  ['agy', 'Antigravity'],
  ['workbuddy', 'WorkBuddy'],
  ['dsh', 'DeepSeek'],
]

const STATUS_META = {
  new: { label: '待建档', cls: 'warn' },
  onboarding: { label: '建档中', cls: 'warn' },
  learning: { label: '学习中', cls: 'warn' },
  ready: { label: '已就绪', cls: 'ok' },
  error: { label: '学习异常', cls: 'warn' },
}

const MAX_UPLOAD_BYTES = 5 * 1024 * 1024
const MAX_CHAT_TOTAL_BYTES = 8 * 1024 * 1024
const MAX_CHAT_ATTACHMENTS = 3
const DOC_EXTS = new Set(['.docx', '.xlsx', '.md', '.txt', '.csv', '.tsv', '.json', '.yaml', '.yml', '.xml', '.log', '.html', '.htm'])
const IMG_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif'])

const ui = {
  activeId: '',
  tab: 'chat', // 'chat' | 'config'
  configSection: 'knowledge', // 'knowledge' | 'profile' | 'runtime'
  detail: null,
  grill: null,
  learning: null,
  officeStatus: null,
  conversations: [],
  availableMcps: [],
  activeConvId: '',
  activeConv: null,
  selectedEngine: 'default',
  engineDirty: false,
  activeDocTab: '01-公司画像.md',
  docPreview: false,
  docDrafts: {},
  docDirty: false,
  pendingFiles: [],
  loadingDetail: false,
  sending: false,
  loadToken: 0,
  convToken: 0,
}

function utf8Bytes(str) {
  return new TextEncoder().encode(String(str || '')).length
}

function fmtKb(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function fileExt(name) {
  const idx = String(name || '').lastIndexOf('.')
  return idx >= 0 ? String(name).slice(idx).toLowerCase() : ''
}

function validateSelectedFile(file, allowImages) {
  if (!file) return '未选择有效文件'
  if (file.size <= 0) return `「${file.name}」是空文件`
  if (file.size > MAX_UPLOAD_BYTES) return `「${file.name}」超过 5 MB 限制`
  const ext = fileExt(file.name)
  if (ext === '.pdf') {
    return '暂不支持直接解析 PDF 文件，建议将 PDF 另存为 Word（.docx），或直接复制正文 / 截图粘贴发送'
  }
  if (ext === '.doc' || ext === '.xls') {
    return '暂不支持老旧 .doc/.xls 格式，请先另存为 .docx/.xlsx 后上传'
  }
  if (DOC_EXTS.has(ext)) return ''
  if (allowImages && IMG_EXTS.has(ext)) return ''
  return allowImages
    ? '仅支持 .docx / .xlsx / .md / .txt / .csv / .json 文档，或 .png / .jpg / .webp 合同截图'
    : '知识包支持导入 .docx / .xlsx / .md / .txt / .csv / .json 文档'
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const raw = String(reader.result || '')
      const comma = raw.indexOf(',')
      resolve(comma >= 0 ? raw.slice(comma + 1) : raw)
    }
    reader.onerror = () => reject(new Error(`读取文件「${file.name}」失败`))
    reader.readAsDataURL(file)
  })
}

function activeChatEngine() {
  if (ui.activeConvId && ui.activeConv?.engine) return ui.activeConv.engine
  const select = $('spec-new-engine')
  return select?.value || ui.selectedEngine || ui.detail?.engine || 'default'
}

async function addChatAttachments(fileList) {
  const files = [...(fileList || [])]
  if (!files.length) return
  const targetId = ui.activeId
  const targetConvId = ui.activeConvId
  const engine = activeChatEngine()
  for (const file of files) {
    if (ui.activeId !== targetId || ui.activeConvId !== targetConvId) return
    if (ui.pendingFiles.length >= MAX_CHAT_ATTACHMENTS) {
      toast(`单次最多附加 ${MAX_CHAT_ATTACHMENTS} 个文件`, 'warn')
      break
    }
    const err = validateSelectedFile(file, true)
    if (err) {
      toast(err, 'error')
      continue
    }
    if (IMG_EXTS.has(fileExt(file.name)) && engine !== 'default') {
      toast('图片/截图审阅目前仅支持 Codex 引擎，请切换引擎或发送 Word/文本文件', 'warn')
      continue
    }
    const usedBytes = ui.pendingFiles.reduce((sum, f) => sum + (f.size || 0), 0)
    if (usedBytes + file.size > MAX_CHAT_TOTAL_BYTES) {
      toast('单次附件总大小不能超过 8 MB', 'error')
      continue
    }
    try {
      const contentBase64 = await readFileAsBase64(file)
      if (ui.activeId !== targetId || ui.activeConvId !== targetConvId) return
      const usedAfter = ui.pendingFiles.reduce((sum, f) => sum + (f.size || 0), 0)
      if (ui.pendingFiles.length >= MAX_CHAT_ATTACHMENTS || usedAfter + file.size > MAX_CHAT_TOTAL_BYTES) {
        toast('附件数量或总大小超出限制', 'warn')
        break
      }
      ui.pendingFiles.push({
        id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        name: file.name || '未命名文件',
        size: file.size,
        contentBase64,
      })
    } catch (e) {
      toast(e.message || '读取附件失败', 'error')
    }
  }
  if (ui.activeId === targetId && ui.activeConvId === targetConvId) {
    renderActiveView()
  }
}

function statusPill(item) {
  if (!item.enabled) return '<span class="spec-pill muted">未启用</span>'
  const meta = STATUS_META[item.status] || STATUS_META.new
  return `<span class="spec-pill ${meta.cls}">${esc(meta.label)}</span>`
}

function renderPinnedSidebar(list) {
  const box = $('pinned-specialists')
  const container = $('pinned-specialist-list')
  if (!box || !container) return
  const pinned = (Array.isArray(list) ? list : []).filter(item => item.enabled && item.pinned)
  const inSettings = document.body.classList.contains('in-settings')
  box.hidden = inSettings || pinned.length === 0
  if (!pinned.length) {
    container.innerHTML = ''
    return
  }
  container.innerHTML = pinned.map(item => {
    const active = state.view === 'specialists' && ui.activeId === item.id
    return `<button type="button" class="spec-pin-item" data-specialist-open="${esc(item.id)}" title="${esc(item.name)}"${active ? ' aria-current="page"' : ''}>
      <span class="spec-pin-dot accent-${esc(item.accent || 'fjord')}"></span>
      <span class="spec-pin-name">${esc(item.shortName || item.name)}</span>
      <span class="spec-pin-badge">${esc(item.badge)}</span>
    </button>`
  }).join('')
}

function updateHeaderBar() {
  if (state.view !== 'specialists') return
  const bar = $('specialist-bar-actions')
  const title = $('page-title')
  if (!bar || !title) return
  if (!ui.activeId) {
    title.textContent = '专业助手'
    document.title = '专业助手 · Kairo'
    const list = state.data?.specialists || []
    const enabledCount = list.filter(x => x.enabled).length
    bar.innerHTML = `<span class="spec-pill">${enabledCount} / ${list.length} 已启用 · 独立上下文隔离</span>`
    return
  }
  const summary = (state.data?.specialists || []).find(x => x.id === ui.activeId) || ui.detail
  const name = summary?.name || ui.activeId
  title.textContent = name
  document.title = `${name} · 专业助手 · Kairo`
  bar.innerHTML = `
    <button type="button" class="btn" data-spec-back>${icon('left')}<span>全部助手</span></button>
    <div class="tabs report-mode-tabs" role="tablist" aria-label="专业助手视图">
      <button type="button" data-spec-tab="chat" aria-pressed="${ui.tab === 'chat'}">对话工作台</button>
      <button type="button" data-spec-tab="config" aria-pressed="${ui.tab === 'config'}">知识包与配置</button>
    </div>
  `
}

function renderHub(list) {
  const root = $('view-specialists')
  if (!root) return
  const items = Array.isArray(list) ? list : []
  const cards = items.map(item => `
    <article class="spec-card" data-spec-card="${esc(item.id)}">
      <div class="spec-card-head">
        <div class="spec-icon-box accent-${esc(item.accent || 'fjord')}">${icon(item.icon || 'scale')}</div>
        <div class="spec-card-title">
          <div class="spec-card-title-row">
            <h3>${esc(item.name)}</h3>
            <span class="spec-pill">${esc(item.badge)}</span>
            ${statusPill(item)}
          </div>
          <p class="spec-card-desc">${esc(item.description)}</p>
        </div>
      </div>
      <div class="spec-card-meta">
        <span class="spec-pill">引擎：${esc(assistantNames[item.engine] || item.engine)}</span>
        <span class="spec-pill">核心知识包：${item.knowledgeFilled} / ${item.knowledgeTotal}</span>
        ${item.customKnowledgeCount > 0 ? `<span class="spec-pill ok">自传资料：${item.customKnowledgeCount} 份</span>` : ''}
        <span class="spec-pill">独立会话：${item.conversationCount}</span>
      </div>
      <div class="spec-card-foot">
        <div class="spec-card-toggles">
          <label class="spec-switch" title="启用后可在独立工作台对话">
            <input type="checkbox" data-spec-toggle-enabled="${esc(item.id)}"${item.enabled ? ' checked' : ''}>
            <span>${item.enabled ? '已启用' : '启用'}</span>
          </label>
          ${item.enabled ? `<button type="button" class="btn" data-spec-toggle-pin="${esc(item.id)}" data-pinned="${item.pinned ? '1' : '0'}">${item.pinned ? '已置顶侧栏' : '置顶到侧栏'}</button>` : ''}
        </div>
        <div class="spec-card-actions">
          <button type="button" class="btn" data-spec-open-config="${esc(item.id)}">管理知识包</button>
          <button type="button" class="btn primary" data-spec-enter="${esc(item.id)}" data-enabled="${item.enabled ? '1' : '0'}">${item.enabled ? '进入工作台' : '启用并进入'}</button>
        </div>
      </div>
    </article>
  `).join('')

  root.innerHTML = `
    <div class="spec-hub-scroll">
      <div class="spec-hub-inner">
        <section class="spec-hero-card">
          <div class="spec-hero-copy">
            <h2>插件式专业助手</h2>
            <p>每位专业助手都运行在严格隔离的空间：可直接拖入 Word / Excel 合同审阅，自由上传或删除公司模板与知识包，也支持 5 轮脱敏建档并直连国家官方法源核验。</p>
            <div class="spec-hero-pills">
              <span class="spec-pill">直传 Word / Excel / 截图审阅</span>
              <span class="spec-pill">知识包自由上传、编辑与删除</span>
              <span class="spec-pill">直连全国人大 / 国税总局核验</span>
              <span class="spec-pill">上下文严格隔离不串味</span>
            </div>
          </div>
        </section>
        <section class="spec-grid" aria-label="专业助手列表">
          ${cards || '<p class="empty">暂未发现专业助手插件。</p>'}
        </section>
      </div>
    </div>
  `
}

function renderGrillCard(detail, grill) {
  if (!grill?.active || !grill.currentQuestion) return ''
  const q = grill.currentQuestion
  const dots = Array.from({ length: grill.totalRounds }, (_, i) => {
    const step = i + 1
    const cls = step < grill.round ? 'done' : step === grill.round ? 'current' : ''
    return `<span class="spec-grill-dot ${cls}"></span>`
  }).join('')

  const historyChips = (grill.history || []).map(h =>
    `<span class="spec-pill ok">${esc(h.title)}：${esc(h.answer.slice(0, 26))}${h.answer.length > 26 ? '…' : ''}</span>`,
  ).join('')

  const chips = (q.chips || []).map(c =>
    `<button type="button" class="spec-chip-btn" data-spec-grill-chip="${esc(c)}">+ ${esc(c)}</button>`,
  ).join('')

  const existing = grill.answers?.[q.id] || ''
  const isLast = grill.round >= grill.totalRounds
  const canEarly = grill.round >= 3 && !isLast

  return `
    <section class="spec-grill-card" aria-label="智能建档向导">
      <div class="spec-grill-top">
        <div class="spec-grill-steps" aria-label="进度第 ${grill.round} / ${grill.totalRounds} 轮">
          ${dots}
          <span class="meta" style="margin-left: 6px;">智能建档 · 第 ${grill.round} / ${grill.totalRounds} 步</span>
        </div>
        <button type="button" class="quiet" data-spec-grill-cancel>稍后继续</button>
      </div>
      ${historyChips ? `<div class="spec-grill-history">${historyChips}</div>` : ''}
      <div class="spec-grill-q">
        <h4>${esc(q.title)}</h4>
        <p>${esc(q.prompt)}</p>
      </div>
      ${chips ? `<div class="spec-chip-bank">${chips}</div>` : ''}
      <form id="spec-grill-form">
        <input type="text" id="spec-grill-input" data-qid="${esc(q.id)}" value="${esc(existing)}" placeholder="${esc(q.placeholder || '直接输入或点击上方标签快速填入…')}" maxlength="500" autocomplete="off">
        <div class="spec-actions-row" style="margin-top: 12px;">
          <button type="button" class="btn" data-spec-grill-skip>跳过此步</button>
          ${canEarly ? '<button type="button" class="btn" data-spec-grill-finish>提前完成建档</button>' : ''}
          <button type="submit" class="btn primary" id="spec-grill-next">${isLast ? '完成建档并开始学习 →' : '下一步 →'}</button>
        </div>
      </form>
    </section>
  `
}

function renderLearningBar(detail, learning) {
  if (learning?.active) {
    return `
      <div class="spec-learn-bar">
        <div class="spec-thinking" style="border:none;background:transparent;padding:0;">
          <span class="spec-pulse"></span>
          <span>${esc(learning.stageLabel || '正在学习本地法规与财税口径…')}</span>
        </div>
        <button type="button" class="btn" data-spec-learn-cancel>取消学习</button>
      </div>
    `
  }

  const p = detail.profile || {}
  const freshness = p.learnedAt
    ? `上次学习：${esc(p.verifiedAt || stamp(p.learnedAt))} · 官方法源核验 ${p.verifiedSourcesCount ?? 0} 条${p.redactedCount ? ` · 已自动脱敏 ${p.redactedCount} 处敏感信息` : ''}`
    : '尚未生成地区法规政策与红线审查清单。完成建档后可点右侧按钮，自动脱敏并直连国家官方法源生成。'

  const warnBadge = p.degradedWarning
    ? `<span class="spec-pill warn" style="margin-top:4px;width:fit-content;">${esc(p.degradedWarning)}</span>`
    : ''
  const errBox = p.lastError
    ? `<div class="spec-error-note">上次学习未完成：${esc(p.lastError)}（可直接重试或先点击「离线生成基线」）</div>`
    : ''

  return `
    <div class="spec-learn-bar">
      <div class="spec-learn-meta">
        <strong>脱敏自动学习 + 国家官方法源核验</strong>
        <span>${freshness}</span>
        ${warnBadge}
        ${errBox}
      </div>
      <div class="spec-actions-row">
        <button type="button" class="btn" data-spec-learn-start="offline">离线生成基线</button>
        <button type="button" class="btn primary" data-spec-learn-start="online">${p.learnedAt ? '重新核验更新' : '一键联网学习'}</button>
      </div>
    </div>
  `
}

function renderChatWorkspace(detail) {
  const convs = ui.conversations || []
  const activeConv = ui.activeConv
  const messages = activeConv?.messages || []
  const thinking = activeConv?.thinking
  const hasConv = Boolean(activeConv && ui.activeConvId)

  const threadItems = convs.length
    ? convs.map(c => `
        <div class="spec-thread-row${c.id === ui.activeConvId ? ' active' : ''}">
          <button type="button" class="spec-thread-item" data-spec-conv="${esc(c.id)}">
            <span class="spec-thread-title">${esc(c.title || '新对话')}</span>
            <span class="spec-thread-sub">${esc(assistantNames[c.engine] || c.engine)}</span>
          </button>
          <button type="button" class="spec-thread-del" data-spec-del-conv="${esc(c.id)}" title="删除此对话" aria-label="删除对话 ${esc(c.title || '新对话')}">${icon('trash')}</button>
        </div>
      `).join('')
    : '<p class="meta" style="padding: 14px 8px; text-align: center;">暂无历史对话，直接提问或拖入合同即可开始。</p>'

  const disabledBanner = !detail.enabled
    ? `<div class="spec-banner">
         <span>「${esc(detail.name)}」当前未启用，启用后即可发起独立隔离对话。</span>
         <button type="button" class="btn primary" data-spec-enable-now="${esc(detail.id)}">立即启用</button>
       </div>`
    : ''

  const learningBanner = ui.learning?.active
    ? `<div class="spec-banner">
         <div class="spec-thinking" style="border:none;background:transparent;padding:0;">
           <span class="spec-pulse"></span>
           <span>${esc(ui.learning.stageLabel)}</span>
         </div>
         <button type="button" class="btn" data-spec-learn-cancel>取消</button>
       </div>`
    : ''

  const totalDocs = (detail.knowledgeFilled || 0) + (detail.customKnowledgeCount || 0)
  const onboardingHint = detail.enabled && !ui.learning?.active && !ui.grill?.active && totalDocs === 0
    ? `<div class="spec-banner">
         <span>可以直接拖入合同提问；也可以花 1 分钟建档或上传公司标准模板，让建议贴合你的城市与业务。</span>
         <div class="spec-actions-row">
           <button type="button" class="btn primary" data-spec-grill-start>5 轮智能建档</button>
           <button type="button" class="btn" data-spec-tab="config">上传 / 管理知识包</button>
         </div>
       </div>`
    : ''

  let feedBody = ''
  if (ui.grill?.active) {
    feedBody = renderGrillCard(detail, ui.grill)
  } else if (!hasConv || messages.length === 0) {
    const starters = (detail.starterPrompts || []).map(prompt => `
      <button type="button" class="spec-starter-btn" data-spec-starter="${esc(prompt)}">${esc(prompt)}</button>
    `).join('')
    feedBody = `
      <div class="spec-empty-stage">
        <div class="spec-empty-head">
          <div class="spec-icon-box accent-${esc(detail.accent || 'fjord')}">${icon(detail.icon || 'scale')}</div>
          <div>
            <h2>${esc(detail.name)}</h2>
            <p>${esc(detail.description)}</p>
          </div>
        </div>
        <div class="spec-starters">${starters}</div>
      </div>
    `
  } else {
    feedBody = messages.map(m => {
      const roleCls = m.sender === 'boss' ? 'boss' : m.sender === 'system' ? 'system' : 'assistant'
      const label = m.sender === 'boss' ? '我' : m.sender === 'system' ? '提示' : detail.shortName
      const bodyHtml = m.sender === 'boss' ? esc(m.text) : rich(m.text)
      const copyBtn = m.sender === 'assistant'
        ? `<button type="button" class="quiet" style="min-height:24px;padding:2px 6px;font-size:12px;" data-spec-copy="${esc(m.id)}">复制</button>`
        : ''
      return `
        <article class="spec-msg ${roleCls}">
          <div class="spec-msg-head"><span>${esc(label)}</span><span>${esc(stamp(m.createdAt))}</span>${copyBtn}</div>
          <div class="spec-msg-bubble">${bodyHtml}</div>
        </article>
      `
    }).join('')
    if (thinking?.active) {
      feedBody += renderSpecialistThinkingHtml(thinking)
    }
  }

  const engineControl = hasConv
    ? `<span class="spec-pill">引擎：${esc(assistantNames[activeConv.engine] || activeConv.engine)}</span>`
    : `<select id="spec-new-engine" class="spec-engine-select" aria-label="本次对话引擎">
         ${ENGINE_OPTIONS.map(([val, label]) => `<option value="${val}"${ui.selectedEngine === val ? ' selected' : ''}>${esc(label)}</option>`).join('')}
       </select>`

  const boundMcpBadge = detail.optionalMcpIds?.length
    ? `<span class="spec-pill ok">已绑定 ${detail.optionalMcpIds.length} 个 MCP</span>`
    : ''

  const pendingAttachHtml = ui.pendingFiles.length
    ? `<div class="spec-attach-list">
         ${ui.pendingFiles.map(f => `
           <span class="spec-attach-pill" title="${esc(f.name)}">
             ${icon('file')}
             <span class="spec-attach-name">${esc(f.name)}</span>
             <span class="spec-attach-size">${fmtKb(f.size)}</span>
             <button type="button" class="spec-attach-remove" data-spec-remove-attach="${esc(f.id)}" title="移除附件" aria-label="移除 ${esc(f.name)}">${icon('x')}</button>
           </span>
         `).join('')}
       </div>`
    : ''

  return `
    <div class="spec-workspace">
      <aside class="spec-rail" aria-label="专业助手对话列表">
        <div class="spec-rail-head">
          <button type="button" class="btn primary" id="spec-new-thread">${icon('plus')}<span>新建对话</span></button>
          <div class="spec-rail-meta">
            <span>知识包 ${detail.knowledgeFilled}/${detail.knowledgeTotal}${detail.customKnowledgeCount ? ` +${detail.customKnowledgeCount}` : ''}</span>
            <span>${convs.length} 个会话</span>
          </div>
        </div>
        <div class="spec-thread-list" id="spec-thread-list">${threadItems}</div>
        <div class="spec-rail-foot">${icon('shield')}<span>上下文完全隔离</span></div>
      </aside>
      <div class="spec-chat-pane">
        ${disabledBanner}
        ${learningBanner}
        ${onboardingHint}
        <div class="spec-feed" id="spec-feed">
          <div class="spec-feed-inner" id="spec-feed-inner">${feedBody}</div>
        </div>
        <div class="spec-composer-wrap">
          <form class="spec-composer" id="spec-chat-form">
            <input type="file" id="spec-chat-file-input" multiple accept=".docx,.xlsx,.md,.txt,.csv,.tsv,.json,.yaml,.yml,.xml,.html,.htm,.png,.jpg,.jpeg,.webp,.gif" hidden>
            ${pendingAttachHtml}
            <textarea id="spec-chat-input" rows="2" placeholder="${detail.enabled ? `向「${esc(detail.shortName)}」提问，或直接拖入 / 粘贴 Word 合同（.docx）、Excel 报价表（.xlsx）或合同截图…` : '请先启用该专业助手…'}"${detail.enabled ? '' : ' disabled'}></textarea>
            <div class="spec-composer-bar">
              <div class="spec-composer-left">
                <button type="button" class="spec-attach-btn" id="spec-chat-attach-btn"${!detail.enabled || ui.sending ? ' disabled' : ''}>${icon('file')}<span>添加文件</span></button>
                ${engineControl}
                ${boundMcpBadge}
              </div>
              <div class="spec-composer-left">
                <span class="meta">支持 .docx / .xlsx / 文本 / 截图</span>
                <button type="submit" class="btn primary" id="spec-send-btn"${!detail.enabled || ui.sending ? ' disabled' : ''}>发送</button>
              </div>
            </div>
          </form>
          <p class="spec-disclaimer">${esc(detail.disclaimer)}</p>
        </div>
      </div>
    </div>
  `
}

function currentDocMeta(detail) {
  if (ui.activeDocTab === 'custom-rules') {
    return {
      key: 'custom-rules',
      title: '老板补充规则',
      hint: '写入老板自己的硬性偏好或审批习惯（如“付款一律不接受超 30 天账期”），保存后下轮立即生效，上限 8 KB。',
      maxBytes: 8 * 1024,
      savedContent: detail.customRules || '',
      builtin: true,
      isCustomRules: true,
    }
  }
  const found = (detail.knowledge || []).find(d => d.name === ui.activeDocTab) || detail.knowledge?.[0]
  if (!found) {
    return {
      key: '01-公司画像.md',
      title: '01 · 公司画像',
      hint: '',
      maxBytes: 16 * 1024,
      savedContent: '',
      builtin: true,
      isCustomRules: false,
    }
  }
  return {
    key: found.name,
    title: found.title,
    hint: found.hint,
    maxBytes: found.maxBytes,
    savedContent: found.content || '',
    builtin: found.builtin !== false,
    isCustomRules: false,
  }
}

function renderKnowledgeSection(detail) {
  const builtinDocs = (detail.knowledge || []).filter(d => d.builtin !== false)
  const customDocs = (detail.knowledge || []).filter(d => d.builtin === false)
  const docMeta = currentDocMeta(detail)
  const draftValue = Object.hasOwn(ui.docDrafts, docMeta.key) ? ui.docDrafts[docMeta.key] : docMeta.savedContent
  const bytes = utf8Bytes(draftValue)
  const over = bytes > docMeta.maxBytes
  const hasAnyContent = (detail.knowledge || []).some(d => d.content.trim().length > 0) || Boolean((detail.customRules || '').trim())
  const canDeleteCurrent = !docMeta.builtin || Boolean(docMeta.savedContent.trim()) || Boolean(draftValue.trim())

  const coreTabs = [
    ...builtinDocs.map(d => ({ key: d.name, label: d.title, filled: d.content.trim().length > 0 })),
    { key: 'custom-rules', label: '老板补充规则', filled: Boolean((detail.customRules || '').trim()) },
  ]

  const customTabsHtml = customDocs.length
    ? `<div class="spec-doc-group">
         <span class="spec-doc-group-label">自传与自定义文档（${customDocs.length} / 20 · 可随时删除）</span>
         <div class="spec-doc-tabs" role="tablist">
           ${customDocs.map(d => `
             <button type="button" data-spec-doc-tab="${esc(d.name)}" aria-pressed="${docMeta.key === d.name}">
               <span class="spec-doc-dot filled"></span>
               <span>${esc(d.title)}</span>
             </button>
           `).join('')}
         </div>
       </div>`
    : '<p class="meta">还没有自传公司资料。可直接点右上角「上传 Word/Excel/文档」导入公司合同模板、保密协议、员工手册或制度文档。</p>'

  return `
    <section class="spec-section-card">
      <div class="spec-section-head">
        <div>
          <h3>隔离知识包与自传资料</h3>
          <p>每份文档都可以自由编辑、清空或删除；每次修改自动刷新会话指纹，下轮对话立即按最新资料生效。</p>
        </div>
        <div class="spec-actions-row">
          <input type="file" id="spec-doc-upload-input" accept=".docx,.xlsx,.md,.txt,.csv,.tsv,.json,.yaml,.yml,.xml,.html,.htm" hidden>
          <button type="button" class="btn" id="spec-doc-create">${icon('plus')}<span>新建文档</span></button>
          <button type="button" class="btn" id="spec-doc-upload">${icon('file')}<span>上传 Word/Excel/文档</span></button>
          <button type="button" class="btn danger-subtle" id="spec-doc-reset-all"${hasAnyContent ? '' : ' disabled'}>${icon('trash')}<span>重置全部知识包</span></button>
        </div>
      </div>

      <div class="spec-doc-group">
        <span class="spec-doc-group-label">核心档案与规则（3 份内置知识包 + 老板规则）</span>
        <div class="spec-doc-tabs" role="tablist">
          ${coreTabs.map(t => `
            <button type="button" data-spec-doc-tab="${esc(t.key)}" aria-pressed="${docMeta.key === t.key}">
              <span class="spec-doc-dot${t.filled ? ' filled' : ''}"></span>
              <span>${esc(t.label)}</span>
            </button>
          `).join('')}
        </div>
      </div>

      ${customTabsHtml}

      <div class="spec-doc-toolbar">
        <span>${esc(docMeta.hint)}</span>
        <span class="spec-byte-meter${over ? ' over' : ''}" id="spec-byte-meter">${fmtKb(bytes)} / ${fmtKb(docMeta.maxBytes)}</span>
      </div>
      ${ui.docPreview
        ? `<article class="spec-doc-preview" id="spec-doc-preview">${draftValue.trim() ? rich(draftValue) : '<p class="meta">当前文档为空。</p>'}</article>`
        : `<textarea class="spec-doc-textarea" id="spec-doc-editor" spellcheck="false" placeholder="输入 Markdown 内容，或清空保存以移除此文档内容…">${esc(draftValue)}</textarea>`
      }
      <div class="spec-doc-footer">
        <button type="button" class="btn danger-subtle" id="spec-delete-doc"${canDeleteCurrent ? '' : ' disabled'}>
          ${icon('trash')}<span>${docMeta.builtin ? '清空此文档' : '删除此文档'}</span>
        </button>
        <div class="spec-actions-row">
          <button type="button" class="btn" id="spec-toggle-preview">${ui.docPreview ? '返回编辑' : '预览排版'}</button>
          <button type="button" class="btn primary" id="spec-save-doc"${over ? ' disabled' : ''}>保存当前文档</button>
        </div>
      </div>
    </section>
  `
}

function renderProfileSection(detail) {
  const answers = detail.profile?.answers || {}
  const profileFields = (detail.onboarding?.questions || []).map(q => `
    <label class="spec-field">
      <span>${esc(q.label)}</span>
      <input type="text" name="q_${esc(q.id)}" value="${esc(answers[q.id] || '')}" placeholder="${esc(q.placeholder || '')}" maxlength="500">
    </label>
  `).join('')

  return `
    ${ui.grill?.active ? renderGrillCard(detail, ui.grill) : ''}
    <section class="spec-section-card">
      <div class="spec-section-head">
        <div>
          <h3>企业建档与国家官方法源学习</h3>
          <p>可选填 5 项基本情况，让法务/财务按你的城市与行业给出更精准的口径；如全部留空保存会自动清空「01 · 公司画像」。</p>
        </div>
        <div class="spec-actions-row">
          ${statusPill(detail)}
          ${!ui.grill?.active ? '<button type="button" class="btn" data-spec-grill-start>启动 5 轮引导建档</button>' : ''}
        </div>
      </div>
      ${renderLearningBar(detail, ui.learning)}
      <form id="spec-profile-form">
        <div class="spec-form-grid">
          ${profileFields}
          <label class="spec-field full">
            <span>公司参考资料目录（可选，仅作本地画像备注，绝不上传或外发）</span>
            <input type="text" name="localDocsPath" value="${esc(detail.profile?.localDocsPath || '')}" placeholder="例如：D:\\公司制度\\合同模板" maxlength="512">
          </label>
        </div>
        <div class="spec-actions-row" style="margin-top: 14px;">
          <button type="submit" class="btn primary" id="spec-save-profile">保存公司画像</button>
        </div>
      </form>
    </section>
  `
}

function renderRuntimeSection(detail) {
  const mcpList = (ui.availableMcps || []).length
    ? ui.availableMcps.map(m => {
        const checked = (detail.optionalMcpIds || []).includes(m.id)
        return `<label class="spec-mcp-row">
          <input type="checkbox" name="spec_mcp" value="${esc(m.id)}"${checked ? ' checked' : ''}>
          <div class="spec-mcp-info">
            <strong>${esc(m.name)}</strong>
            <span>${esc(m.source)} · ${esc(m.detail)}</span>
          </div>
        </label>`
      }).join('')
    : '<p class="meta">当前没有可绑定的外部 MCP。飞书云文档 MCP 或 OfficeCLI 加载后会出现在这里。</p>'

  const office = ui.officeStatus
  const officeBox = office
    ? `<div class="spec-office-box">
         <div>
           <strong style="display:block;color:var(--text);margin-bottom:3px;">本机 OfficeCLI 文档引擎（可选扩展）</strong>
           ${office.available
             ? `<span>已就绪（<code>${esc(office.version || 'OfficeCLI')}</code> · 来源：${esc(office.source)}）。勾选上方「本机 Office 文档工具 (OfficeCLI)」后，可直接生成 <code>.kairo-draft</code> 修订副本。</span>`
             : `<span>审阅 Word（.docx）/ Excel（.xlsx）合同与上传知识包已原生内置免安装；仅在需要输出带批注的 <code>.kairo-draft</code> 修订副本时才需安装：${esc(office.installHint)}</span>`
           }
         </div>
         <span class="spec-pill ${office.available ? 'ok' : 'muted'}">${office.available ? '已检测' : '可选'}</span>
       </div>`
    : ''

  return `
    <section class="spec-section-card">
      <div class="spec-section-head">
        <div>
          <h3>运行引擎、开关与工具隔离绑定</h3>
          <p>修改配置后，下一次对话会自动刷新隔离会话指纹，旧 CLI 上下文绝不残留。</p>
        </div>
      </div>
      <div class="spec-card-toggles">
        <label class="spec-switch">
          <input type="checkbox" id="spec-cfg-enabled"${detail.enabled ? ' checked' : ''}>
          <span>启用「${esc(detail.name)}」</span>
        </label>
        <label class="spec-switch">
          <input type="checkbox" id="spec-cfg-pinned"${detail.pinned ? ' checked' : ''}${detail.enabled ? '' : ' disabled'}>
          <span>置顶到左侧栏</span>
        </label>
      </div>
      <div class="spec-field">
        <span>默认推理引擎（新建对话默认使用，也可在对话时临时切换）</span>
        <div class="spec-engine-pills" id="spec-engine-pills">
          ${ENGINE_OPTIONS.map(([val, label]) => `
            <button type="button" class="spec-engine-pill" data-spec-engine="${val}" aria-pressed="${detail.engine === val}">${esc(label)}</button>
          `).join('')}
        </div>
      </div>
      <div class="spec-field">
        <span>按需绑定 MCP 工具（默认全关；仅勾选的 MCP 会暴露给本助手，零继承全局技能）</span>
        <div class="spec-mcp-list" id="spec-mcp-list">${mcpList}</div>
      </div>
      ${officeBox}
      <div class="spec-actions-row">
        <button type="button" class="btn primary" id="spec-save-runtime">保存引擎与工具配置</button>
      </div>
    </section>

    <section class="spec-section-card">
      <div class="spec-section-head">
        <div>
          <h3>快捷提问卡片（可自定义）</h3>
          <p>每行一条（1~8 条），显示在新建对话的空状态页面，点击即可填入输入框。</p>
        </div>
      </div>
      <textarea id="spec-starters-editor" rows="5" placeholder="每行一条快捷提问…">${esc((detail.starterPrompts || []).join('\n'))}</textarea>
      <div class="spec-actions-row">
        <button type="button" class="btn" id="spec-reset-starters">恢复默认提问</button>
        <button type="button" class="btn primary" id="spec-save-starters">保存快捷提问</button>
      </div>
    </section>

    <section class="spec-section-card">
      <details class="spec-details">
        <summary>查看内置 2026 实战方法论（role.md · workflow.md）</summary>
        <pre>${esc(detail.role)}\n\n---\n\n${esc(detail.workflow)}</pre>
      </details>
    </section>
  `
}

function renderConfigWorkspace(detail) {
  const sec = ui.configSection || 'knowledge'
  const knowledgeBadge = `${detail.knowledgeFilled}/${detail.knowledgeTotal}${detail.customKnowledgeCount ? ` +${detail.customKnowledgeCount}` : ''}`
  const body = sec === 'profile'
    ? renderProfileSection(detail)
    : sec === 'runtime'
      ? renderRuntimeSection(detail)
      : renderKnowledgeSection(detail)

  return `
    <div class="spec-config-scroll">
      <div class="spec-config-stack">
        <div class="spec-subtabs" role="tablist" aria-label="专业助手配置分区">
          <button type="button" data-spec-cfg-sec="knowledge" aria-pressed="${sec === 'knowledge'}">
            <span>知识包与资料</span>
            <span class="spec-subtab-badge">${esc(knowledgeBadge)}</span>
          </button>
          <button type="button" data-spec-cfg-sec="profile" aria-pressed="${sec === 'profile'}">
            <span>建档与联网学习</span>
            ${detail.profile?.lastError ? '<span class="spec-subtab-badge" style="color:var(--red);">需重试</span>' : ''}
          </button>
          <button type="button" data-spec-cfg-sec="runtime" aria-pressed="${sec === 'runtime'}">
            <span>引擎与工具</span>
          </button>
        </div>
        ${body}
      </div>
    </div>
  `
}

function renderActiveView() {
  if (state.view !== 'specialists') return
  updateHeaderBar()
  if (!ui.activeId) {
    renderHub(state.data?.specialists || [])
    return
  }
  const root = $('view-specialists')
  if (!root) return
  if (!ui.detail || ui.detail.id !== ui.activeId) {
    root.innerHTML = '<div class="spec-hub-scroll"><p class="empty">正在载入专业助手工作台…</p></div>'
    return
  }
  const prevInput = $('spec-chat-input')
  const draftText = prevInput ? prevInput.value : ''
  const hadFocus = prevInput && document.activeElement === prevInput
  const prevGrill = $('spec-grill-input')
  const grillDraft = prevGrill ? prevGrill.value : ''
  const grillPrevQid = prevGrill?.dataset?.qid || ''
  const grillHadFocus = prevGrill && document.activeElement === prevGrill

  root.innerHTML = ui.tab === 'config'
    ? renderConfigWorkspace(ui.detail)
    : renderChatWorkspace(ui.detail)

  if (ui.tab === 'chat') {
    const nextInput = $('spec-chat-input')
    if (nextInput && draftText) {
      nextInput.value = draftText
      if (hadFocus) nextInput.focus()
    }
    const feed = $('spec-feed')
    if (feed && ui.activeConv?.messages?.length && !ui.grill?.active) {
      feed.scrollTop = feed.scrollHeight
    }
  }
  const nextGrill = $('spec-grill-input')
  if (nextGrill && grillHadFocus && grillDraft && grillPrevQid && nextGrill.dataset.qid === grillPrevQid) {
    nextGrill.value = grillDraft
    nextGrill.focus()
  }
}

async function loadSpecialistDetail(id, { silent = false } = {}) {
  const token = ++ui.loadToken
  const convToken = ++ui.convToken
  if (!silent) ui.loadingDetail = true
  try {
    const data = await api(`/api/specialists/${encodeURIComponent(id)}`)
    if (token !== ui.loadToken || ui.activeId !== id) return
    ui.detail = data.specialist
    ui.grill = data.grill || null
    ui.learning = data.learning || null
    ui.officeStatus = data.officeStatus || null
    ui.conversations = data.conversations || []
    ui.availableMcps = data.availableMcps || []
    if (ui.activeDocTab !== 'custom-rules' && !(ui.detail.knowledge || []).some(d => d.name === ui.activeDocTab)) {
      ui.activeDocTab = '01-公司画像.md'
    }
    if (!ui.activeConvId && !ui.engineDirty) {
      ui.selectedEngine = data.specialist.engine || 'default'
    }
    if (ui.activeConvId && !ui.conversations.some(c => c.id === ui.activeConvId)) {
      ui.activeConvId = ''
      ui.activeConv = null
      ui.pendingFiles = []
    }
    const targetConvId = ui.activeConvId
    if (targetConvId) {
      const conv = await api(`/api/specialists/${encodeURIComponent(id)}/conversations/${encodeURIComponent(targetConvId)}`)
      if (token !== ui.loadToken || convToken !== ui.convToken || ui.activeId !== id || ui.activeConvId !== targetConvId || conv.id !== targetConvId) return
      ui.activeConv = conv
    }
    renderActiveView()
  } catch (err) {
    if (!silent) toast(err.message || '载入专业助手失败', 'error')
  } finally {
    ui.loadingDetail = false
  }
}

async function selectConversation(convId) {
  const convToken = ++ui.convToken
  ui.activeConvId = convId || ''
  ui.activeConv = null
  ui.pendingFiles = []
  ui.engineDirty = false
  const box = $('spec-chat-input')
  if (box) box.value = ''
  if (!convId) {
    ui.selectedEngine = ui.detail?.engine || 'default'
    renderActiveView()
    $('spec-chat-input')?.focus()
    return
  }
  const id = ui.activeId
  try {
    const conv = await api(`/api/specialists/${encodeURIComponent(id)}/conversations/${encodeURIComponent(convId)}`)
    if (convToken !== ui.convToken || ui.activeId !== id || ui.activeConvId !== convId || conv.id !== convId) return
    ui.activeConv = conv
    renderActiveView()
  } catch (err) {
    toast(err.message || '载入对话失败', 'error')
  }
}

async function sendSpecialistMessage() {
  const box = $('spec-chat-input')
  if (!box || !ui.activeId || ui.sending) return
  const text = box.value.trim()
  const attachments = ui.pendingFiles.map(f => ({ name: f.name, contentBase64: f.contentBase64 }))
  if (!text && !attachments.length) return
  const targetId = ui.activeId
  const targetConvId = ui.activeConvId
  ui.sending = true
  const sendBtn = $('spec-send-btn')
  if (sendBtn) sendBtn.disabled = true
  try {
    if (!targetConvId) {
      const engineEl = $('spec-new-engine')
      const engine = engineEl ? engineEl.value : (ui.selectedEngine || ui.detail?.engine || 'default')
      const res = await api(`/api/specialists/${encodeURIComponent(targetId)}/conversations`, {
        method: 'POST',
        body: { text, engine, ...(attachments.length ? { attachments } : {}) },
        timeoutMs: 30000,
      })
      if (ui.activeId !== targetId) return
      const liveBox = $('spec-chat-input')
      if (liveBox) liveBox.value = ''
      ui.pendingFiles = []
      ui.engineDirty = false
      ui.activeConvId = res.id
      await loadSpecialistDetail(targetId, { silent: true })
    } else {
      await api(`/api/specialists/${encodeURIComponent(targetId)}/conversations/${encodeURIComponent(targetConvId)}/chat`, {
        method: 'POST',
        body: { text, ...(attachments.length ? { attachments } : {}) },
        timeoutMs: 30000,
      })
      if (ui.activeId !== targetId || ui.activeConvId !== targetConvId) return
      const liveBox = $('spec-chat-input')
      if (liveBox) liveBox.value = ''
      ui.pendingFiles = []
      await selectConversation(targetConvId)
    }
  } catch (err) {
    toast(err.message || '发送失败', 'error')
  } finally {
    ui.sending = false
    const btn = $('spec-send-btn')
    if (btn && ui.detail?.enabled) btn.disabled = false
  }
}

async function patchConfig(id, patch, successMsg) {
  const res = await api(`/api/specialists/${encodeURIComponent(id)}/config`, {
    method: 'PATCH',
    body: patch,
  })
  if (ui.activeId === id) {
    ui.detail = res.specialist
    ui.selectedEngine = res.specialist.engine
  }
  if (successMsg) toast(successMsg, 'success')
  return res
}

function setActiveSpecialist(id, { tab = 'chat', resetConv = false } = {}) {
  const changed = ui.activeId !== id
  ui.activeId = id || ''
  if (changed) {
    ++ui.loadToken
    ++ui.convToken
    ui.detail = null
    ui.grill = null
    ui.learning = null
    ui.officeStatus = null
    ui.conversations = []
    ui.activeConvId = ''
    ui.activeConv = null
    ui.engineDirty = false
    ui.docDrafts = {}
    ui.docDirty = false
    ui.docPreview = false
    ui.pendingFiles = []
    ui.activeDocTab = '01-公司画像.md'
    ui.tab = tab
    ui.configSection = 'knowledge'
  } else {
    if (tab === 'config' || tab === 'chat') ui.tab = tab
    if (resetConv) {
      ++ui.convToken
      ui.activeConvId = ''
      ui.activeConv = null
      ui.engineDirty = false
      ui.pendingFiles = []
    }
  }
  renderPinnedSidebar(state.data?.specialists || [])
  renderActiveView()
  if (ui.activeId) {
    void loadSpecialistDetail(ui.activeId)
  }
}

function stashCurrentDocDraftIfDirty() {
  if (!ui.detail) return
  const editor = $('spec-doc-editor')
  if (!editor) return
  const meta = currentDocMeta(ui.detail)
  if (editor.value !== meta.savedContent) {
    ui.docDrafts[meta.key] = editor.value
  } else {
    delete ui.docDrafts[meta.key]
  }
}

function renderSpecialists(d) {
  renderPinnedSidebar(d?.specialists || [])
  if (state.view !== 'specialists') return
  if (!ui.activeId) {
    renderActiveView()
  } else if (!ui.detail || ui.detail.id !== ui.activeId) {
    void loadSpecialistDetail(ui.activeId, { silent: true })
  } else {
    updateHeaderBar()
  }
}

const SPEC_PHASE_LABELS = {
  queued: '排队中',
  thinking: '思考中',
  executing: '执行中',
  editing: '编写中',
  verifying: '核验中',
  delivering: '生成回复中',
}
function renderSpecialistThinkingInner(thinking) {
  const since = Number(thinking.startedAt) || Date.now()
  const elapsed = Math.max(0, Math.floor((Date.now() - since) / 1000)) + ' 秒'
  const lastAt = Number(thinking.lastActivityAt) || 0
  const ago = lastAt ? Math.max(0, Math.floor((Date.now() - lastAt) / 1000)) : -1
  const actText = ago < 0 ? '' : (ago <= 3 ? '· 刚收到进展' : `· ${ago} 秒前有活动`)
  const phaseLabel = SPEC_PHASE_LABELS[thinking.phase] || '分析中'
  const stepsHtml = Array.isArray(thinking.steps) && thinking.steps.length
    ? `<ul class="progress-steps" style="margin:6px 0 0 18px;">${thinking.steps.map(s => `<li>${esc(s)}</li>`).join('')}</ul>`
    : ''
  return `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
      <span class="spec-pulse"></span>
      <span><b>${esc(phaseLabel)}</b> · <span id="spec-thinking-elapsed" data-since="${since}">${esc(elapsed)}</span>${lastAt ? ` <span class="meta" id="spec-thinking-activity" data-last="${lastAt}">${esc(actText)}</span>` : ''}</span>
    </div>
    <div style="margin-top:4px;">${esc(thinking.stage || '正在分析…')}</div>${stepsHtml}`
}
function renderSpecialistThinkingHtml(thinking) {
  return `<div class="spec-thinking" id="spec-thinking-bubble" style="display:block;">${renderSpecialistThinkingInner(thinking)}</div>`
}
function patchSpecialistThinking(conversationId, thinking) {
  if (state.view !== 'specialists' || ui.tab !== 'chat') return
  const activeConv = ui.activeConv
  if (!activeConv || activeConv.id !== conversationId) return
  activeConv.thinking = thinking
  const el = $('spec-thinking-bubble')
  if (el) {
    el.innerHTML = renderSpecialistThinkingInner(thinking)
    return
  }
  renderActiveView()
}
function onSpecialistsSseUpdate() {
  if (state.view !== 'specialists') return
  if (!ui.activeId) return
  if (ui.tab === 'chat' || ui.learning?.active) {
    void loadSpecialistDetail(ui.activeId, { silent: true })
  }
}

function bindSpecialistEvents({ openSpecialist, refreshState }) {
  document.addEventListener('click', async e => {
    const pinBtn = e.target.closest('[data-specialist-open]')
    if (pinBtn) {
      openSpecialist(pinBtn.dataset.specialistOpen, true, 'chat')
      return
    }
    if (e.target.closest('[data-spec-back]')) {
      openSpecialist('', true, 'chat')
      return
    }
    const openCfgBtn = e.target.closest('[data-spec-open-config]')
    if (openCfgBtn) {
      ui.configSection = 'knowledge'
      openSpecialist(openCfgBtn.dataset.specOpenConfig, true, 'config')
      return
    }
    const tabBtn = e.target.closest('[data-spec-tab]')
    if (tabBtn && ui.activeId) {
      ui.tab = tabBtn.dataset.specTab
      renderActiveView()
      return
    }
    const cfgSecBtn = e.target.closest('[data-spec-cfg-sec]')
    if (cfgSecBtn && ui.detail) {
      stashCurrentDocDraftIfDirty()
      ui.configSection = cfgSecBtn.dataset.specCfgSec
      renderActiveView()
      return
    }
    const enterBtn = e.target.closest('[data-spec-enter]')
    if (enterBtn) {
      const id = enterBtn.dataset.specEnter
      const isEnabled = enterBtn.dataset.enabled === '1'
      await busy(enterBtn, async () => {
        if (!isEnabled) {
          await patchConfig(id, { enabled: true, pinned: true }, '已启用并置顶到侧栏')
          await refreshState()
        }
        openSpecialist(id, true, 'chat')
      })
      return
    }
    const pinToggle = e.target.closest('[data-spec-toggle-pin]')
    if (pinToggle) {
      const id = pinToggle.dataset.specTogglePin
      const pinned = pinToggle.dataset.pinned === '1'
      await busy(pinToggle, async () => {
        await patchConfig(id, { pinned: !pinned }, pinned ? '已取消侧栏置顶' : '已置顶到侧栏')
        await refreshState()
      })
      return
    }
    const enableNow = e.target.closest('[data-spec-enable-now]')
    if (enableNow) {
      const id = enableNow.dataset.specEnableNow
      await busy(enableNow, async () => {
        await patchConfig(id, { enabled: true, pinned: true }, '已启用该专业助手')
        await refreshState()
        await loadSpecialistDetail(id, { silent: true })
      })
      return
    }

    // Chat file attachment controls
    if (e.target.closest('#spec-chat-attach-btn')) {
      $('spec-chat-file-input')?.click()
      return
    }
    const removeAttach = e.target.closest('[data-spec-remove-attach]')
    if (removeAttach) {
      const fid = removeAttach.dataset.specRemoveAttach
      ui.pendingFiles = ui.pendingFiles.filter(f => f.id !== fid)
      renderActiveView()
      return
    }

    // Delete specialist conversation
    const delConvBtn = e.target.closest('[data-spec-del-conv]')
    if (delConvBtn && ui.activeId) {
      const targetId = ui.activeId
      const convId = delConvBtn.dataset.specDelConv
      const conv = ui.conversations.find(c => c.id === convId)
      const ok = await askConfirm(
        '删除这段对话？',
        `将永久删除「${conv?.title || '该对话'}」的全部消息记录，不影响知识包与其他对话。`,
        '删除对话',
      )
      if (!ok || ui.activeId !== targetId) return
      try {
        const res = await api(`/api/specialists/${encodeURIComponent(targetId)}/conversations/${encodeURIComponent(convId)}`, {
          method: 'DELETE',
        })
        if (ui.activeId !== targetId) return
        if (ui.activeConvId === convId) {
          ++ui.convToken
          ui.activeConvId = ''
          ui.activeConv = null
          ui.pendingFiles = []
          ui.engineDirty = false
          const box = $('spec-chat-input')
          if (box) box.value = ''
        }
        if (res.specialist) ui.detail = res.specialist
        toast('对话已删除', 'success')
        await refreshState()
        if (ui.activeId === targetId) await loadSpecialistDetail(targetId, { silent: true })
      } catch (err) {
        toast(err.message || '删除对话失败', 'error')
      }
      return
    }

    // Knowledge Pack: Create custom doc / Upload file / Delete doc / Reset all
    if (e.target.closest('#spec-doc-create') && ui.detail) {
      const rawTitle = await askText('输入新知识文档名称（例如：标准销售合同模板、员工手册要点）：', '')
      if (rawTitle === null) return
      const title = rawTitle.trim()
      if (!title) {
        toast('请输入文档名称', 'warn')
        return
      }
      const btn = $('spec-doc-create')
      await busy(btn, async () => {
        const res = await api(`/api/specialists/${encodeURIComponent(ui.detail.id)}/knowledge/create`, {
          method: 'POST',
          body: { title },
        })
        ui.detail = res.specialist
        ui.activeDocTab = res.doc.name
        ui.docPreview = false
        delete ui.docDrafts[res.doc.name]
        toast(`已新建知识文档「${res.doc.title}」`, 'success')
        await refreshState()
        renderActiveView()
        $('spec-doc-editor')?.focus()
      })
      return
    }
    if (e.target.closest('#spec-doc-upload') && ui.detail) {
      $('spec-doc-upload-input')?.click()
      return
    }
    if (e.target.closest('#spec-delete-doc') && ui.detail) {
      const meta = currentDocMeta(ui.detail)
      const actionLabel = meta.builtin ? '清空此文档' : '删除此文档'
      const desc = meta.key === '01-公司画像.md'
        ? '清空「01 · 公司画像」会同时重置已填的公司建档字段，下次对话不再引用旧画像。确定继续？'
        : meta.builtin
          ? `清空「${meta.title}」后将从硬盘移除该文件内容，下次对话立刻生效。确定继续？`
          : `将永久删除自定义知识文档「${meta.title}」，删除后不可恢复。确定继续？`
      const ok = await askConfirm(`${actionLabel}？`, desc, actionLabel)
      if (!ok) return
      const btn = $('spec-delete-doc')
      await busy(btn, async () => {
        if (meta.isCustomRules) {
          await patchConfig(ui.detail.id, { customRules: '' }, '已清空老板补充规则')
        } else {
          const res = await api(`/api/specialists/${encodeURIComponent(ui.detail.id)}/knowledge/${encodeURIComponent(meta.key)}`, {
            method: 'DELETE',
          })
          ui.detail = res.specialist
          toast(meta.builtin ? `已清空「${meta.title}」` : `已删除知识文档「${meta.title}」`, 'success')
        }
        delete ui.docDrafts[meta.key]
        if (!meta.builtin) ui.activeDocTab = '01-公司画像.md'
        ui.docPreview = false
        ui.docDirty = false
        await refreshState()
        renderActiveView()
      })
      return
    }
    if (e.target.closest('#spec-doc-reset-all') && ui.detail) {
      const ok = await askConfirm(
        '重置全部知识包？',
        `将删除「${ui.detail.name}」的全部核心档案、自传文档、老板补充规则与建档信息，恢复为全新空白状态（不会删除历史对话）。`,
        '确认重置',
      )
      if (!ok) return
      const btn = $('spec-doc-reset-all')
      await busy(btn, async () => {
        const res = await api(`/api/specialists/${encodeURIComponent(ui.detail.id)}/knowledge/reset`, {
          method: 'POST',
          body: {},
        })
        ui.detail = res.specialist
        ui.grill = null
        ui.learning = null
        ui.docDrafts = {}
        ui.activeDocTab = '01-公司画像.md'
        ui.docPreview = false
        ui.docDirty = false
        toast('已清空全部知识包并重置建档状态', 'success')
        await refreshState()
        renderActiveView()
      })
      return
    }

    // P2: 5-Round Grill Wizard interactions
    const grillStart = e.target.closest('[data-spec-grill-start]')
    if (grillStart && ui.activeId) {
      await busy(grillStart, async () => {
        const res = await api(`/api/specialists/${encodeURIComponent(ui.activeId)}/grill/start`, { method: 'POST', body: {} })
        ui.grill = res.grill
        if (ui.tab === 'config') ui.configSection = 'profile'
        renderActiveView()
        $('spec-grill-input')?.focus()
      })
      return
    }
    const grillChip = e.target.closest('[data-spec-grill-chip]')
    if (grillChip) {
      const inputEl = $('spec-grill-input')
      if (inputEl) {
        const val = grillChip.dataset.specGrillChip || ''
        const cur = inputEl.value.trim()
        if (!cur) inputEl.value = val
        else if (!cur.includes(val)) inputEl.value = `${cur}、${val}`
        inputEl.focus()
      }
      return
    }
    const grillSkip = e.target.closest('[data-spec-grill-skip]')
    if (grillSkip && ui.activeId) {
      await busy(grillSkip, async () => {
        const res = await api(`/api/specialists/${encodeURIComponent(ui.activeId)}/grill/answer`, {
          method: 'POST',
          body: { skip: true },
        })
        ui.grill = res.completed ? null : res.grill
        if (res.specialist) ui.detail = res.specialist
        if (res.completed) {
          delete ui.docDrafts['01-公司画像.md']
          const hasProfile = Boolean(res.specialist?.knowledge?.[0]?.content?.trim())
          toast(
            hasProfile
              ? '公司画像已建档完成！可点击「一键联网学习」生成地区法规知识包'
              : '已跳过全部建档项（未写入空白模板，随时可在「建档与联网学习」补填）',
            'success',
          )
          await refreshState()
        }
        renderActiveView()
        $('spec-grill-input')?.focus()
      })
      return
    }
    const grillFinish = e.target.closest('[data-spec-grill-finish]')
    if (grillFinish && ui.activeId) {
      const targetId = ui.activeId
      await busy(grillFinish, async () => {
        const answer = ($('spec-grill-input')?.value || '').trim()
        const res = await api(`/api/specialists/${encodeURIComponent(targetId)}/grill/answer`, {
          method: 'POST',
          body: { answer, finishEarly: true },
        })
        if (ui.activeId !== targetId) return
        ui.grill = null
        if (res.specialist) ui.detail = res.specialist
        delete ui.docDrafts['01-公司画像.md']
        toast('公司画像已保存！正在启动脱敏自动学习…', 'success')
        const learnRes = await api(`/api/specialists/${encodeURIComponent(targetId)}/learn`, { method: 'POST', body: {} })
        if (ui.activeId !== targetId) return
        ui.learning = learnRes.learning
        await refreshState()
        renderActiveView()
      })
      return
    }
    const grillCancel = e.target.closest('[data-spec-grill-cancel]')
    if (grillCancel && ui.activeId) {
      await busy(grillCancel, async () => {
        await api(`/api/specialists/${encodeURIComponent(ui.activeId)}/grill/cancel`, { method: 'POST', body: {} })
        ui.grill = null
        await refreshState()
        renderActiveView()
      })
      return
    }

    // P2: Auto-learning actions
    const learnStart = e.target.closest('[data-spec-learn-start]')
    if (learnStart && ui.activeId) {
      const mode = learnStart.dataset.specLearnStart
      await busy(learnStart, async () => {
        const res = await api(`/api/specialists/${encodeURIComponent(ui.activeId)}/learn`, {
          method: 'POST',
          body: { offlineOnly: mode === 'offline' },
        })
        ui.learning = res.learning
        toast(mode === 'offline' ? '正在生成离线基线知识包…' : '已启动脱敏联网学习，正在直连国家官方法源核验…')
        renderActiveView()
      })
      return
    }
    const learnCancel = e.target.closest('[data-spec-learn-cancel]')
    if (learnCancel && ui.activeId) {
      await busy(learnCancel, async () => {
        await api(`/api/specialists/${encodeURIComponent(ui.activeId)}/learn/cancel`, { method: 'POST', body: {} })
        ui.learning = null
        toast('已取消本轮自动学习')
        await loadSpecialistDetail(ui.activeId, { silent: true })
      })
      return
    }

    if (e.target.closest('#spec-new-thread')) {
      await selectConversation('')
      return
    }
    const convBtn = e.target.closest('[data-spec-conv]')
    if (convBtn) {
      await selectConversation(convBtn.dataset.specConv)
      return
    }
    const starterBtn = e.target.closest('[data-spec-starter]')
    if (starterBtn) {
      const box = $('spec-chat-input')
      if (box && !box.disabled) {
        box.value = starterBtn.dataset.specStarter
        box.focus()
      }
      return
    }
    const copyBtn = e.target.closest('[data-spec-copy]')
    if (copyBtn) {
      const m = ui.activeConv?.messages?.find(x => x.id === copyBtn.dataset.specCopy)
      if (m) {
        try {
          await navigator.clipboard.writeText(m.text)
          toast('已复制回复内容')
        } catch {
          toast('复制失败，请手动选中复制', 'error')
        }
      }
      return
    }
    const enginePill = e.target.closest('[data-spec-engine]')
    if (enginePill && ui.detail) {
      const next = enginePill.dataset.specEngine
      $('spec-engine-pills')?.querySelectorAll('[data-spec-engine]').forEach(b => {
        b.setAttribute('aria-pressed', String(b.dataset.specEngine === next))
      })
      return
    }
    if (e.target.closest('#spec-save-runtime') && ui.detail) {
      const btn = $('spec-save-runtime')
      await busy(btn, async () => {
        const enabled = Boolean($('spec-cfg-enabled')?.checked)
        const pinned = enabled && Boolean($('spec-cfg-pinned')?.checked)
        const activeEngineBtn = $('spec-engine-pills')?.querySelector('[aria-pressed="true"]')
        const engine = activeEngineBtn?.dataset.specEngine || ui.detail.engine
        const optionalMcpIds = [...document.querySelectorAll('#spec-mcp-list input[name="spec_mcp"]:checked')].map(el => el.value)
        await patchConfig(ui.detail.id, { enabled, pinned, engine, optionalMcpIds }, '运行引擎与工具绑定已保存')
        await refreshState()
        await loadSpecialistDetail(ui.detail.id, { silent: true })
      })
      return
    }
    const docTabBtn = e.target.closest('[data-spec-doc-tab]')
    if (docTabBtn && ui.detail) {
      stashCurrentDocDraftIfDirty()
      ui.activeDocTab = docTabBtn.dataset.specDocTab
      ui.docPreview = false
      renderActiveView()
      return
    }
    if (e.target.closest('#spec-toggle-preview') && ui.detail) {
      stashCurrentDocDraftIfDirty()
      ui.docPreview = !ui.docPreview
      renderActiveView()
      return
    }
    if (e.target.closest('#spec-save-doc') && ui.detail) {
      const btn = $('spec-save-doc')
      await busy(btn, async () => {
        const meta = currentDocMeta(ui.detail)
        const editor = $('spec-doc-editor')
        const content = editor ? editor.value : (ui.docDrafts[meta.key] ?? meta.savedContent)
        const cleared = !content.trim()
        if (meta.isCustomRules) {
          await patchConfig(ui.detail.id, { customRules: content }, cleared ? '已清空老板补充规则' : '补充规则已保存，下次对话立即生效')
        } else {
          const res = await api(`/api/specialists/${encodeURIComponent(ui.detail.id)}/knowledge/${encodeURIComponent(meta.key)}`, {
            method: 'PUT',
            body: { content },
          })
          ui.detail = res.specialist
          if (cleared && !meta.builtin) ui.activeDocTab = '01-公司画像.md'
          toast(
            cleared
              ? (meta.builtin ? `已清空「${meta.title}」` : `已删除知识文档「${meta.title}」`)
              : `「${meta.title}」已保存，下次对话立即生效`,
            'success',
          )
        }
        delete ui.docDrafts[meta.key]
        ui.docDirty = false
        await refreshState()
        renderActiveView()
      })
      return
    }
    if (e.target.closest('#spec-reset-starters') && ui.detail) {
      const el = $('spec-starters-editor')
      if (el) el.value = (ui.detail.defaultStarterPrompts || []).join('\n')
      return
    }
    if (e.target.closest('#spec-save-starters') && ui.detail) {
      const btn = $('spec-save-starters')
      await busy(btn, async () => {
        const lines = ($('spec-starters-editor')?.value || '')
          .split(/\r?\n/)
          .map(s => s.trim())
          .filter(Boolean)
        if (!lines.length || lines.length > 8) {
          throw new Error('请填写 1 至 8 条快捷提问（每行一条）')
        }
        await patchConfig(ui.detail.id, { starterPrompts: lines }, '快捷提问已保存')
        await refreshState()
        renderActiveView()
      })
    }
  })

  document.addEventListener('change', async e => {
    const toggle = e.target.closest('[data-spec-toggle-enabled]')
    if (toggle) {
      const id = toggle.dataset.specToggleEnabled
      const next = toggle.checked
      toggle.disabled = true
      try {
        await patchConfig(id, { enabled: next }, next ? '已启用并置顶到侧栏' : '已停用该专业助手')
        await refreshState()
      } catch (err) {
        toggle.checked = !next
        toast(err.message || '切换失败', 'error')
      } finally {
        toggle.disabled = false
      }
      return
    }
    if (e.target.id === 'spec-new-engine') {
      ui.selectedEngine = e.target.value
      ui.engineDirty = true
      return
    }
    if (e.target.id === 'spec-cfg-enabled') {
      const pinnedEl = $('spec-cfg-pinned')
      if (pinnedEl) {
        pinnedEl.disabled = !e.target.checked
        if (!e.target.checked) pinnedEl.checked = false
      }
      return
    }
    if (e.target.id === 'spec-chat-file-input') {
      const files = e.target.files
      await addChatAttachments(files)
      e.target.value = ''
      return
    }
    if (e.target.id === 'spec-doc-upload-input' && ui.detail) {
      const file = e.target.files?.[0]
      e.target.value = ''
      if (!file) return
      const err = validateSelectedFile(file, false)
      if (err) {
        toast(err, 'error')
        return
      }
      const targetId = ui.detail.id
      const btn = $('spec-doc-upload')
      await busy(btn, async () => {
        const contentBase64 = await readFileAsBase64(file)
        if (ui.activeId !== targetId) return
        const res = await api(`/api/specialists/${encodeURIComponent(targetId)}/knowledge/upload`, {
          method: 'POST',
          body: { fileName: file.name, contentBase64 },
          timeoutMs: 30000,
        })
        if (ui.activeId !== targetId) return
        ui.detail = res.specialist
        ui.activeDocTab = res.doc.name
        ui.docPreview = false
        delete ui.docDrafts[res.doc.name]
        toast(
          res.truncated
            ? `已导入「${res.doc.title}」（原文件较长，已截取前段存入知识包）`
            : `已导入知识文档「${res.doc.title}」，下轮对话自动生效`,
          'success',
        )
        await refreshState()
        if (ui.activeId === targetId) renderActiveView()
      })
    }
  })

  // Drag & drop files into chat composer
  document.addEventListener('dragover', e => {
    const composer = e.target?.closest?.('#spec-chat-form')
    if (!composer || !ui.detail?.enabled) return
    if (e.dataTransfer?.types?.includes('Files')) {
      e.preventDefault()
      composer.classList.add('drag-over')
    }
  })
  document.addEventListener('dragleave', e => {
    const composer = e.target?.closest?.('#spec-chat-form')
    if (composer && !composer.contains(e.relatedTarget)) {
      composer.classList.remove('drag-over')
    }
  })
  document.addEventListener('drop', async e => {
    const composer = e.target?.closest?.('#spec-chat-form')
    if (!composer) return
    composer.classList.remove('drag-over')
    if (!ui.detail?.enabled) return
    const files = e.dataTransfer?.files
    if (files?.length) {
      e.preventDefault()
      await addChatAttachments(files)
    }
  })

  // Paste screenshots or files directly into chat input
  document.addEventListener('paste', async e => {
    if (e.target?.id !== 'spec-chat-input' || !ui.detail?.enabled) return
    const items = [...(e.clipboardData?.files || [])]
    if (items.length) {
      e.preventDefault()
      await addChatAttachments(items)
    }
  })

  document.addEventListener('input', e => {
    if (e.target.id === 'spec-doc-editor' && ui.detail) {
      const meta = currentDocMeta(ui.detail)
      if (e.target.value !== meta.savedContent) {
        ui.docDrafts[meta.key] = e.target.value
        ui.docDirty = true
      } else {
        delete ui.docDrafts[meta.key]
        ui.docDirty = false
      }
      const bytes = utf8Bytes(e.target.value)
      const over = bytes > meta.maxBytes
      const meter = $('spec-byte-meter')
      if (meter) {
        meter.textContent = `${fmtKb(bytes)} / ${fmtKb(meta.maxBytes)}`
        meter.classList.toggle('over', over)
      }
      const saveBtn = $('spec-save-doc')
      if (saveBtn) saveBtn.disabled = over
      const delBtn = $('spec-delete-doc')
      if (delBtn && meta.builtin) delBtn.disabled = !e.target.value.trim() && !meta.savedContent.trim()
    }
  })

  document.addEventListener('submit', async e => {
    if (e.target.id === 'spec-chat-form') {
      e.preventDefault()
      await sendSpecialistMessage()
      return
    }
    if (e.target.id === 'spec-grill-form' && ui.activeId) {
      e.preventDefault()
      const targetId = ui.activeId
      const btn = $('spec-grill-next')
      await busy(btn, async () => {
        const answer = ($('spec-grill-input')?.value || '').trim()
        const res = await api(`/api/specialists/${encodeURIComponent(targetId)}/grill/answer`, {
          method: 'POST',
          body: { answer },
        })
        if (ui.activeId !== targetId) return
        ui.grill = res.completed ? null : res.grill
        if (res.specialist) ui.detail = res.specialist
        if (res.completed) {
          delete ui.docDrafts['01-公司画像.md']
          const hasProfile = Boolean(res.specialist?.knowledge?.[0]?.content?.trim())
          if (hasProfile) {
            toast('5 轮建档完成！正在自动脱敏并直连官方法源学习…', 'success')
            const learnRes = await api(`/api/specialists/${encodeURIComponent(targetId)}/learn`, { method: 'POST', body: {} })
            if (ui.activeId !== targetId) return
            ui.learning = learnRes.learning
          } else {
            toast('建档向导已结束（未填写内容，未生成空白模板）')
          }
          await refreshState()
        }
        renderActiveView()
        $('spec-grill-input')?.focus()
      })
      return
    }
    if (e.target.id === 'spec-profile-form' && ui.detail) {
      e.preventDefault()
      const btn = $('spec-save-profile')
      await busy(btn, async () => {
        const fd = new FormData(e.target)
        const answers = {}
        for (const q of ui.detail.onboarding?.questions || []) {
          const val = String(fd.get('q_' + q.id) || '').trim()
          if (val) answers[q.id] = val
        }
        const localDocsPath = String(fd.get('localDocsPath') || '').trim()
        const res = await api(`/api/specialists/${encodeURIComponent(ui.detail.id)}/profile`, {
          method: 'POST',
          body: { answers, localDocsPath },
        })
        ui.detail = res.specialist
        delete ui.docDrafts['01-公司画像.md']
        const hasAny = Object.keys(answers).length > 0 || Boolean(localDocsPath)
        toast(hasAny ? '公司画像已保存并写入「01 · 公司画像」' : '已清空公司画像并移除空白模板', 'success')
        await refreshState()
        renderActiveView()
      })
    }
  })

  document.addEventListener('keydown', e => {
    if (e.target?.id === 'spec-chat-input' && e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault()
      void sendSpecialistMessage()
    }
  })
}

export {
  bindSpecialistEvents,
  onSpecialistsSseUpdate,
  patchSpecialistThinking,
  renderPinnedSidebar,
  renderSpecialists,
  setActiveSpecialist,
}
