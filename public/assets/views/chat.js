import { icon, feed, $, state, input, stamp, esc, logo, rich, replace, engines, on, busy, toast, api, showSheet, mobile } from './shared.js'
import { threads } from './threads.js'
import { navigate, brief } from './navigation.js'
import { pending, cardHtml } from './decisions.js'
import { refreshState, renderAll } from './updates.js'
import { schedules } from './schedules.js'
import { askConfirm } from './dialog.js'

const prompts = [
  '客户想要额外折扣，报价前需要确认什么？',
  '付款申请缺少凭证，应该怎么处理？',
  '交付可能延期，如何和客户沟通？',
];
const suggestions = () =>
  prompts
    .map(
      (p, i) =>
        `<button data-prompt="${i}" class="prompt">${icon(['tag', 'file', 'chat'][i])}${p}${icon('right')}</button>`,
    )
    .join('');
function scrollEnd() {
  feed.scrollTop = feed.scrollHeight;
  $('latest').hidden = true;
  state.bottom = true;
}
function fitInput() {
  input.style.height = 'auto';
  input.style.height = Math.max(input.scrollHeight, 26) + 'px';
  input.style.overflowY = input.clientHeight + 1 < input.scrollHeight ? 'auto' : 'hidden';
  $('btn-send').disabled = state.sending || !state.data || (!state.noteId && (!threads.canSend() || /^\/(?:agy|workbuddy|codex|wsl|dsh|deepseek)(?:\s|$)/i.test(input.value.trim()))) || !input.value.trim();
  if (state.bottom) scrollEnd();
}
function focusChat() {
  input.focus({ preventScroll: true });
  fitInput();
}
async function setNote(id, restore = true) {
  const card = id && state.data.cards.find((c) => c.cardId === id && c.state === 'open');
  if (id && !card) return;
  if (
    !id &&
    state.noteId &&
    input.value.trim() &&
    !state.sending &&
    !await askConfirm('放弃当前补充内容并恢复原来的草稿吗？')
  )
    return;
  if (id) {
    if (!state.noteId) {
      state.draft = input.value;
      input.value = '';
    } else if (id !== state.noteId && input.value.trim() && !await askConfirm('切换事项会清空这条补充，继续吗？')) return;
    $('reply-title').textContent = card.payload?.staffRequest
      ? `直接回复给「${card.payload.staffRequest.displayName}」（提交即发到对方飞书）`
      : card.payload?.autoOffer
        ? `自定义自动回复话术 ·「${card.payload.autoOffer.scenario}」`
        : `补充给「${card.title}」`;
  } else if (restore) input.value = state.draft;
  state.noteId = id;
  $('reply-context').hidden = !id;
  showEngine();
  $('chat-domain').disabled = !!id;
  $('chat-domain').closest('label').hidden = !!id;
  $('prompts').hidden = !!id;
  input.placeholder = id
    ? (card?.payload?.staffRequest
        ? '写下你要直接回复给员工的话…'
        : card?.payload?.autoOffer
          ? '写下自动回复给员工的标准话术（提交即开启自动）…'
          : '补充信息，继续讨论…')
    : '问 Kairo，输入 / 查看命令…';
  if (id) input.maxLength = 1000;
  else input.removeAttribute('maxlength');
  if (id && state.view !== 'cockpit') navigate('cockpit');
  focusChat();
}
function chatItems(d, searching) {
  const cards = new Map(d.cards.map((c) => [c.cardId, c]));
  const result = [];
  const rows = [];
  // A local-only card completion can also arrive as a standalone reply.
  const receipts = new Map();
  for (let i = 0; i < d.messages.length; i++) {
    const m = d.messages[i];
    if (m.cardId && cards.has(m.cardId)) {
      let c = cards.get(m.cardId);
      const last = rows.at(-1);
      if (
        last?.sender === 'assistant' &&
        last.domain === m.domain &&
        c.body.startsWith(last.text.trim() + '\n\n')
      ) {
        c = { ...c, body: c.body.slice(last.text.trim().length).trim() };
      }
      const same =
        last?.sender === 'assistant' && last.domain === m.domain && last.text.trim() === c.body.trim();
      if (!pending(c)) receipts.set(c.body, (receipts.get(c.body) || 0) + 1);
      rows.push({ c, same, createdAt: m.createdAt });
      cards.delete(m.cardId);
    } else {
      const last = rows.at(-1);
      if (!searching && m.sender === 'assistant' && receipts.get(m.text) > 0) {
        receipts.set(m.text, receipts.get(m.text) - 1);
        continue;
      }
      // Collapse identical consecutive messages only when not searching.
      if (
        !searching &&
        last?.text === m.text &&
        last.sender === m.sender &&
        last.channel === m.channel &&
        last.domain === m.domain &&
        new Date(m.createdAt).toDateString() === new Date(last.createdAt).toDateString()
      ) {
        last.repeat = (last.repeat || 1) + 1;
        last.createdAt = m.createdAt;
      } else rows.push({ ...m });
    }
  }
  let day = '';
  for (const m of rows) {
    const date = new Date(m.createdAt);
    if (date.toDateString() !== day) {
      day = date.toDateString();
      const label =
        day === new Date().toDateString()
          ? '今天'
          : date.toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' });
      result.push(`<div class="date">${label}</div>`);
    }
    if (m.c) {
      result.push(`<div class="entry">${cardHtml(m.c, true, m.same)}</div>`);
      continue;
    }
    const boss = m.sender === 'boss';
    const channel = m.channel === 'weixin' ? '微信' : m.channel === 'feishu' ? '飞书' : '桌面';
    const times = `<time>${stamp(m.createdAt, true)}</time>`;
    if (m.sender === 'system') {
      result.push(`<div class="entry system">${icon('info')}<span>${esc(m.text).replace(/\*\*([^*\n]{1,60})\*\*/g, '<b>$1</b>')}</span>${times}</div>`);
      continue;
    }
    const copy = `<button class="copy icon-btn" aria-label="复制消息" data-copy="${esc(m.id)}" title="复制消息">${icon('copy')}</button>`;
    const meta = [channel, m.domain].filter(Boolean).map(esc).join(' · ');
    const repeat = m.repeat ? `<small title="连续相同消息">× ${m.repeat}</small>` : '';
    result.push(
      boss
        ? `<div class="entry mine"><div class="author">${copy}${times}<span>${meta}</span></div><div class="bubble">${esc(m.text)}${repeat}</div></div>`
        : `<div class="entry answer">${logo}<div><div class="author"><b>Kairo</b><span>${meta}</span>${times}${copy}</div><div class="rich">${rich(m.text)}${repeat}</div></div></div>`,
    );
  }
  const thinking = d.thinking?.active
    ? d.thinking
    : state.waiting && { startedAt: state.started, stage: '消息已提交，正在等待回复…' };
  if (thinking) {
    result.push(`<div class="answer progress" id="thinking-bubble" role="status">${logo}<div data-thinking-body>${thinkingInnerHtml(thinking)}</div></div>`);
  }
  return (
    result.join('') ||
    `<div class="welcome">${logo}<h2>今天想讨论什么？</h2><p>说说你要做的决定，或从下面的问题开始。</p>${suggestions()}</div>`
  );
}
const PHASE_LABELS = {
  queued: '排队中',
  thinking: '思考中',
  executing: '执行中',
  editing: '编写中',
  verifying: '核验中',
  delivering: '生成回复中',
};
function formatElapsed(since) {
  return Math.max(0, Math.floor((Date.now() - Number(since)) / 1000)) + ' 秒';
}
function formatActivity(lastAt) {
  const ts = Number(lastAt);
  if (!ts) return '';
  const ago = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  return ago <= 3 ? '· 刚收到进展' : `· ${ago} 秒前有活动`;
}
function thinkingInnerHtml(thinking) {
  const since = Number(thinking.startedAt) || Date.now();
  const lastAt = Number(thinking.lastActivityAt) || 0;
  const stepsHtml = Array.isArray(thinking.steps) && thinking.steps.length
    ? `<ul class="progress-steps">${thinking.steps.map(s => `<li>${esc(s)}</li>`).join('')}</ul>`
    : '';
  const modeLabel = PHASE_LABELS[thinking.phase] || (stepsHtml ? '处理中' : '思考中');
  const activityHtml = lastAt
    ? ` <span class="meta" id="thinking-activity" data-last="${lastAt}">${esc(formatActivity(lastAt))}</span>`
    : '';
  return `<span class="dots"><i></i><i></i><i></i></span>${esc(thinking.domain || 'Kairo')} · ${esc(modeLabel)} <span id="thinking-elapsed" data-since="${since}">${esc(formatElapsed(since))}</span>${activityHtml}
      <p class="progress-note">${esc(thinking.stage)}</p>${stepsHtml}`;
}
function patchThinkingBubble(thinking) {
  if (!thinking?.active) return;
  const node = $('thinking-bubble');
  if (node) {
    const body = node.querySelector('[data-thinking-body]');
    if (body) body.innerHTML = thinkingInnerHtml(thinking);
    if (state.bottom) scrollEnd();
    return;
  }
  if (state.view === 'cockpit' && state.data) renderChat(state.data);
}
function clock() {
  const el = $('thinking-elapsed');
  if (el) el.textContent = formatElapsed(el.dataset.since);
  const act = $('thinking-activity');
  if (act) act.textContent = formatActivity(act.dataset.last);
  const specEl = $('spec-thinking-elapsed');
  if (specEl) specEl.textContent = formatElapsed(specEl.dataset.since);
  const specAct = $('spec-thinking-activity');
  if (specAct) specAct.textContent = formatActivity(specAct.dataset.last);
  const interviewing = $('interview-elapsed');
  if (interviewing) interviewing.textContent = formatElapsed(interviewing.dataset.since);
}
setInterval(clock, 1000);
function renderInterview(d) {
  const s = d.grill;
  const panel = $('grill-panel');
  panel.hidden = !s;
  if (!s) {
    replace('grill-panel', '');
    return;
  }
  const c = s.card;
  if (panel.dataset.round !== String(s.number)) {
    panel.scrollTop = 0;
    panel.dataset.round = String(s.number);
  }
  const label = s.stage === 'ask' ? '第 ' + s.number + ' 题' : s.stage === 'retry' ? '进度已保留' :
    s.stage === 'working' ? '正在整理' : '等待主题';
  const top = `<div class="row"><span class="chip purple">${icon('layers')} 深度追问 · ${label}</span><span class="meta">${esc(engines[s.engine] || '历史执行器')}${s.plan ? ' · 计划模式' : ''}</span>
    <button type="button" class="icon-btn" aria-label="退出追问" title="退出追问" data-interview="cancel">${icon('x')}</button></div>`;
  if (s.stage !== 'ask' || !c) {
    const info = s.stage === 'topic' ? '在下方输入你想讨论的目标。' :
      s.stage === 'retry' ? '暂时没有有效结果。可以保留之前的回答继续。' : '正在根据已有资料和回答梳理下一步…';
    const elapsed = s.stage === 'working' ? ` <span class="meta" id="interview-elapsed" data-since="${Number(s.startedAt)}"></span>` : '';
    replace('grill-panel', top + '<p>' + info + elapsed + '</p>' + (s.stage === 'retry' ?
      '<div class="actions"><button class="btn accent" data-interview="retry">重试</button><button class="btn" data-interview="finish">整理已有回答</button></div>' : ''));
    return;
  }
  const choices = c.options.slice(0, -3);
  const rows = choices.map((label, i) => `<label><input type="radio" name="pick" value="${i}"><span>${esc(label)}</span>${i === 0 ? '<small>推荐</small>' : ''}</label>`).join('');
  replace('grill-panel', top + `<form id="grill-answers" data-id="${esc(c.cardId)}">
    <fieldset><legend>${esc(c.payload.summary)}</legend><p class="meta">推荐理由 · ${esc(c.payload.grill.why)}</p>
    <div class="grill-picks">${rows}<label><input type="radio" name="pick" value="other" aria-label="其他答案"><input name="other" aria-label="自填答案" type="text" maxlength="1000" placeholder="其他，写下你的答案"></label></div>
    <div class="row grill-bottom"><button type="button" class="link" data-interview="finish">现在总结</button>
    <button type="button" class="quiet" data-interview="skip">跳过</button><button type="submit" class="btn primary" disabled>提交答案 ${icon('arrowUp')}</button></div>
    </fieldset></form>`);
  const form = $('grill-answers');
  if (form) form.querySelector('fieldset').disabled = state.pending.has(c.cardId);
}
function bindInterview() {
  const sync = (event) => {
    const form = $('grill-answers');
    if (!form) return;
    if (event.target.name === 'other') form.elements.pick.value = 'other';
    const pick = form.elements.pick.value;
    form.querySelector('[type=submit]').disabled = !pick || (pick === 'other' && !form.elements.other.value.trim());
  };
  for (const name of ['focusin', 'input', 'change']) on('grill-panel', sync, name);
  on('grill-panel', async (event) => {
    event.preventDefault();
    const form = event.target;
    const value = form.elements.pick.value;
    const note = form.elements.other.value.trim();
    if (!value || (value === 'other' && !note)) return;
    await submitCard(form.dataset.id, value === 'other' ? {note} : {choiceIndex: Number(value)});
    scrollEnd();
  }, 'submit');
  on('grill-panel', async (event) => {
    const btn = event.target.closest('[data-interview]');
    if (!btn) return;
    const action = btn.dataset.interview;
    const c = state.data.grill?.card;
    if (c) {
      const offset = {skip: 3, finish: 2, cancel: 1}[action];
      if (offset) await submitCard(c.cardId, {choiceIndex:c.options.length - offset});
    } else {
      await busy(btn,async () => {
        const text = '/grill-me' + ({retry:'',finish:' 总结',cancel:' 退出'}[action] || '');
        await threads.send(text,'auto');
        await refreshState();
      });
    }
    scrollEnd();
  });
}
function renderChat(d) {
  renderInterview(d);
  if (state.waiting && (d.grill?.stage === 'working' || (state.waitingInterview && !d.grill))) stopWaiting();
  const endId = d.messages.at(-1)?.id;
  if (
    state.waiting &&
    d.messages.some((m) => m.channel === 'web' && m.sender !== 'boss' && !state.waiting.has(m.id))
  )
    stopWaiting();
  if (
    state.noteId &&
    !d.cards.some((c) => c.cardId === state.noteId && c.state === 'open') &&
    !state.pending.has(state.noteId)
  ) {
    $('reply-title').textContent = '已在其他端处理，请复制补充内容后取消';
  }
  threads.draw();
  const html = chatItems(d, !$('search-row').hidden);
  if ($('timeline').rendered === html) return;
  const bottom = state.bottom;
  const before = feed.scrollTop;
  replace('timeline', html);
  clock();
  if (!$('search-row').hidden) findMessages(false);
  else if (bottom) scrollEnd();
  else {
    feed.scrollTop = before;
    if (endId !== state.latestId) $('latest').querySelector('span').textContent = '有新消息';
  }
  state.latestId = endId;
}
let matches = [],
  hit = 0;
