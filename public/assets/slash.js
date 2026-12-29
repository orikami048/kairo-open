(() => {
  'use strict';

  const commands = [
    ['/grill-me', '逐步追问，帮你理清想法和需求', 'M9 18H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-5l-5 4z M10 9a2 2 0 1 1 3 1.73c-.7.4-1 .6-1 1.27 M12 15h.01'],
    ['/schedule', '创建、查看或管理定时任务', 'M20 10V7a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h5 M7 3v4 M16 3v4 M3 10h13 M22 17a5 5 0 1 1-10 0 5 5 0 1 1 10 0 M17 14v3l2 1'],
  ];

  function init() {
    const input = document.getElementById('chat-input');
    const form = input?.form;
    if (!form || document.getElementById('slash-menu')) return;

    const reply = document.getElementById('reply-context');
    const menu = document.createElement('div');
    menu.id = 'slash-menu';
    menu.hidden = true;
    menu.setAttribute('role', 'listbox');
    menu.setAttribute('aria-label', '聊天命令');
    const rows = commands.map(([name, help, path], index) => {
      const row = document.createElement('div');
      row.id = 'slash-option-' + index;
      row.setAttribute('role', 'option');
      // Only static icon paths and labels from the command list enter this markup.
      row.innerHTML =
        '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="' + path + '"/></svg>' +
        '<strong>' + name + '</strong><span>' + help + '</span>' +
        '<kbd aria-hidden="true">↵</kbd>';
      row.addEventListener('pointermove', e => {
        if (e.pointerType === 'mouse' && !row.hidden) highlight(index);
      });
      row.addEventListener('click', () => complete(index));
      menu.append(row);
      return row;
    });
    document.body.append(menu);
    const hint = document.createElement('span');
    hint.className = 'key-hint';
    hint.id = 'slash-hint';
    hint.textContent = '↑↓ 选择 · Enter / Tab 补全 · Esc 收起';
    hint.hidden = true;
    form.querySelector('.key-hint')?.after(hint);
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-controls', menu.id);
    input.setAttribute('aria-haspopup', 'listbox');

    let composing = false;
    let prefix = '';
    let selected = -1;

    function query() {
      if (composing || input.dataset.channel === 'weixin' || input.readOnly || input.disabled || reply?.hidden === false ||
          document.activeElement !== input || input.selectionStart !== input.selectionEnd ||
          input.selectionEnd !== input.value.length) return '';
      return /^\/[a-z-]*$/i.test(input.value) ? input.value.toLowerCase() : '';
    }

    function close() {
      menu.hidden = true;
      hint.hidden = true;
      input.removeAttribute('aria-describedby');
      input.removeAttribute('aria-activedescendant');
      prefix = '';
      selected = -1;
    }

    function highlight(index) {
      if (selected === index) return;
      selected = index;
      rows.forEach((row, i) => row.setAttribute('aria-selected', String(i === index)));
      input.setAttribute('aria-activedescendant', rows[index].id);
    }

    // The interview panel can make the composer a clipping scroll container.
    function position() {
      if (menu.hidden) return;
      const rect = form.getBoundingClientRect();
      const viewport = window.visualViewport;
      const top = viewport?.offsetTop ?? 0;
      const bottom = top + (viewport?.height ?? window.innerHeight);
      if (!rect.width || rect.top > bottom || rect.top - top < 62) return close();
      menu.style.left = rect.left + 'px';
      menu.style.width = rect.width + 'px';
      menu.style.bottom = window.innerHeight - rect.top + 7 + 'px';
      menu.style.maxHeight = rect.top - top - 14 + 'px';
      const row = rows[selected];
      if (row.offsetTop < menu.scrollTop) menu.scrollTop = row.offsetTop;
      else if (row.offsetTop + row.offsetHeight > menu.scrollTop + menu.clientHeight)
        menu.scrollTop = row.offsetTop + row.offsetHeight - menu.clientHeight;
    }

    function update() {
      const next = query();
      if (!next) return close();
      if (next === prefix) return;
      rows.forEach((row, i) => { row.hidden = !commands[i][0].startsWith(next) || (commands[i][0] === '/schedule' && input.dataset.assistant && input.dataset.assistant !== 'default'); });
      const first = rows.findIndex(row => !row.hidden);
      if (first < 0) return close();
      prefix = next;
      menu.hidden = false;
      hint.hidden = false;
      input.setAttribute('aria-describedby', hint.id);
      highlight(first);
      position();
    }

    function complete(index) {
      if (menu.hidden || rows[index].hidden || query() !== prefix) return close();
      const name = commands[index][0];
      close();
      input.setRangeText(name + ' ', 0, input.value.length, 'end');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus({ preventScroll: true });
    }

    menu.addEventListener('pointerdown', e => e.preventDefault());
    input.addEventListener('focus', update);
    input.addEventListener('blur', close);
    input.addEventListener('input', update);
    input.addEventListener('compositionstart', () => { composing = true; close(); });
    input.addEventListener('compositionend', () => { composing = false; update(); });
    document.addEventListener('selectionchange', () => {
      if (!menu.hidden && query() !== prefix) close();
    });
    // Capture before app.js handles Enter on the textarea and Escape on document.
    input.addEventListener('keydown', e => {
      if (e.defaultPrevented) return;
      if (composing || e.isComposing || e.keyCode === 229) {
        if (e.key === 'Enter' || e.key === 'Escape') e.stopImmediatePropagation();
        return;
      }
      if (menu.hidden || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      if (query() !== prefix) return close();
      if (!['ArrowUp', 'ArrowDown', 'Enter', 'Tab', 'Escape'].includes(e.key)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.key === 'Escape') return close();
      if (e.key === 'Enter' || e.key === 'Tab') return complete(selected);
      const delta = e.key === 'ArrowUp' ? -1 : 1;
      let index = selected;
      do {
        index = (index + delta + rows.length) % rows.length;
      } while (rows[index].hidden);
      highlight(index);
      position();
    }, true);

    window.addEventListener('resize', position);
    window.addEventListener('scroll', e => {
      if (e.target !== menu) position();
    }, true);
    window.visualViewport?.addEventListener('resize', position);
    window.visualViewport?.addEventListener('scroll', position);
    new ResizeObserver(position).observe(form);
    update();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
