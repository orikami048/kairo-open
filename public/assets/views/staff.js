import { $, state, tabs, replace, blank, esc, stamp, icon, dayKey, dayLabel, api, mobile, toast, on } from './shared.js'
import { reports } from './navigation.js'
import { syncReportModeUI, refreshBoard } from './dispatches.js'

function staffNameOf(name, openId) {
  const clean = (name || '').trim();
  if (clean && clean !== openId) return clean;
  return openId?.startsWith('ou_') ? `未命名员工 · ${openId.slice(-6)}` : openId || '员工';
}
function avatarChar(name, openId) {
  const clean = (name || '').trim();
  if (clean && clean !== openId) return [...clean][0] || '员';
  return '员';
}
function avatarTone(openId) {
  let h = 0;
  for (const ch of String(openId || '')) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return 'av-' + (h % 5);
}
const outboundLabels = {
  boss_reply: ['老板拍板回复', 'green'],
  auto_reply: ['自动代办回复', 'blue'],
  clarify: ['Kairo 补充追问', 'amber'],
  finance_notice: ['财务打款通知', 'green'],
  system: ['Kairo 回执', ''],
};
const staffDesk = (() => {
  let roster = [];
  let selectedId = null;
  let messages = [];
  let hasMore = false;
  let nextBefore = null;
  let total = 0;
  let openCards = [];
  let activeName = '';
  let activeNameSource = '';
  let activeLookupStatus = '';
  let activeLookupError = '';
  let processingSet = new Set();
  let rosterSeq = 0;
  let chatSeq = 0;
  let loaded = false;
  let lastSig = '';
  let searchTimer = null;
  let replySending = false;

  const currentQuery = () => ($('report-query')?.value || '').trim();
  const currentStatus = () => state.reportFilter || '全部';

  function renderTabs(counts) {
    const c = counts || state.data?.counts || { blocked: 0, pending: 0, ongoing: 0, verified: 0 };
    const all = (c.blocked || 0) + (c.pending || 0) + (c.ongoing || 0) + (c.verified || 0);
    const entries = [
      ['全部', '全部', all],
      ...Object.entries(reports).map(([key, [label, , countKey]]) => [key, label, c[countKey] || 0]),
    ];
    tabs('report-tabs', entries, currentStatus());
  }

  function renderRoster() {
    const el = $('staff-thread-list');
    if (!el) return;
    if (!roster.length) {
      const hasFilter = !!currentQuery() || currentStatus() !== '全部';
      const d = state.data;
      replace(
        'staff-thread-list',
        hasFilter
          ? blank('search', '没有匹配的员工会话', '试试换个姓名、关键词或状态。', '<button class="btn" data-reset="report">清除筛选</button>')
          : blank(
              'reports',
              '还没有员工对话',
              d?.feishu?.status === 'connected'
                ? '员工在飞书向机器人发消息或汇报后，会按员工自动归类显示在这里。'
                : '先连接飞书，即可按员工查看全部汇报与对话记录。',
              d?.feishu?.status === 'connected' ? '' : '<button class="btn" data-view="settings" data-channel="feishu">连接飞书</button>',
            ),
      );
      return;
    }
    const html = roster
      .map((t) => {
        const display = staffNameOf(t.name, t.employeeOpenId);
        const previewPrefix = t.lastDirection === 'out' ? '我：' : '';
        const preview = (previewPrefix + (t.lastText || '').replace(/\s+/g, ' ')).slice(0, 60);
        const active = t.employeeOpenId === selectedId;
        const dispInfo = state.data?.dispatchSummary?.byEmployee?.[t.employeeOpenId];
        const badges = [
          processingSet.has(t.employeeOpenId) ? `<span class="staff-badge live">处理中…</span>` : '',
          dispInfo?.blocked > 0 ? `<span class="staff-badge red">协同卡点</span>` : dispInfo?.active > 0 ? `<span class="staff-badge live">协同 ${dispInfo.active}</span>` : '',
          t.openCardsCount > 0 ? `<span class="staff-badge accent">待拍板 ${t.openCardsCount}</span>` : '',
          `<span class="staff-badge">${t.messageCount}</span>`,
        ].filter(Boolean).join('');
        return `<button type="button" class="staff-item" role="option" aria-selected="${active}" ${active ? 'aria-current="true"' : ''} data-staff-thread="${esc(t.employeeOpenId)}">
          <span class="staff-avatar ${avatarTone(t.employeeOpenId)}">${esc(avatarChar(t.name, t.employeeOpenId))}</span>
          <span class="staff-item-main">
            <span class="staff-item-top">
              <span class="staff-item-name" title="${esc(t.employeeOpenId)}">${esc(display)}</span>
              <span class="staff-item-time">${esc(stamp(t.lastAt))}</span>
            </span>
            <span class="staff-item-bottom">
              <span class="staff-item-preview">${esc(preview)}</span>
              <span class="staff-item-badges">${badges}</span>
            </span>
          </span>
        </button>`;
      })
      .join('');
    replace('staff-thread-list', html);
  }

  function syncReplyForm() {
    const form = $('staff-reply-form');
    const box = $('staff-reply-input');
    const btn = $('staff-reply-send');
    if (!form || !box || !btn) return;
    form.hidden = !selectedId;
    if (!selectedId) return;
    box.disabled = replySending;
    btn.disabled = replySending || !box.value.trim();
    box.style.height = 'auto';
    box.style.height = Math.min(120, Math.max(38, box.scrollHeight)) + 'px';
  }

  async function sendDirectReply() {
    const box = $('staff-reply-input');
    const modeEl = $('staff-reply-mode');
    if (!selectedId || !box || replySending) return;
    const text = box.value.trim();
    if (!text) return;
    const mode = modeEl?.value || 'plain';
    const empId = selectedId;
    replySending = true;
    syncReplyForm();
    try {
      const payload = mode === 'plain' ? { text } : { text, tracking: { mode } };
      const res = await api(`/api/staff/threads/${encodeURIComponent(empId)}/send`, {
        method: 'POST',
        body: payload,
      });
      if (!res.ok) {
        toast(res.error || '飞书消息未发出，请检查连接状态', 'error');
        return;
      }
      box.value = '';
      if (modeEl) modeEl.value = 'plain';
      toast(
        mode === 'plain'
          ? '已发送到员工飞书'
          : res.queued
            ? '飞书暂未连通，协同回执卡已入队待自动补发'
            : '已发送交互回执卡并开启自动跟踪',
        'success',
      );
      await loadMessages(empId, { scrollBottom: true });
      await refresh();
    } catch (err) {
      toast(err.message || '发送失败', 'error');
    } finally {
      replySending = false;
      syncReplyForm();
    }
  }

  if ($('staff-reply-form')) {
    on('staff-reply-form', (e) => { e.preventDefault(); void sendDirectReply(); }, 'submit');
    on('staff-reply-input', syncReplyForm, 'input');
    on('staff-reply-input', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        void sendDirectReply();
      }
    }, 'keydown');
  }

  function renderChat(scrollMode = 'keep') {
    const head = $('staff-chat-head');
    const body = $('staff-chat-body');
    if (!head || !body) return;
    syncReplyForm();
    if (!selectedId) {
      head.hidden = true;
      replace(
        'staff-chat-body',
        blank('reports', roster.length ? '选择左侧一位员工' : '暂无员工聊天记录', roster.length ? '点击左侧任意员工，即可像微信一样按时间线查看完整往来记录。' : ''),
      );
      return;
    }
    const item = roster.find((x) => x.employeeOpenId === selectedId);
    const rawName = activeName || item?.name || '';
    const isPlaceholder = !rawName || rawName === selectedId || /^(?:员工[A-Za-z0-9一二三四五六七八九十]+|ou_[\w-]+)$/.test(rawName.trim());
    const unresolved = !rawName || rawName === selectedId;
    const display = staffNameOf(rawName, selectedId);
    const openCount = openCards.length || item?.openCardsCount || 0;
    const lookupStatus = activeLookupStatus || item?.nameLookupStatus || '';
    const lookupError = activeLookupError || item?.nameLookupError || '';
    const showRefreshName = selectedId.startsWith('ou_') && (isPlaceholder || (lookupStatus && lookupStatus !== 'ok'));
    const diagHtml = showRefreshName && lookupError && activeNameSource !== 'manual'
      ? `<span class="staff-chat-id" style="color:var(--amber,#b45309)">${esc(lookupError)}</span>`
      : '';

    const dispInfo = state.data?.dispatchSummary?.byEmployee?.[selectedId];
    const dispBtnLabel = dispInfo?.active > 0
      ? `协同中 · ${dispInfo.active}${dispInfo.blocked > 0 ? ' (卡点)' : ''}`
      : '协同与别名';
    head.hidden = false;
    head.innerHTML = `<button type="button" class="staff-back-btn" data-staff-back="1">${icon('left')}<span>返回</span></button>
      <span class="staff-avatar ${avatarTone(selectedId)}">${esc(avatarChar(rawName, selectedId))}</span>
      <div class="staff-chat-title">
        <div class="staff-chat-title-row">
          <b title="${esc(selectedId)}">${esc(display)}</b>
          ${selectedId.startsWith('ou_') ? `<button type="button" class="link" style="font-size:12px" data-rename-person="${esc(selectedId)}" data-person-name="${esc(unresolved ? '' : rawName)}">${unresolved ? '备注姓名' : '改名'}</button>` : ''}
          ${showRefreshName ? `<button type="button" class="link" style="font-size:12px" data-refresh-person-name="${esc(selectedId)}">重试取名</button>` : ''}
        </div>
        <span class="staff-chat-id">${esc(selectedId)} · 共 ${total || messages.length} 条消息</span>
        ${diagHtml}
      </div>
      <div class="staff-chat-actions">
        ${selectedId.startsWith('ou_') ? `<button type="button" class="btn${dispInfo?.blocked > 0 ? ' danger-ghost' : dispInfo?.active > 0 ? ' accent' : ''}" data-staff-dispatch-drawer="${esc(selectedId)}" data-staff-display-name="${esc(display)}">${esc(dispBtnLabel)}</button>` : ''}
        ${openCount > 0 ? `<button type="button" class="btn" data-view="decisions">待拍板 ${openCount} →</button>` : ''}
      </div>`;

    const wasNearBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 120;
    const prevHeight = body.scrollHeight;
    const prevTop = body.scrollTop;

    if (!messages.length) {
      body.rendered = '';
      body.innerHTML = blank('search', '该筛选条件下暂无消息', '可以切换顶部状态筛选或清空搜索词查看完整记录。', '<button class="btn" data-reset="report">查看全部消息</button>');
      return;
    }

    const remaining = Math.max(0, total - messages.length);
    let lastDay = '';
    const chunks = [];
    if (hasMore) {
      chunks.push(`<button type="button" class="staff-load-more" data-staff-older="1">加载更早消息${remaining > 0 ? `（还有 ${remaining} 条）` : ''}</button>`);
    }
    for (const m of messages) {
      const dk = dayKey(m.createdAt);
      if (dk && dk !== lastDay) {
        lastDay = dk;
        chunks.push(`<div class="staff-day">${esc(dayLabel(m.createdAt))}</div>`);
      }
      const isOut = m.direction === 'out';
      const links = (m.evidenceLinks || [])
        .map((l, i) =>
          /^https?:\/\//i.test(l)
            ? `<a class="link" href="${esc(l)}" rel="noopener noreferrer" target="_blank">证据 ${i + 1} ↗</a>`
            : `<span class="meta">附件 ${esc(l)}</span>`,
        )
        .join('');
      let metaHtml = '';
      if (isOut) {
        const [outLabel, outTone] = outboundLabels[m.kind] || outboundLabels.system;
        metaHtml = `<span class="chip ${outTone}">${esc(outLabel)}</span><time>${esc(stamp(m.createdAt, true))}</time>`;
      } else {
        const [stLabel, stTone] = reports[m.verifyStatus] || ['已记录', ''];
        metaHtml = `<span>${esc(m.domain)}${m.issueType ? ' · ' + esc(m.issueType) : ''}</span>
          <span class="chip ${stTone}">${esc(stLabel)}</span>
          <time>${esc(stamp(m.createdAt, true))}</time>`;
      }
      const avHtml = isOut
        ? `<span class="staff-avatar staff-msg-avatar">K</span>`
        : `<span class="staff-avatar staff-msg-avatar ${avatarTone(selectedId)}">${esc(avatarChar(rawName, selectedId))}</span>`;
      chunks.push(`<article class="staff-msg ${isOut ? 'out' : 'in'}">
        ${avHtml}
        <div class="staff-bubble">
          <div class="staff-bubble-meta">${metaHtml}</div>
          <p class="staff-bubble-text">${esc(m.text)}</p>
          ${links ? `<div class="row evidence">${links}</div>` : ''}
        </div>
      </article>`);
    }

    if (processingSet.has(selectedId)) {
      chunks.push(`<article class="staff-msg out typing">
        <span class="staff-avatar staff-msg-avatar">K</span>
        <div class="staff-bubble">
          <div class="staff-bubble-meta"><span class="chip blue">Kairo 处理中</span></div>
          <p class="staff-bubble-text">◐ 已收到员工消息，正在思考并整理回复…</p>
        </div>
      </article>`);
    }

    const html = chunks.join('');
    if (body.rendered !== html) {
      body.rendered = html;
      body.innerHTML = html;
      if (scrollMode === 'bottom') {
        body.scrollTop = body.scrollHeight;
      } else if (scrollMode === 'prepend') {
        body.scrollTop = body.scrollHeight - prevHeight + prevTop;
      } else if (wasNearBottom) {
        body.scrollTop = body.scrollHeight;
      }
    }
  }

  async function loadMessages(empId, opts = {}) {
    const seq = ++chatSeq;
    const params = new URLSearchParams({ limit: '40' });
    if (opts.before) params.set('before', String(opts.before));
    if (currentStatus() !== '全部') params.set('status', currentStatus());
    if (currentQuery()) params.set('q', currentQuery());
    try {
      const res = await api(`/api/staff/threads/${encodeURIComponent(empId)}?${params.toString()}`);
      if (seq !== chatSeq || selectedId !== empId) return;
      activeName = res.name || '';
      activeNameSource = res.nameSource || '';
      activeLookupStatus = res.nameLookupStatus || '';
      activeLookupError = res.nameLookupError || '';
      total = res.total || 0;
      openCards = res.openCards || [];
      if (res.processing) processingSet.add(empId);
      else processingSet.delete(empId);
      if (opts.before) {
        const existingIds = new Set(messages.map((m) => m.id));
        const older = (res.messages || []).filter((m) => !existingIds.has(m.id));
        messages = [...older, ...messages];
        hasMore = !!res.hasMore;
        nextBefore = res.nextBefore;
        renderChat('prepend');
      } else if (opts.merge && messages.length > 40) {
        // 保留用户已向上加载的更早历史，只合并/刷新尾部最新消息
        const byId = new Map(messages.map((m) => [m.id, m]));
        for (const m of res.messages || []) byId.set(m.id, m);
        messages = Array.from(byId.values()).sort((a, b) =>
          a.createdAt === b.createdAt ? a.rowId - b.rowId : a.createdAt.localeCompare(b.createdAt),
        );
        renderChat('keep');
      } else {
        messages = res.messages || [];
        hasMore = !!res.hasMore;
        nextBefore = res.nextBefore;
        renderChat(opts.scrollBottom ? 'bottom' : 'keep');
      }
    } catch (err) {
      if (seq !== chatSeq) return;
      console.error(err);
    }
  }

  async function refresh(opts = {}) {
    const seq = ++rosterSeq;
    const params = new URLSearchParams({ limit: '120' });
    if (currentStatus() !== '全部') params.set('status', currentStatus());
    if (currentQuery()) params.set('q', currentQuery());
    try {
      const res = await api(`/api/staff/threads?${params.toString()}`);
      if (seq !== rosterSeq) return;
      loaded = true;
      roster = res.threads || [];
      processingSet = new Set(res.processing || []);
      renderTabs(res.counts);
      if (selectedId && !roster.some((t) => t.employeeOpenId === selectedId)) {
        selectedId = null;
        messages = [];
        $('view-reports')?.classList.remove('chatting');
      }
      if (!selectedId && roster.length && !mobile.matches) {
        selectedId = roster[0].employeeOpenId;
        renderRoster();
        await loadMessages(selectedId, { scrollBottom: true });
        return;
      }
      renderRoster();
      if (selectedId) {
        await loadMessages(selectedId, { merge: !opts.resetPage, scrollBottom: !!opts.scrollBottom });
      } else {
        renderChat('keep');
      }
    } catch (err) {
      console.error(err);
    }
  }

  function select(empId) {
    if (!empId) return;
    const changed = selectedId !== empId;
    selectedId = empId;
    $('view-reports')?.classList.add('chatting');
    syncReplyForm();
    renderRoster();
    if (changed || !messages.length) {
      messages = [];
      hasMore = false;
      nextBefore = null;
      void loadMessages(empId, { scrollBottom: true });
    }
  }

  function loadOlder() {
    if (!selectedId || !hasMore || !nextBefore) return;
    void loadMessages(selectedId, { before: nextBefore });
  }

  function backToList() {
    $('view-reports')?.classList.remove('chatting');
  }

  function scheduleSearch() {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => void refresh({ resetPage: true }), 180);
  }

  function syncFromState(d) {
    syncReportModeUI();
    renderTabs(d.counts);
    processingSet = new Set(d.staffProcessing || []);
    if (state.reportMode === 'dispatches') {
      void refreshBoard(true);
      return;
    }
    const top = d.tasks?.[0];
    const dispSig = d.dispatchSummary?.signature || `${d.dispatchSummary?.activeCount || 0}:${d.dispatchSummary?.blockedCount || 0}`;
    const sig = `${d.staffMessageSeq || 0}:${(d.staffProcessing || []).join(',')}:${d.tasks?.length || 0}:${top?.id || ''}:${top?.ownerName || ''}:${top?.updatedAt || ''}:${dispSig}:${currentStatus()}:${currentQuery()}`;
    if (!loaded || sig !== lastSig) {
      lastSig = sig;
      void refresh();
    } else {
      renderRoster();
    }
  }

  return { refresh, select, loadOlder, backToList, scheduleSearch, syncFromState };
})();
function renderReports(d) {
  staffDesk.syncFromState(d);
}

export { staffDesk, renderReports }
