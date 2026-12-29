import type {
  DispatchDraftRecord,
  DispatchMode,
  DispatchRecord,
  DispatchSnapshot,
  DispatchTargetRecord,
  DispatchTargetStatus,
} from './contracts.ts'

const plain = (content: string) => ({ tag: 'plain_text', content })
const md = (content: string) => ({ tag: 'markdown', content })

function formatClock(iso: string | null): string {
  if (!iso) return ''
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return ''
  const d = new Date(ms)
  return d.toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false, hour: '2-digit', minute: '2-digit' })
}

function modeLabel(mode: DispatchMode): string {
  if (mode === 'task') return '任务办理'
  if (mode === 'collect') return '信息收集'
  return '通知确认'
}

function statusLine(target: DispatchTargetRecord, mode: DispatchMode): string {
  const name = target.displayName || target.employeeOpenId
  if (target.deliveryStatus === 'failed') return `❌ **${name}**　发送失败`
  if (target.deliveryStatus === 'unknown') return `❓ **${name}**　发送结果待核对`
  const ts = formatClock(target.lastReplyAt || target.acknowledgedAt)
  const suffix = ts ? ` · ${ts}` : ''
  const note = target.replySummary ? `（${target.replySummary.slice(0, 60)}）` : ''
  const map: Record<DispatchTargetStatus, string> = {
    pending: `⏳ **${name}**　等待回复`,
    acknowledged: mode === 'task'
      ? `🔄 **${name}**　已收到，办理中${suffix}${note}`
      : `✅ **${name}**　已确认收到${suffix}${note}`,
    replied: `💬 **${name}**　已回复${suffix}${note}`,
    blocked: `⚠️ **${name}**　遇到卡点${suffix}${note}`,
    declined: `🚫 **${name}**　无法办理${suffix}${note}`,
    completed: `✅ **${name}**　已完成${suffix}${note}`,
    cancelled: `⛔ **${name}**　已取消`,
  }
  return map[target.status] ?? `⏳ **${name}**`
}

