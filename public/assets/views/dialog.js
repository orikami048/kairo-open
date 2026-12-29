import { $ } from './shared.js'

function ask(message, initial, opts = {}) {
  const dialog = $('ask-dialog')
  const field = $('ask-value')
  const okBtn = dialog.querySelector('button[value="ok"]')
  if (dialog.open) return Promise.resolve(null)
  const editing = initial !== undefined
  $('ask-title').textContent = opts.title || (editing ? '填写信息' : '确认操作')
  $('ask-message').textContent = message
  if (okBtn) okBtn.textContent = opts.confirmLabel || '确定'
  field.hidden = !editing
  field.value = initial ?? ''
  dialog.returnValue = ''
  $('ask-cancel').onclick = () => dialog.close()
  return new Promise(resolve => {
    dialog.addEventListener('close', () => {
      const value = field.value
      field.value = ''
      if (okBtn) okBtn.textContent = '确定'
      resolve(dialog.returnValue === 'ok' ? value : null)
    }, { once: true })
    dialog.showModal()
    if (editing) { field.focus(); field.select() }
    else $('ask-cancel').focus()
  })
}

export const askText = (message, initial = '') => ask(message, initial)
export const askConfirm = async (titleOrMessage, detail, confirmLabel) => {
  if (detail !== undefined) {
    return (await ask(detail, undefined, { title: titleOrMessage, confirmLabel })) !== null
  }
  return (await ask(titleOrMessage)) !== null
}
