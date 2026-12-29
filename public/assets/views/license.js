import { $, state, esc, icon, api, on, toast, stamp, busy } from './shared.js'
import { askConfirm } from './dialog.js'
import { refreshState } from './updates.js'

let pendingDevices = []
let activating = false
let checkingUpdate = false

function renderDevicePicker(devices = [], quota) {
  pendingDevices = devices
  $('license-device-picker').hidden = !devices.length
  $('license-device-list').innerHTML = devices.map(dev => `
    <label class="license-device-option">
      <input type="radio" name="replaceDeviceId" value="${esc(dev.deviceId)}" required>
      <span class="license-device-info">
        <strong>${esc(dev.deviceName || '未命名电脑')}</strong>
        <small>上次使用 ${esc(stamp(dev.lastSeenAt))}</small>
        <small>激活时间 ${esc(stamp(dev.activatedAt))}</small>
      </span>
    </label>
  `).join('')
  const remaining = quota ? `还可换机 ${quota.remaining30d} 次。` : ''
  $('license-quota-hint').textContent = `已达 ${devices.length} 台上限。请选择要停用的旧电脑，下次联网时生效。${remaining}`
  syncActivation()
}

function syncActivation() {
  const submit = $('btn-license-activate')
  const choosing = pendingDevices.length > 0
  const selected = $('license-device-list').querySelector('input:checked')
  submit.disabled = activating || !$('license-key-input').value.trim() || (choosing && !selected)
  submit.textContent = activating ? '正在激活…' : choosing ? '停用所选电脑，激活本机' : '立即激活'
}

export function renderLicenseGate(d) {
  const gate = $('license-gate')
  const locked = Boolean(d.locked)
  const opening = locked && gate.hidden
  gate.hidden = !locked
  document.body.classList.toggle('license-locked', locked)
  document.querySelector('.shell').inert = locked
  if (!locked) return
  const lic = d.license || {}
  const unavailable = lic.status === 'misconfigured' || lic.serverConfigured === false
  $('license-gate-title').textContent = unavailable ? '暂时无法激活' : lic.status === 'revoked' ? '本机授权已失效' : '激活 Kairo'
  $('license-gate-desc').textContent = unavailable ? '请联系客服获取帮助。'
    : lic.status === 'revoked' ? lic.detail || '请重新激活或联系客服。'
    : lic.status === 'invalid' ? '请重新输入授权码激活这台电脑。' : '联网激活一次，以后离线也能用。'
  $('license-gate-device').textContent = `${lic.deviceName || '本机'} · Kairo v${d.server?.version || '0.1.0'}`
  $('license-activate-form').hidden = unavailable
  if (opening) {
    $('license-key-input').value = ''
    $('license-gate-error').hidden = true
    renderDevicePicker()
    if (!unavailable) $('license-key-input').focus({ preventScroll: true })
  }
}

function renderUpdate(d) {
  const upd = d.update || {}
  const check = $('btn-check-update')
  const install = $('btn-install-update')
  const working = upd.downloading || upd.checking || checkingUpdate
  const ready = upd.readyVersion
  const canRestart = d.server?.canRestart
  $('license-version').textContent = 'v' + (upd.currentVersion || d.server?.version || '0.1.0')
  check.hidden = !upd.enabled || !!ready
  check.disabled = !!working
  check.textContent = upd.downloading ? '下载中…' : working ? '检查中…' : upd.lastError ? '重试' : '检查更新'
  install.hidden = !ready || !canRestart
  let hint
  if (ready) hint = canRestart ? `新版本 v${ready} 已下载` : `退出并重新打开 Kairo，即可更新到 v${ready}。`
  else if (!upd.enabled) hint = d.license?.enforced ? '自动更新暂不可用，请联系客服。' : '开发版不支持自动更新'
  else if (working) hint = upd.downloading ? '正在下载新版本，可以继续使用。' : '正在检查新版本…'
  else if (upd.lastError) hint = '更新未完成，当前版本仍可使用。'
  else hint = upd.lastCheckedAt ? `上次检查 ${stamp(upd.lastCheckedAt)}` : '有新版本时会自动下载'
  $('runtime-update-hint').textContent = hint
  const details = ready ? upd.readyNotes : !working && upd.enabled && upd.lastError
  const fold = $('update-details')
  if (!details) fold.open = false
  fold.hidden = !details
  $('update-details-label').textContent = ready ? '更新内容' : '查看原因'
  $('update-details-text').textContent = details || ''
}

function showLicenseDetails(open) {
  $('license-details').hidden = !open
  $('btn-license-details').setAttribute('aria-expanded', String(open))
  $('btn-license-details').textContent = open ? '收起详情' : '管理授权'
}

export function renderLicenseSection(d) {
  renderUpdate(d)
  const lic = d.license || {}
  const active = lic.enforced && lic.licensed
  const badge = $('runtime-license-badge')
  badge.textContent = !lic.enforced ? '无需激活' : active ? '永久有效' : '未激活'
  badge.className = active ? 'chip green' : 'chip'
  $('runtime-license-summary').textContent = !lic.enforced ? '这台电脑可以直接使用'
    : !active ? '请先激活这台电脑' : lic.lastCheckStatus === 'offline' ? '暂时无法联网，仍可离线使用'
    : [lic.activeSeats && `已激活 ${lic.activeSeats} 台`, lic.maxDevices && `最多可用 ${lic.maxDevices} 台电脑`].filter(Boolean).join('，') || '这台电脑已激活'
  $('btn-license-details').hidden = !active
  if (!active) {
    showLicenseDetails(false)
    return
  }
  const quota = lic.quota
  const facts = [
    ['授权给', lic.customerName],
    ['这台电脑', lic.deviceName],
    ['授权码', lic.maskedKey],
    ['上次检查', stamp(lic.lastCheckedAt)],
    ['换机或解绑', quota && (quota.remaining30d ? `30 天内还可用 ${quota.remaining30d} 次，共 ${quota.limit30d} 次` : '次数已用完，请联系客服。')],
  ]
  $('license-facts').innerHTML = facts.filter(([,value]) => value)
    .map(([name,value]) => `<dt>${name}</dt><dd>${esc(value)}</dd>`).join('')
  $('btn-verify-license').hidden = !lic.serverConfigured
  $('btn-unbind-license').hidden = !lic.serverConfigured || quota?.remaining30d === 0
}

