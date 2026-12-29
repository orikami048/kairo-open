(() => {
  'use strict';

  const labels = {
    offline: ['未连接', '', '选择助手后，用微信扫码连接。'],
    loading: ['连接中', 'purple', '正在准备连接，请稍候。'],
    waiting: ['等待扫码', 'purple', '用自己的微信扫描右侧二维码，请勿转发。'],
    scanned: ['已扫码', 'blue', '请在手机微信上确认登录。'],
    verify: ['等待验证', 'amber', '请输入微信提示的验证码。'],
    connected: ['已连接', 'green', '在微信里给助手发一句话，主页就会出现对话。'],
    retrying: ['正在重连', 'amber', '连接暂时中断，正在自动重试。'],
    expired: ['已过期', 'amber', '登录已过期，请刷新二维码后重新扫码。'],
    error: ['连接失败', 'red', '请检查微信登录状态，再重新扫码。'],
  };

  window.createWeixinPanel = function ({ api, toast, openThread, agents, isReady = () => true }) {
    const root = document.getElementById('view-weixin');
    root.innerHTML = `
      <div class="settings-stack">
        <div class="group-head">
          <h3 id="wx-account"></h3>
          <button class="btn" id="wx-refresh">刷新状态</button>
        </div>
        <section class="settings-group">
          <div class="wx-connect">
            <div>
              <p id="wx-hint"></p>
              <div id="wx-picker">
                <label for="wx-engine">回复助手</label>
                <select id="wx-engine"></select>
                <p class="meta" id="wx-empty">暂无可用助手，请先在设置中检测本机助手。</p>
              </div>
              <form class="wx-row" id="wx-verify" autocomplete="off" hidden>
                <input id="wx-code" aria-label="微信验证码" placeholder="验证码" inputmode="numeric" autocomplete="off" spellcheck="false" required>
                <button class="btn primary">确认验证</button>
              </form>
              <p class="wx-warning" role="alert" id="wx-warning" hidden></p>
              <div class="wx-row" id="wx-actions">
                <button class="btn primary" id="wx-login">扫码连接</button>
                <button class="btn" id="wx-stop"></button>
              </div>
            </div>
            <img id="wx-qr" alt="微信登录二维码" draggable="false" hidden>
          </div>
          <p class="meta wx-note">连接后，助手仅回复已配对联系人的新私聊文字，不加载业务资料，也不接收或处理任何审批与决策卡通知。</p>
        </section>
        <section class="settings-group">
          <h3>联系人配对</h3>
          <p class="wx-sub">扫码人自动配对。其他人需要你同意，助手才会回复对方最近一条待处理的消息。</p>
          <div id="wx-peers"></div>
        </section>
        <section class="settings-group">
          <div class="group-head">
            <h3>回复与测试日志</h3>
            <button type="button" class="btn" id="wx-test" disabled>测试回复</button>
          </div>
          <p class="meta">仅保留最近 30 条，不记录聊天内容。测试会调用一次助手，可能消耗额度，不发微信。</p>
          <div id="wx-logs" aria-live="polite"></div>
        </section>
      </div>
      <dialog id="wx-dialog" aria-labelledby="wx-title" aria-describedby="wx-detail">
        <div class="modal">
          <h3 id="wx-title"></h3><p id="wx-detail"></p>
          <div class="wx-row"><button class="btn" id="wx-cancel" autofocus>取消</button>
          <button class="btn" id="wx-confirm"></button></div>
        </div>
      </dialog>`;

    const el = (id) => root.querySelector('#wx-' + id);
    const picker = el('engine');
    const code = el('code');
    const qr = el('qr');
    const dialog = el('dialog');
    const endpoint = '/api/weixin';
    const page = document.getElementById('view-settings');
    const summary = document.getElementById('channel-wx-status');
    const toggle = document.getElementById('switch-weixin');
    const onPage = () => !page.hidden && !document.hidden;
    const visible = () => onPage() && !root.hidden;
    let state = { status: 'offline', peers: [] };
    let ready = false;
    let selected = '';
    let optionsKey;
    let busy = '';
    let reading = false;
    let queued = false;
    // A read started before a user action must never overwrite its result.
    let revision = 0;
    let timer;
    let warning = '';
    let peerKey;
    let confirmation;

    function updateAgents() {
      const list = agents();
      const active = ready && !['offline', 'expired', 'error'].includes(state.status);
      if (ready && !selected) selected = active ? state.engine : list[0]?.id || '';
      const current = active ? state.engine : selected;
      const options = [...list];
      if (active && !list.some((item) => item.id === current)) {
        options.push({ id: current, name: current === 'workbuddy' ? 'WorkBuddy' : current === 'dsh' ? 'DeepSeek' : current === 'agy' ? 'Antigravity' : 'Codex' });
      }
      if (!options.length) options.push({ id: '', name: '暂无可用助手' });
      const key = JSON.stringify(options);
      if (optionsKey !== key) {
        picker.replaceChildren(...options.map(({ id, name }) => new Option(name, id)));
        optionsKey = key;
      }
      picker.value = options.some((o) => o.id === current) ? current : options[0].id;
      el('empty').hidden = active || !!list.length;
      picker.disabled = active || !!busy || !list.length || !ready;
    }

    function ask(action, title, detail, id) {
      confirmation = { action, id };
      el('title').textContent = title;
      el('detail').textContent = detail;
      el('confirm').textContent = action === 'revoke' ? '撤销配对' : '断开连接';
      dialog.showModal();
    }

    function displayName(name, fallback) {
      return name && !/(?:[a-z]+:\/\/|www\.|data:)/i.test(name) ? name : fallback;
    }

    function renderPeers() {
      const container = el('peers');
      const online = state.status === 'connected';
      const key = JSON.stringify([state.peers, online, ready, !!busy]);
      if (key === peerKey) return;
      peerKey = key;
      container.replaceChildren();
      if (!state.peers.length) {
        container.textContent = !ready ? '暂未获取配对信息' : online ? '暂无配对联系人' : '连接后可在这里管理联系人';
        return;
      }
      for (const peer of [...state.peers].sort((a, b) => Number(b.status === 'pending') - Number(a.status === 'pending'))) {
        const pending = peer.status === 'pending';
        const row = document.createElement('div');
        row.className = 'wx-row wx-peer';
        const name = document.createElement('strong');
        name.textContent = displayName(peer.name, '微信用户');
        const badge = document.createElement('span');
        badge.className = pending ? 'chip amber' : 'chip green';
        badge.textContent = pending ? '待确认' : '已配对';
        row.append(name, badge);
        function button(text, style, handler, disabled = false) {
          const btn = document.createElement('button');
          btn.className = style;
          btn.textContent = text;
          btn.disabled = disabled;
          btn.onclick = handler;
          row.append(btn);
        }
        const { id, thread } = peer;
        if (pending) {
          button('同意配对', 'btn primary', () => send('approve', { id }), !!busy || !online);
        } else {
          if (thread) button('查看会话', 'quiet accent', () => openThread(thread));
          button('撤销配对', 'quiet wx-danger', () =>
            ask('revoke', '撤销配对？', `助手将停止回复「${name.textContent}」的新消息。`, id), !!busy);
        }
        container.append(row);
      }
    }

    const results = {
      queued:'排队中', running:'生成中', settings:'本机配置', cancelled:'已取消', interrupted:'已中断',
      timeout:'响应超时', queue:'队列繁忙', auth:'登录异常', quota:'用量受限', network:'连接异常',
      unavailable:'助手不可用', empty:'回复为空', failed:'生成失败',
    };
    const delivery = {
      sending:'提交中', accepted:'已提交微信', expired:'发送失败 · 连接过期', failed:'发送失败',
      timeout:'发送超时', cancelled:'发送中断',
    };
    const duration = ms => ms < 1000 ? ms + ' ms' : (ms/1000).toFixed(1) + ' 秒';
    let logKey;
    function renderLogs() {
      el('test').disabled = !ready || !!busy || !!state.testing || state.status !== 'connected';
      el('test').textContent = state.testing ? '测试中…' : '测试回复';
      const logs = state.logs || [];
      const key = JSON.stringify(logs);
      if (logKey === key) return;
      logKey = key;
      const box = el('logs');
      box.replaceChildren();
      if (!logs.length) { box.textContent = '暂无记录，收到消息或测试后会在这里显示。'; return; }
      for (const item of logs) {
        const row = document.createElement('div');
        row.className = 'wx-log-row';
        const ok = ['ok','settings'].includes(item.result);
        const waiting = ['queued','running'].includes(item.result) || item.delivery === 'sending';
        const source = {weixin:'微信私聊',desktop:'本机续聊',test:'本机测试'}[item.source];
        const assistant = {default:'Codex',agy:'Antigravity',workbuddy:'WorkBuddy',dsh:'DeepSeek'}[item.engine];
        const time = new Date(item.startedAt).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
        let sent = delivery[item.delivery] || (item.source === 'weixin' ? '未发送' : '仅本机');
        if (!ok && item.delivery !== 'none') sent = '提示' + sent;
        const timings = [['会话排队',item.queueMs],['助手等待',item.modelMs],['微信请求',item.sendMs],['时限',item.timeoutMs]]
          .filter(([,ms]) => ms != null).map(([label,ms]) => label + ' ' + duration(ms)).join(' · ');
        const success = ok && ['none','accepted'].includes(item.delivery);
        const status = item.result === 'ok' ? (item.source === 'test' ? '测试通过' : '已生成') : results[item.result];
        const columns = [time, source, status || '未知', sent];
        const secondary = ['#' + item.id, [assistant,item.effort].filter(Boolean).join(' · '),
          item.finishedAt ? duration(item.finishedAt - item.startedAt) : '', ''];
        columns.forEach((value,index) => {
          const cell = document.createElement('div');
          const head = document.createElement('span');
          if (index === 2) head.className = 'chip ' + (waiting ? 'purple' : success ? 'green' : 'amber');
          head.textContent = value;
          cell.append(head);
          if (secondary[index]) {
            const note = document.createElement('small');
            note.textContent = secondary[index];
            cell.append(note);
          }
          row.append(cell);
        });
        row.title = timings;
        box.append(row);
      }
    }

    function render() {
      const { status, account } = state;
      const [label, , hint] = labels[status];
      const scanning = status === 'waiting' || status === 'scanned';
      const linked = status === 'connected' || status === 'retrying';
      const verifying = status === 'verify';
      el('account').textContent = displayName(account, '扫码登录');
      summary.dataset.status = ready ? status : 'unknown';
      summary.textContent = ready ? label : warning ? '暂不可用' : '检测中';
      toggle.setAttribute('aria-checked', String(linked || scanning || verifying));
      toggle.disabled = !ready || !!busy || status === 'loading';
      el('hint').textContent = ready ? hint : '';
      updateAgents();
      el('verify').hidden = !verifying;
      code.readOnly = !!busy;
      el('verify').querySelector('button').disabled = !!busy;
      const login = el('login');
      login.hidden = !ready || linked || verifying || status === 'loading';
      login.textContent = busy === 'login' ? '正在获取…' : scanning || status === 'expired' ? '刷新二维码' : status === 'error' ? '重新扫码' : '扫码连接';
      login.disabled = !!busy || !(scanning ? state.engine : picker.value);
      el('stop').hidden = !ready || status === 'offline';
      el('stop').textContent = linked ? '断开连接' : '取消登录';
      el('stop').disabled = !!busy;
      el('actions').hidden = login.hidden && el('stop').hidden;
      el('refresh').disabled = !!busy || reading;
      el('warning').textContent = warning;
      el('warning').hidden = !warning;
      renderPeers();
      renderLogs();
    }

    function clearQr() {
      qr.hidden = true;
      qr.removeAttribute('src');
    }

    function apply({ qr: src, error, status, engine, account, peers, logs, testing }, action, id) {
      if (!Object.hasOwn(labels, status) || !Array.isArray(peers)) throw new Error();
      const wasLinked = ['connected', 'retrying'].includes(state.status);
      const entering = status === 'verify' && state.status !== 'verify';
      if (dialog.open && (account !== state.account || status !== state.status ||
          (confirmation.id && !peers.some((p) => p.id === confirmation.id && p.status === 'allowed')))) dialog.close();
      state = { status, engine, account, peers, logs, testing };
      ready = true;
      warning = '';
      if (status !== 'verify' && status !== 'loading') code.value = '';
      else if (status === 'verify' && (error || action === 'verify')) warning = '验证未通过，请核对验证码后重试。';
      if (error && status !== 'verify') warning = error;
      if (visible() && ['waiting', 'scanned'].includes(status) &&
          typeof src === 'string' && /^data:image\/gif;base64,[A-Za-z0-9+/]+={0,2}$/.test(src)) {
        if (qr.getAttribute('src') !== src) qr.src = src;
        qr.hidden = false;
      } else {
        clearQr();
        if (status === 'waiting') warning = '二维码暂不可用，请刷新二维码。';
      }
      if (entering && visible()) {
        el('verify').hidden = false;
        code.focus();
      }
      if (error || status === 'error') return;
      if (action === 'disconnect' && status === 'offline') toast(wasLinked ? '已断开微信连接' : '已取消登录', 'success');
      if (action === 'approve' || action === 'revoke') {
        const allowed = peers.some((peer) => peer.id === id && peer.status === 'allowed');
        if (allowed === (action === 'approve')) toast(allowed ? '已同意配对' : '已撤销配对', 'success');
        else warning = '配对状态未更新，请刷新后重试。';
      }
    }

    function schedule() {
      clearTimeout(timer);
      if (!visible() || busy || reading) return;
      if (queued) return refresh();
      if (state.testing || ['loading', 'waiting', 'scanned', 'retrying'].includes(state.status)) {
        timer = setTimeout(refresh, warning || state.status === 'retrying' ? 5000 : 2000);
      }
    }

    async function refresh() {
      clearTimeout(timer);
      if (!onPage() || !isReady()) return;
      if (reading || busy) {
        updateAgents();
        queued = true;
        return;
      }
      queued = false;
      reading = true;
      render();
      const version = revision;
      try {
        const result = await api(endpoint);
        if (version === revision) apply(result);
      } catch {
        if (version === revision) warning = '暂时无法获取微信状态，请稍后刷新。';
      } finally {
        reading = false;
        render();
        schedule();
      }
    }

    async function send(action, body) {
      if (busy) return;
      revision++;
      busy = action;
      warning = '';
      clearTimeout(timer);
      render();
      try {
        apply(await api(endpoint + '/' + action, { method: 'POST', body }), action, body.id);
      } catch {
        warning = action === 'verify' ? '验证失败，请核对验证码后重试。' : '操作未完成，请刷新状态后重试。';
        toast(warning, 'error');
      } finally {
        busy = '';
        render();
        schedule();
      }
    }

    picker.onchange = () => { selected = picker.value; };
    el('login').onclick = () => send('login', { engine: picker.value });
    el('refresh').onclick = refresh;
    el('test').onclick = () => send('test', {});
    el('verify').onsubmit = (event) => {
      event.preventDefault();
      if (code.value.trim()) send('verify', { code: code.value.trim() });
      else code.focus();
    };
    el('stop').onclick = () => {
      if (['connected', 'retrying'].includes(state.status)) {
        ask('disconnect', '断开微信连接？', '断开后，助手将停止接收和回复微信消息。');
      } else send('disconnect', {});
    };
    el('cancel').onclick = () => dialog.close();
    el('confirm').onclick = () => {
      dialog.close();
      send(confirmation.action, confirmation.action === 'revoke' ? { id: confirmation.id } : {});
    };
    qr.oncontextmenu = (event) => event.preventDefault();
    qr.onerror = () => {
      if (qr.hidden) return;
      clearQr();
      warning = '二维码无法显示，请刷新二维码。';
      render();
    };
    function visibilityChanged() {
      if (visible()) {
        if (!reading && !busy) refresh();
      } else {
        clearTimeout(timer);
        clearQr();
        dialog.close();
      }
    }
    const observer = new MutationObserver(visibilityChanged);
    for (const node of [root, page]) observer.observe(node, { attributes: true, attributeFilter: ['hidden'] });
    document.addEventListener('visibilitychange', visibilityChanged);
    render();
    return { refresh };
  };
})();