export function renderEmployeeDispatchCard(dispatch: DispatchRecord, target: DispatchTargetRecord) {
  const isClosed = dispatch.status === 'cancelled' || target.status === 'cancelled'
  const isDone = dispatch.mode === 'ack'
    ? target.status === 'acknowledged' || target.status === 'completed'
    : target.status === 'completed' || (dispatch.mode === 'collect' && target.status === 'replied')
  const isBlocked = target.status === 'blocked' || target.status === 'declined'

  const template = isClosed ? 'grey'
    : isDone ? 'green'
    : isBlocked ? 'red'
    : target.status === 'acknowledged' || (target.status === 'replied' && dispatch.mode === 'task') ? 'wathet'
    : 'blue'

  const headerTitle = isClosed
    ? `⛔ 已取消 · ${dispatch.title}`
    : isDone
      ? `✅ 已同步老板 · ${dispatch.title}`
      : isBlocked
        ? `⚠️ 已上报卡点 · ${dispatch.title}`
        : (target.status === 'acknowledged' || target.status === 'replied') && dispatch.mode === 'task'
          ? `🔄 办理中 · ${dispatch.title}`
          : `📌 老板${modeLabel(dispatch.mode)} · ${dispatch.title}`

  const elements: unknown[] = [md(target.outboundText)]
  if (!isClosed && !isDone && !isBlocked && target.replySummary) {
    elements.push(md(`💬 **最新进展：** ${target.replySummary}`))
  }

  if (isClosed) {
    elements.push(md('该项协同通知已被老板取消，无需继续处理。'))
  } else if (isDone) {
    const doneNote = target.replySummary ? `\n补充说明：${target.replySummary}` : ''
    elements.push(md(`✅ **已记录并同步给老板**${doneNote}`))
  } else if (isBlocked) {
    elements.push(md(`⚠️ **已上报老板协助处理**${target.replySummary ? `\n说明：${target.replySummary}` : ''}`))
  } else {
    const buttons: unknown[] = []
    if (dispatch.mode === 'ack') {
      buttons.push({
        tag: 'button',
        text: plain('✅ 确认收到'),
        type: 'primary',
        value: {
          dispatch_action: 'emp_ack',
          dispatch_id: dispatch.id,
          target_id: target.id,
        },
      })
    } else if (dispatch.mode === 'task') {
      if (target.status === 'pending') {
        buttons.push({
          tag: 'button',
          text: plain('✅ 收到，开始办'),
          type: 'primary',
          value: {
            dispatch_action: 'emp_ack',
            dispatch_id: dispatch.id,
            target_id: target.id,
          },
        })
      } else {
        buttons.push({
          tag: 'button',
          text: plain('🎉 我已完成'),
          type: 'primary',
          value: {
            dispatch_action: 'emp_complete',
            dispatch_id: dispatch.id,
            target_id: target.id,
          },
        })
      }
      buttons.push({
        tag: 'button',
        text: plain('⚠️ 遇到卡点'),
        type: 'danger',
        value: {
          dispatch_action: 'emp_block',
          dispatch_id: dispatch.id,
          target_id: target.id,
        },
      })
    } else {
      buttons.push({
        tag: 'button',
        text: plain('✅ 确认收到'),
        type: 'default',
        value: {
          dispatch_action: 'emp_ack',
          dispatch_id: dispatch.id,
          target_id: target.id,
        },
      })
      buttons.push({
        tag: 'button',
        text: plain('⚠️ 暂缺资料 / 卡点'),
        type: 'danger',
        value: {
          dispatch_action: 'emp_block',
          dispatch_id: dispatch.id,
          target_id: target.id,
        },
      })
    }

    if (buttons.length) {
      elements.push({
        tag: 'column_set',
        flex_mode: 'none',
        horizontal_spacing: 'small',
        columns: buttons.map(btn => ({ tag: 'column', width: 'auto', elements: [btn] })),
      })
    }

    const placeholder = dispatch.mode === 'collect'
      ? '直接填写回复内容，点发送同步给老板…'
      : '可选：补充预计时间、进展或卡点说明…'
    elements.push({
      tag: 'form',
      name: `dispatch_form_${target.id}`,
      elements: [
        {
          tag: 'input',
          name: 'note',
          input_type: 'multiline_text',
          required: dispatch.mode === 'collect',
          max_length: 1000,
          placeholder: plain(placeholder),
          width: 'fill',
        },
        {
          tag: 'button',
          name: `dispatch_reply__${dispatch.id}__${target.id}`,
          text: plain(dispatch.mode === 'collect' ? '发送回复给老板' : '补充说明给老板'),
          type: dispatch.mode === 'collect' ? 'primary' : 'default',
          form_action_type: 'submit',
          value: {
            dispatch_action: 'emp_reply',
            dispatch_id: dispatch.id,
            target_id: target.id,
          },
        },
      ],
    })
  }

  return {
    schema: '2.0',
    config: { update_multi: true, enable_forward: false },
    header: { template, title: plain(headerTitle) },
    body: { elements },
  }
}

