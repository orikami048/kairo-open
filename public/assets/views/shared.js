

const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

function toast(text, type = 'info') {
  for (const previous of document.querySelectorAll('.toast')) {
    if (previous.textContent === text) previous.remove();
  }
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = text;
  (document.querySelector('dialog[open]') || $('toast-stack')).appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

// 旧版仍有飞书长连接时，仅在本机临时接入新版调度。主服务升级后自动切回同源。

const upgradeOrigin = 'http://127.0.0.1:3189';
async function api(url, options = {}) {
  if (state.upgradeEvents && (url.startsWith('/api/weixin') || url.startsWith('/api/schedules') || url.startsWith('/api/conversations') || (url.startsWith('/api/cards/') && !state.threads.legacy()))) url = upgradeOrigin + url;
  if (state.upgradeEvents && url === '/api/chat' && /\/schedule|定时任务|每天|每周|每日|工作日|每晚|每早|明天|今天|后天|暂停|启用|停用|关闭|取消|恢复|修改|移除|删除|调整|改到|改成|改为/.test(options.body.text)) {
    const result = await api(upgradeOrigin + '/api/schedule-command', options);
    if (result.handled) return result;
  }
  const defaultTimeout = /\/api\/agents\/(?:(?:agy|workbuddy|dsh)\/login|test)/.test(url) ? 120000 : 15000;
  const timeoutMs = options.timeoutMs ?? defaultTimeout;
  const signal = options.signal || (typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined);
  const res = await fetch(url, {
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
    ...options,
    signal,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json.error || json.message || `请求失败 (${res.status})`);
  return json;
}

const paths = {
  globe: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM3 12h18M12 3c-5 4-5 14 0 18 5-4 5-14 0-18Z',
  panel: 'M4 3.5h16a1 1 0 011 1v15a1 1 0 01-1 1H4a1 1 0 01-1-1v-15a1 1 0 011-1ZM9 4v16',
  menu: 'M3 6h18M3 12h18M3 18h18',
  x: 'M6 6l12 12M18 6 6 18',
  up: 'm6 15 6-6 6 6',
  down: 'm6 9 6 6 6-6',
  left: 'm15 6-6 6 6 6',
  right: 'm9 6 6 6-6 6',
  arrowUp: 'M12 20V4m-7 7 7-7 7 7',
  arrowDown: 'M12 4v16m7-7-7 7-7-7',
  search: 'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0Zm-2 5.5 5 5',
  plus: 'M5 12h14M12 5v14',
  check: 'm4 12 5 5L20 6',
  chat: 'M9 19H5l-2 2V7a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v9a3 3 0 0 1-3 3H9ZM8 10h8M8 14h5',
  decide: 'M21 12v6a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V6a3 3 0 0 1 3-3h9M8 11l4 4 9-10',
  reports: 'M3 7h18v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Zm0 7h5l2 3h4l2-3h5M6 3h12',
  clock: 'M21.5 12a9.5 9.5 0 1 1-19 0 9.5 9.5 0 0 1 19 0ZM12 6.5V12l3.8 2.3',
  pause: 'M8 5v14M16 5v14',
  play: 'M6 4v16l13-8z',
  trash: 'M3 6h18M9 6V3h6v3M5 6l1 14a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1l1-14M10 10v7m4-7v7',
  edit: 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z',
  chart: 'M6 3h9l5 5v11a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM14 3v6h6M8 17v-3m4 3v-6m4 6v-4',
  tag: 'M3 4v8l9 9a1.5 1.5 0 0 0 2 0l7-7a1.5 1.5 0 0 0 0-2l-9-9H4a1 1 0 0 0-1 1ZM9.5 8A1.5 1.5 0 1 1 6.5 8a1.5 1.5 0 0 1 3 0Z',
  book: 'M12 6C9 4 5 4 2 5v14c3-1 7-1 10 1 3-2 7-2 10-1V5c-3-1-7-1-10 1Zm0 0v14',
  settings:
    'M10 2h4l.7 2.6 2 .9 2.5-1.1 2 3.5-2 2.1.2 2-.2 2 2 2.1-2 3.5-2.5-1.1-2 .9L14 22h-4l-.7-2.6-2-.9-2.5 1.1-2-3.5 2-2.1-.2-2 .2-2-2-2.1 2-3.5 2.5 1.1 2-.9L10 2Zm5.4 10a3.4 3.4 0 1 1-6.8 0 3.4 3.4 0 0 1 6.8 0Z',
  moon: 'M20.8 13.5A9 9 0 1 1 10.5 3.2a7.8 7.8 0 0 0 10.3 10.3Z',
  sun: 'M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1',
  spark: 'M10 3c1.2 6.7 2.3 7.8 9 9-6.7 1.2-7.8 2.3-9 9-1.2-6.7-2.3-7.8-9-9 6.7-1.2 7.8-2.3 9-9ZM19 2v6m-3-3h6',
  layers: 'm12 3 10 5-10 5L2 8l10-5Zm-10 9 10 5 10-5M2 16l10 5 10-5',
  reply: 'M9 5 2 12l7 7M3 12h9a9 9 0 0 1 9 9',
  info: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 11v5m0-9v.5',
  warn: 'M10 4a2.3 2.3 0 0 1 4 0l8 14a2 2 0 0 1-2 3H4a2 2 0 0 1-2-3ZM12 9v4m0 3v.4',
  copy: 'M8 10a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2ZM4 16a1 1 0 0 1-1-1V5a2 2 0 0 1 2-2h10a1 1 0 0 1 1 1',
  file: 'M6 2h8l6 6v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2ZM14 2v6h6M8 12h8m-8 4h6',
  folder: 'M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z',
  block: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM6 6l12 12',
  shield: 'M12 3 4 6.5v5.5c0 5 3.4 8.5 8 10 4.6-1.5 8-5 8-10V6.5L12 3Z',
  activity: 'M2 12h5l3-9 4 18 3-9h5',
  scale: 'M12 3v18M5 7h14M7 7l-3 7a3 3 0 0 0 6 0L7 7Zm10 0-3 7a3 3 0 0 0 6 0l-3-7ZM8 21h8',
  briefcase: 'M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M4 7h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2Z',
};
const icon = (name) =>
  `<svg class="ico" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8"><path d="${paths[name]}"/></svg>`;
const logo = '<span class="logo" aria-hidden="true"></span>';
const views = {
  cockpit: ['对话', 'chat'],
  decisions: ['待拍板', 'decide'],
  reports: ['员工汇报', 'reports'],
  schedules: ['定时任务', 'clock'],
  tags: ['记忆中心', 'tag'],
  knowledge: ['知识库', 'book'],
  specialists: ['专业助手', 'scale'],
  agents: ['AI 助手', 'layers'],
  skills: ['技能', 'spark'],
  settings: ['远程连接', 'globe'],
  license: ['授权与更新', 'shield'],
  runtime: ['服务状态', 'activity'],
};
const state = { revision: 0,
  data: null,
  view: 'cockpit',
  tagFilter: '全部',
  decisionFilter: '待处理',
  reportFilter: '全部',
  reportMode: 'chat',
  activeDoc: null,
  whitelistDraft: [],
  configDirty: false,
  sending: false,
  pending: new Set(),
  noteId: null,
  draft: '',
  waiting: null,
  latestId: null,
  bottom: true,
};
const mobile = matchMedia('(max-width: 760px)');
const feed = $('chat-feed');
const input = $('chat-input');
const on = (id, fn, event = 'click') => $(id).addEventListener(event, fn);
const buttonLabel = (el, label) => {
  el.title = label;
  el.setAttribute('aria-label', label);
};
const blank = (name, title, detail = '', action = '') =>
  `<div class="empty"><i>${icon(name)}</i><h2>${esc(title)}</h2>${detail ? `<p>${esc(detail)}</p>` : ''}${action}</div>`;
const search = (id, ...parts) => parts.join(' ').toLowerCase().includes($(id).value.trim().toLowerCase());
function parseTimestamp(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (raw instanceof Date) return isNaN(+raw) ? null : raw;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    const ms = raw < 1e11 ? raw * 1000 : raw;
    const date = new Date(ms);
    return isNaN(+date) ? null : date;
  }
  const str = String(raw).trim();
  if (!str) return null;
  if (/^\d{10,13}$/.test(str)) {
    const num = Number(str);
    const ms = str.length === 10 || num < 1e11 ? num * 1000 : num;
    const date = new Date(ms);
    return isNaN(+date) ? null : date;
  }
  const normalized = str.includes('T')
    ? str
    : /[zZ]|[+-]\d{2}:?\d{2}$/.test(str)
      ? str.replace(' ', 'T')
      : str.replace(' ', 'T') + 'Z';
  const date = new Date(normalized);
  return isNaN(+date) ? null : date;
}
function stamp(raw, timeOnly = false) {
  const date = parseTimestamp(raw);
  if (!date) return '';
  const hm = date.toTimeString().slice(0, 5);
  const today = date.toDateString() === new Date().toDateString();
  return timeOnly || today ? hm : `${date.getMonth() + 1}月${date.getDate()}日 ${hm}`;
}
function dayKey(raw) {
  const date = parseTimestamp(raw);
  if (!date) return '';
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}
function dayLabel(raw) {
  const date = parseTimestamp(raw);
  if (!date) return '';
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return '今天';
  const yest = new Date(now);
  yest.setDate(now.getDate() - 1);
  if (date.toDateString() === yest.toDateString()) return '昨天';
  return date.getFullYear() === now.getFullYear()
    ? `${date.getMonth() + 1}月${date.getDate()}日`
    : `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
}
// Only add our own formatting elements. Never interpret model or document HTML.
function rich(text) {
  const inline = (s) =>
    esc(s).replace(/`([^`\n]+)`|\*\*([^*\n]+)\*\*/g, (_, code, bold) =>
      code ? `<code>${code}</code>` : `<strong>${bold}</strong>`,
    );
  return String(text || '')
    .split(/```[^\n`]*\n([\s\S]*?)```/g)
    .map((chunk, i) => {
      if (i % 2) return `<pre>${esc(chunk)}</pre>`;
      return chunk
        .trim()
        .split(/\n\s*\n/)
        .map((p) =>
          p
            .split('\n')
            .map((line) => {
              if (/^#{1,6}\s/.test(line)) return `<b class="heading">${inline(line.replace(/^#+\s+/, ''))}</b>`;
              return inline(line.replace(/^\s*[-*]\s+/, '• '));
            })
            .join('<br>'),
        )
        .filter(Boolean)
        .map((p) => `<p>${p}</p>`)
        .join('');
    })
    .join('');
}
function showSheet(title, html) {
  $('sheet-title').textContent = title;
  $('sheet-body').innerHTML = html;
  $('sheet').showModal();
}
const tabs = (id, values, selected) => {
  const html = values
    .map(
      ([v, label, n]) =>
        `<button data-filter="${esc(v)}" aria-pressed="${selected === v}">${esc(label)}${n != null ? `<small>${n}</small>` : ''}</button>`,
    )
    .join('');
  replace(id, html);
};
function replace(id, html) {
  const el = $(id);
  if (el.rendered === html) return;
  el.rendered = html;
  el.innerHTML = html;
}
const assistantNames = { default: 'Codex', agy: 'Antigravity', workbuddy: 'WorkBuddy', dsh: 'DeepSeek' };
const engines = { ...assistantNames, agy: 'Antigravity (agy)', dsh: 'DeepSeek Harness (dsh)' };
async function busy(btn, fn) {
  if (btn.disabled) return;
  btn.disabled = true;
  try {
    await fn();
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    btn.disabled = false;
  }
}

export { $, icon, buttonLabel, mobile, engines, state, views, on, showSheet, tabs, replace, blank, esc, stamp, dayKey, dayLabel, api, rich, search, feed, input, logo, busy, toast, assistantNames, upgradeOrigin }