function bindContacts() {
  for (const host of document.querySelectorAll('.support-contacts')) {
    host.append($('support-contacts-template').content.cloneNode(true))
    for (const btn of host.querySelectorAll('[data-copy-label]')) {
      const number = btn.closest('.support-contact').querySelector('strong')
      const label = btn.querySelector('span')
      const text = label.textContent
      const symbol = btn.querySelector('i')
      symbol.innerHTML = icon('copy')
      let timer
      btn.addEventListener('click', async () => {
        clearTimeout(timer)
        try {
          await navigator.clipboard.writeText(number.textContent)
          symbol.innerHTML = icon('check')
          label.textContent = '已复制'
        } catch {
          window.getSelection()?.selectAllChildren(number)
          label.textContent = '请手动复制'
        }
        timer = setTimeout(() => { label.textContent = text; symbol.innerHTML = icon('copy') }, 2000)
      })
    }
  }
}

export function bindLicense() {
  bindContacts()
  const form = $('license-activate-form')
  const key = $('license-key-input')
  const error = $('license-gate-error')
  key.addEventListener('input', () => {
    if (pendingDevices.length) renderDevicePicker()
    error.hidden = true
    syncActivation()
  })
  on('license-device-list', syncActivation, 'change')
  form.addEventListener('submit', async ev => {
    ev.preventDefault()
    if (activating || $('btn-license-activate').disabled) return
    const licenseKey = key.value.trim()
    const selected = form.querySelector('input[name="replaceDeviceId"]:checked')
    const replaceDeviceId = selected?.value
    if (!licenseKey || (pendingDevices.length && !replaceDeviceId)) return
    error.hidden = true
    activating = true
    key.readOnly = true
    syncActivation()
    const radios = form.querySelectorAll('input[type=radio]')
    radios.forEach(radio => { radio.disabled = true })
    try {
      const res = await api('/api/license/activate', {
        method: 'POST', timeoutMs: 25000,
        body: { licenseKey, ...(replaceDeviceId ? { replaceDeviceId } : {}) },
      })
      if (!res.ok) {
        const full = res.code === 'DEVICE_LIMIT_REACHED'
        const exhausted = res.code === 'TRANSFER_LIMIT_EXCEEDED' || (full && res.quota?.remaining30d === 0)
        if (full && !exhausted && res.activeDevices?.length) {
          renderDevicePicker(res.activeDevices, res.quota)
          $('license-device-picker').scrollIntoView({ block: 'nearest' })
          return
        }
        if (exhausted || res.code === 'REPLACE_TARGET_NOT_ACTIVE') renderDevicePicker()
        error.textContent = exhausted ? '换机次数已用完，请联系客服。' : res.error || '激活失败，请检查授权码。'
        error.hidden = false
        return
      }
      key.value = ''
      renderDevicePicker()
      toast('这台电脑已激活', 'success')
      await refreshState()
    } catch {
      error.textContent = '暂时无法激活，请检查网络后重试。'
      error.hidden = false
    } finally {
      activating = false
      key.readOnly = false
      radios.forEach(radio => { radio.disabled = false })
      syncActivation()
    }
  })

  on('btn-license-details', () => showLicenseDetails($('license-details').hidden))
  on('btn-check-update', async () => {
    if (checkingUpdate || !state.data?.update?.enabled) return
    checkingUpdate = true
    renderUpdate(state.data)
    try {
      // 后端检查最多 15 秒，下载最多 120 秒。避免下载还在继续时就报失败。
      const res = await api('/api/updates/check', { method: 'POST', timeoutMs: 150000 })
      if (res.ok && !res.available) toast('已是最新版本', 'success')
      if (!res.ok) toast('更新未完成，请查看原因后重试', 'error')
    } catch {
      toast('暂时无法获取更新状态，请稍后再试', 'error')
    } finally {
      await refreshState()
      checkingUpdate = false
      renderUpdate(state.data)
    }
  })

  on('btn-verify-license', e => busy(e.currentTarget, async () => {
    const res = await api('/api/license/check', { method: 'POST' })
    if (res.outcome === 'valid') toast('授权正常', 'success')
    else if (res.outcome === 'revoked') toast('本机授权已失效', 'error')
    else if (res.outcome === 'offline') toast('暂时无法联网，仍可离线使用')
    else toast('暂时无法检查授权，请稍后再试')
    await refreshState()
  }))

  on('btn-unbind-license', async e => {
    const btn = e.currentTarget
    const ok = await askConfirm('解绑这台电脑？',
      '解绑后，这台电脑上的 Kairo 将立即停用。你可以在新电脑上用原授权码激活。解绑会用掉 1 次换机机会。',
      '确认解绑')
    if (!ok) return
    await busy(btn, async () => {
      const res = await api('/api/license/unbind', { method: 'POST', body: { confirm: true }, timeoutMs: 25000 })
      if (res.ok) {
        showLicenseDetails(false)
        toast('已解绑这台电脑', 'success')
      } else toast(res.error || '解绑失败，请稍后再试', 'error')
      await refreshState()
    })
  })
}