export function renderBossDispatchProgressCard(snapshot: DispatchSnapshot) {
  const { dispatch, targets, counts } = snapshot
  const isCompleted = dispatch.status === 'completed'
  const isCancelled = dispatch.status === 'cancelled'
  const hasBlocked = counts.blocked > 0 || counts.failed > 0

  const template = isCancelled ? 'grey'
    : isCompleted ? 'green'
    : hasBlocked ? 'orange'
    : 'indigo'

  const progressNumerator = dispatch.mode === 'ack'
    ? counts.acknowledged + counts.completed
    : dispatch.mode === 'collect'
      ? counts.replied + counts.completed
      : counts.completed
  const progressLabel = dispatch.mode === 'ack' ? '确认进度' : dispatch.mode === 'collect' ? '收集进度' : '完成进度'

  const headerTitle = isCancelled
    ? `⛔ 已停止跟进 · ${dispatch.title}`
    : isCompleted
      ? `✅ 协同已完成 · ${dispatch.title}`
      : `📨 协同${modeLabel(dispatch.mode)} · ${dispatch.title}`

  const lines = [
    ...targets.map(t => statusLine(t, dispatch.mode)),
    '',
    `**${progressLabel}：** ${progressNumerator}/${counts.total}` +
      (counts.blocked ? ` ｜ ⚠️ 卡点 ${counts.blocked}` : '') +
      (counts.failed ? ` ｜ ❌ 发送失败 ${counts.failed}` : ''),
  ]
  const elements: unknown[] = [md(lines.join('\n'))]

  if (!isCompleted && !isCancelled) {
    const actions: unknown[] = []
    if (counts.pending > 0) {
      actions.push({
        tag: 'button',
        text: plain('🔔 提醒未回复'),
        type: 'default',
        value: {
          dispatch_action: 'boss_remind',
          dispatch_id: dispatch.id,
        },
      })
    }
    actions.push({
      tag: 'button',
      text: plain('停止跟进'),
      type: 'danger',
      value: {
        dispatch_action: 'boss_cancel',
        dispatch_id: dispatch.id,
      },
    })
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      horizontal_spacing: 'small',
      columns: actions.map(btn => ({ tag: 'column', width: 'auto', elements: [btn] })),
    })
  }

  return {
    schema: '2.0',
    config: { update_multi: true, enable_forward: false },
    header: { template, title: plain(headerTitle) },
    body: { elements },
  }
}

export function renderAliasConfirmCard(draft: DispatchDraftRecord) {
  const firstAmb = draft.ambiguous[0]
  const resolvedText = draft.resolved.length
    ? `已识别：${draft.resolved.map(r => `${r.query}（${r.displayName}）`).join('、')}\n`
    : ''
  const questionText = firstAmb
    ? `请确认「**${firstAmb.query}**」对应哪位员工（确认一次即永久记住，后续直接派发）：`
    : '请确认协同派发对象：'

  const elements: unknown[] = [
    md(`${resolvedText}${questionText}\n\n**待发送内容：** ${draft.intent.message.slice(0, 200)}`),
  ]

  if (firstAmb) {
    const columns: unknown[] = firstAmb.candidates.slice(0, 4).map((cand, idx) => ({
      tag: 'column',
      width: 'auto',
      elements: [{
        tag: 'button',
        text: plain(`是 ${cand.displayName}${cand.hint ? `（${cand.hint}）` : ''}，记住并发送`),
        type: idx === 0 ? 'primary' : 'default',
        value: {
          dispatch_action: 'alias_confirm',
          draft_id: draft.draftId,
          alias: firstAmb.query,
          employee_open_id: cand.employeeOpenId,
        },
      }],
    }))
    columns.push({
      tag: 'column',
      width: 'auto',
      elements: [{
        tag: 'button',
        text: plain('取消派发'),
        type: 'danger',
        value: {
          dispatch_action: 'alias_cancel',
          draft_id: draft.draftId,
        },
      }],
    })
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      horizontal_spacing: 'small',
      columns,
    })
  }

  return {
    schema: '2.0',
    config: { update_multi: true, enable_forward: false },
    header: { template: 'orange', title: plain(`🤝 请确认联系人 · ${draft.intent.title}`) },
    body: { elements },
  }
}

export function renderEmployeeDisambiguationCard(
  candidates: Array<{ dispatchId: string, targetId: string, title: string, mode: DispatchMode }>,
) {
  const columns = candidates.slice(0, 4).map((c, idx) => ({
    tag: 'column',
    width: 'auto',
    elements: [{
      tag: 'button',
      text: plain(`✅ 确认：${c.title.slice(0, 20)}`),
      type: idx === 0 ? 'primary' : 'default',
      value: {
        dispatch_action: 'emp_ack',
        dispatch_id: c.dispatchId,
        target_id: c.targetId,
      },
    }],
  }))

  return {
    schema: '2.0',
    config: { update_multi: true, enable_forward: false },
    header: { template: 'blue', title: plain('📌 请选择您回复的是哪一项') },
    body: {
      elements: [
        md('您当前有多条待确认的老板通知，请点击对应项完成回执：'),
        { tag: 'column_set', flex_mode: 'none', horizontal_spacing: 'small', columns },
      ],
    },
  }
}