function findMessages(reset = true) {
  const q = $('search-chat').value.trim().toLowerCase();
  const entries = Array.from($('timeline').querySelectorAll('.entry'));
  matches = q ? entries.filter((el) => el.textContent.toLowerCase().includes(q)) : [];
  if (reset || hit >= matches.length) hit = Math.max(0, matches.length - 1);
  entries.forEach((el) => el.classList.toggle('highlight', el === matches[hit]));
  $('hits').textContent = q ? (matches.length ? `${hit + 1} / ${matches.length}` : '无结果') : '';
  $('previous').disabled = $('next').disabled = matches.length < 2;
  matches[hit]?.scrollIntoView({ block: 'center' });
}
function toggleFind(show) {
  $('search-row').hidden = !show;
  $('search-chat').value = '';
  if (state.data) renderChat(state.data);
  findMessages();
  if (show) $('search-chat').focus();
  else focusChat();
}
function stopWaiting() {
  state.waitingInterview = false;
  state.waiting = null;
  clearTimeout(state.waitTimer);
}
function startWaiting() {
  stopWaiting();
  state.waitingInterview = !!state.data.grill;
  state.started = Date.now();
  state.waiting = new Set(state.data.messages.map((m) => m.id));
  state.waitTimer = setTimeout(() => {
    stopWaiting();
    renderAll();
    toast('回复用时较长，可以稍后回来查看。');
  }, 120000);
}
async function submitCard(id, body) {
  if (state.pending.has(id)) return false;
  state.pending.add(id);
  renderAll();
  try {
    const res = await api(`/api/cards/${encodeURIComponent(id)}/act`, { method: 'POST', body });
    toast(res.response?.toast?.content || (res.ok ? '已提交' : '未能提交'), res.ok ? 'success' : 'error');
    await refreshState();
    return res.ok;
  } catch (e) {
    toast(e.message, 'error');
    return false;
  } finally {
    state.pending.delete(id);
    renderAll();
  }
}
async function send(e) {
  e.preventDefault();
  const text = input.value.trim();
  if (!text || !state.data || state.sending || input.readOnly) return;
  if (!state.noteId && /^\/(agy|workbuddy|codex|wsl|dsh|deepseek)(?:\s|$)/i.test(text)) return toast('请在「新建会话」选择助手。');
  const id = state.noteId;
  if (id && !state.data.cards.some((c) => c.cardId === id && c.state === 'open'))
    return toast('此事项已处理，无法继续补充', 'error');
  state.sending = true;
  input.readOnly = true;
  $('cancel-reply').disabled = $('prompts').disabled = true;
  startWaiting();
  scrollEnd();
  fitInput();
  renderChat(state.data);
  try {
    if (id) {
      if (!(await submitCard(id, { note: text }))) {
        stopWaiting();
        return;
      }
      setNote(null);
    } else {
      const res = await threads.send(text,$('chat-domain').value);
      input.value = '';
      showEngine();
      schedules.restoreDraft();
      if (res.mode === 'shortcut') stopWaiting();
      await refreshState();
    }
  } catch (e) {
    stopWaiting();
    toast('发送失败，已保留输入。' + e.message, 'error');
  } finally {
    state.sending = false;
    input.readOnly = $('cancel-reply').disabled = $('prompts').disabled = false;
    renderAll();
    if (state.view === 'cockpit') focusChat();
  }
}
function bindChat() {
  on('brief', brief);
  on('prompts', () => showSheet('常用提问', suggestions()));
  on('chat-input', () => { fitInput(); showEngine(); }, 'input');
  on('chat-form', send, 'submit');
  on(
    'chat-input',
    (e) => {
      if (
        e.key === 'Enter' &&
        !e.shiftKey &&
        !e.isComposing &&
        e.keyCode !== 229 &&
        (!mobile.matches || e.ctrlKey || e.metaKey)
      ) {
        e.preventDefault();
        if (!e.repeat) $('chat-form').requestSubmit();
      }
    },
    'keydown',
  );
  on(
    'chat-feed',
    () => {
      if (state.view !== 'cockpit') return;
      state.bottom = feed.scrollHeight - feed.clientHeight - feed.scrollTop < 45;
      $('latest').hidden = state.bottom;
      if (state.bottom) $('latest').querySelector('span').textContent = '回到最新';
    },
    'scroll',
  );
  on('latest', scrollEnd);
  on('cancel-reply', () => setNote(null));
  on('find', () => toggleFind($('search-row').hidden));
  on('find-close', () => toggleFind(false));
  on('search-chat', () => findMessages(), 'input');
  on(
    'search-chat',
    (e) => {
      if (e.key === 'Enter') $(e.shiftKey ? 'next' : 'previous').click();
    },
    'keydown',
  );
  for (const [id, delta] of [
    ['previous', -1],
    ['next', 1],
  ])
    on(id, () => {
      hit = (hit + delta + matches.length) % matches.length;
      findMessages(false);
    });
  new ResizeObserver(() => {
    if (state.view === 'cockpit' && state.bottom) scrollEnd();
  }).observe(feed);
}

function showEngine() {
  const text = input.value.trim();
  const old = /^\/(?:agy|workbuddy|codex|wsl|dsh|deepseek)(?:\s|$)/i.test(text);
  const task = /^\/schedule(?:\s|$)/i.test(text);
  const note = $('engine-note');
  if (threads.isWechat() && !state.noteId) {
    note.hidden = false;
    note.textContent = '在电脑上继续提问，消息和回复只在这里显示。';
    return;
  }
  note.hidden = !!state.noteId || (!old && !(task && $('schedule-hint').hidden));
  note.textContent = old ? '请在「新建会话」选择助手，正文里无需输入助手名称。'
    : threads.engine() !== 'default' ? '定时任务由本机 Codex 运行。请在「定时任务」页创建。' : '例如，每天早上 9 点汇总员工汇报';
}

export { fitInput, scrollEnd, toggleFind, showEngine, focusChat, renderChat, patchThinkingBubble, bindInterview, prompts, setNote, submitCard, stopWaiting, bindChat }
