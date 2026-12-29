import { esc, state, icon, stamp, rich, tabs, search, replace, $, blank } from './shared.js'

const isUrgentCard = (c) => Boolean(c.payload?.urgent) || c.kind === 'redline_alert';
const pending = (c) => c.state === 'open' || c.state === 'decided';
function cardHtml(c, inline = false, duplicate = false) {
  const id = esc(c.cardId),
    urgent = isUrgentCard(c),
    isStaff = !!c.payload?.staffRequest,
    isAutoOffer = !!c.payload?.autoOffer,
    open = c.state === 'open',
    busy = state.pending.has(c.cardId);
  const status = {
    open: urgent ? '紧急' : isStaff ? '员工请示' : isAutoOffer ? '自动升级' : '待拍板',
    decided: '处理中',
    done: '已处理',
    closed: '未完成',
  }[c.state];
  const title = esc(c.title.replace(c.domain + ' · ', ''));
  const basic = c.kind === 'knowledge_save';
  if (inline && c.payload.grill && !open && c.state === 'done' && !c.body.startsWith('已退出'))
    return `<div class="receipt">${icon('check')}<span>第 ${Number(c.payload.grill.number)} 题 · ${esc(c.payload.summary)}</span></div>`;
  if (c.payload.grill && open && state.data.grill?.card?.cardId === c.cardId) {
    if (inline) return '';
    return `<article class="card"><div class="row"><span class="chip purple">${esc(title)}</span><span class="meta">${esc(c.domain)}</span></div>
      <div class="plain">${esc(c.payload.summary)}</div><div class="actions"><button class="btn accent" data-view="cockpit">回到对话作答 ${icon('right')}</button></div></article>`;
  }
  const actions = c.options
    .map((label, index) => {
      const [caption, symbol] = basic
        ? [
            ['存入知识库', 'book'],
            ['记为标签', 'tag'],
            ['记入拒绝清单', 'block'],
            ['不保存', 'x'],
          ][index] || [label]
        : [label];
      const highlight = !urgent && index === c.recommendIndex && !(basic && title === '本次讨论');
      return `<button ${busy ? 'disabled' : ''} class="btn ${highlight ? 'accent' : ''}" data-card="${id}" data-choice="${index}" title="${esc(label)}">${symbol ? icon(symbol) : ''}${esc(caption)}</button>`;
    })
    .join('');
  const note =
    open && (!urgent || isStaff) && c.hopCount < 6
      ? `<button class="quiet" data-note="${id}" ${busy ? 'disabled' : ''}>${icon('reply')}${isStaff ? '自己回复' : isAutoOffer ? '自定义话术' : '补充'}</button>`
      : '';
  const outcome = c.state === 'decided' ? '正在处理…' : c.body;
  let destination = '';
  if (c.state === 'done' && basic && !c.freeText) {
    const prefix = '已保存至 knowledge/' + c.domain + '/';
    if (c.choiceIndex === 0 && c.body.startsWith(prefix)) {
      destination = `<button class="link" data-view="knowledge" data-scope="${esc(c.domain)}" data-file="${esc(c.body.slice(prefix.length))}">打开文档 ${icon('right')}</button>`;
    } else if (c.choiceIndex === 1) {
      destination = `<button class="link" data-view="tags" data-tag-scope="${esc(c.domain)}">查看标签 ${icon('right')}</button>`;
    } else if (c.choiceIndex === 2) {
      destination = `<button class="link" data-view="knowledge" data-scope="memory" data-file="declined.md">查看拒绝清单 ${icon('right')}</button>`;
    }
  }
  if (inline && !open) {
    const structured = /[\r\n]|\*\*/.test(outcome);
    if (structured) {
      return `<div class="receipt receipt-card ${c.state === 'closed' ? 'error' : ''}"><div class="receipt-head">${icon(c.state === 'done' ? 'check' : 'info')}</div><div class="receipt-body rich">${rich(outcome)}</div>${destination}</div>`;
    }
    return `<div class="receipt ${c.state === 'closed' ? 'error' : ''}">${icon(c.state === 'done' ? 'check' : 'info')}<span>${esc(outcome)}</span>${destination}</div>`;
  }
  const mediaFiles = (c.payload?.staffRequest?.localMediaFiles || []).filter((f) => /^[a-f0-9]{16,64}\.(?:jpg|png|gif|webp|bmp)$/i.test(f));
  const mediaGallery = mediaFiles.length
    ? `<div class="staff-media-strip" style="display:flex;flex-wrap:wrap;gap:8px;margin:8px 0">${mediaFiles
        .map((f, i) => `<a href="/api/staff/media/${esc(f)}" target="_blank" rel="noopener noreferrer" title="点击查看原始材料 ${i + 1}"><img src="/api/staff/media/${esc(f)}" alt="员工原始材料 ${i + 1}" style="max-width:140px;max-height:140px;border-radius:6px;border:1px solid var(--line,#ddd);object-fit:cover" /></a>`)
        .join('')}</div>`
    : '';
  return `<article class="card choice ${urgent ? 'risk' : ''} ${inline ? 'inline' : ''}" data-id="${id}">
    <div class="row"><span class="chip ${urgent ? 'red' : pending(c) ? 'purple' : 'green'}">${status}</span>
      <b>${title}</b>${inline ? '' : `<span class="meta">${esc(c.domain)} · ${esc(c.issueType)}</span><time>${stamp(c.createdAt)}</time>`}${note}</div>
    ${duplicate ? '' : `<div class="rich">${rich(open ? c.body : outcome)}</div>${mediaGallery}`}
    ${open ? `<div class="actions">${actions}</div>` : destination}</article>`;
}
function financeApprovalHtml(a) {
  const statusMap = {
    pending_finance: ['待财务打款', 'amber'],
    paid: ['已打款', 'green'],
    returned: ['退回补材料', 'red'],
    cancelled: ['已作废', ''],
  };
  const [label, tone] = statusMap[a.status] || [a.status, ''];
  const amount = a.amountCny !== null && a.amountCny !== undefined
    ? `<span class="finance-amount">¥${Number(a.amountCny).toLocaleString('zh-CN')}</span>`
    : '';
  const executor = a.financeName || a.financeOpenId
    ? `${esc(a.financeName || '财务')}${a.financeOpenId ? `（${esc(a.financeOpenId)}）` : ''}${a.financeMessageId ? ' · 已推飞书卡' : ' · 未送达飞书'}`
    : '未指定财务（仅本地台账）';
  const links = (a.evidenceLinks || [])
    .map((u) => /^https?:\/\//i.test(u)
      ? `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer">${esc(u)}</a>`
      : `<span class="chip">${esc(u)}</span>`)
    .join('');
  const active = a.status === 'pending_finance' || a.status === 'returned';
  const ver = Number(a.version ?? 1);
  const actions = active
    ? `<div class="actions">
        <button class="btn primary" data-fin-dispatch="${esc(a.approvalId)}">${a.financeMessageId ? '重新推送给财务' : '推送给财务'}</button>
        <button class="btn" data-fin-status="${esc(a.approvalId)}" data-fin-next="paid" data-fin-version="${ver}">标记已打款</button>
        <button class="btn" data-fin-status="${esc(a.approvalId)}" data-fin-next="returned" data-fin-version="${ver}">退回补材料</button>
        <button class="quiet danger" data-fin-status="${esc(a.approvalId)}" data-fin-next="cancelled" data-fin-version="${ver}">作废</button>
      </div>`
    : '';
  return `<article class="card finance-item">
    <div class="card-head">
      <span class="chip ${tone}">${esc(label)}</span>
      <b>${esc(a.approvalId)}</b>
      ${amount}
      <span class="meta">${esc(a.domain)} · ${esc(a.scenario)}</span>
      <time>${stamp(a.approvedAt)}</time>
    </div>
    <div class="finance-detail">
      <p class="meta">申请人：${esc(a.applicantName)} ｜ 财务：${executor}</p>
      <p><strong>老板批示：</strong>${esc(a.bossDecision)}</p>
      <p class="meta">原始请示：${esc(a.originalText)}</p>
      ${links ? `<div class="finance-links"><span class="meta">原始凭证：</span>${links}</div>` : ''}
      ${a.voucherNote ? `<p><strong>财务处理备注：</strong>${esc(a.voucherNote)}${a.handledAt ? ` <span class="meta">(${stamp(a.handledAt)})</span>` : ''}</p>` : ''}
    </div>
    ${actions}
  </article>`;
}
function renderDecisions(d) {
  const approvals = Array.isArray(d.financeApprovals) ? d.financeApprovals : [];
  const groups = {
    待处理: d.cards.filter(pending).sort((a, b) => Number(isUrgentCard(b)) - Number(isUrgentCard(a))),
    已处理: d.cards.filter((c) => !pending(c)),
    财务台账: approvals,
  };
  if (!Object.hasOwn(groups, state.decisionFilter)) state.decisionFilter = '待处理';
  tabs(
    'decision-tabs',
    Object.entries(groups).map(([k, items]) => [k, k, items.length]),
    state.decisionFilter,
  );
  if (state.decisionFilter === '财务台账') {
    const sum = d.financeSummary || { pendingCount: 0, pendingAmount: 0, paidCount: 0, paidAmount: 0, returnedCount: 0 };
    const list = approvals.filter((a) =>
      search('decision-query', a.approvalId, a.domain, a.scenario, a.applicantName, a.bossDecision, a.originalText, a.voucherNote, a.financeName),
    );
    const bar = `<div class="finance-bar">
      <div class="finance-bar-stats">待财务打款 <b>${sum.pendingCount}</b> 笔（<b>¥${Number(sum.pendingAmount).toLocaleString('zh-CN')}</b>）· 已打款 <b>${sum.paidCount}</b> 笔（<b>¥${Number(sum.paidAmount).toLocaleString('zh-CN')}</b>）${sum.returnedCount ? `· 退回补材料 <b>${sum.returnedCount}</b> 笔` : ''}</div>
      <a class="btn" href="/api/finance/approvals.csv" download="kairo-finance-approvals.csv">导出台账 CSV</a>
    </div>`;
    replace(
      'decision-list',
      bar +
        (list.map((a) => financeApprovalHtml(a)).join('') ||
          ($('decision-query').value
            ? blank('search', '没有找到匹配的财务审批单', '', '<button class="btn" data-reset="decision">清除筛选</button>')
            : blank('decide', '暂无已批准的资金审批单', '老板批准涉及付款、退款、报销、赔付的员工请示后，会自动生成防伪单号并同步给财务，同时沉淀在这里。'))),
    );
    return;
  }
  const list = groups[state.decisionFilter].filter((c) =>
    search('decision-query', c.title, c.domain, c.body, c.payload?.summary),
  );
  replace(
    'decision-list',
    (d.cards.length === 50 ? '<p class="meta">显示最近 50 张卡片，待处理优先。</p>' : '') +
      (list.map((c) => cardHtml(c)).join('') ||
        ($('decision-query').value
          ? blank(
              'search',
              '没有找到匹配的决策',
              '',
              '<button class="btn" data-reset="decision">清除筛选</button>',
            )
          : blank(
              'decide',
              state.decisionFilter === '已处理' ? '暂无已处理记录' : '当前没有待处理事项',
              '对话产生的决策和员工请示会在这里集中显示。',
            ))),
  );
}

export { pending, cardHtml, renderDecisions }
