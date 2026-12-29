import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { promisify } from 'node:util'
import type { AgentProgress, AgentProgressPhase, AgentTurnResult, EngineAdapter, FailureKind } from './types.ts'
import { parseModelList } from './models.ts'
import { childEnv, executable, invoke } from './process.ts'
import type { StdoutLineActivity } from './process.ts'

const UNSAFE_PROGRESS_SNIPPET = /```|https?:\/\/|[A-Za-z]:\\|\\\\|\\\.\\|\/(?:Users|home|etc|var|tmp)\/|(?:sk-[A-Za-z0-9_-]{8,}|cli_[a-f0-9]{8,}|Bearer\s+\S+|APP_SECRET|API_KEY|MCP_SECRET|PASSWORD|\.env\b)|<!doctype|<html|\{"|--[a-z]+|powershell|exec_command/i

export function sanitizeProgressSnippet(raw: string): string | undefined {
  const clean = raw.replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!clean) return undefined
  if (UNSAFE_PROGRESS_SNIPPET.test(clean)) return undefined
  // 保留完整自然中文阶段播报（最多 120 字），绝不硬截半句导致人类看不懂
  return clean.length > 120 ? clean.slice(0, 120) + '…' : clean
}

function describeCommandAction(item: Record<string, unknown>): { verb: string, done: string, phase: AgentProgressPhase } {
  const raw = Array.isArray(item.command)
    ? item.command.map(x => String(x)).join(' ')
    : typeof item.command === 'string'
      ? item.command
      : typeof item.input === 'string'
        ? item.input
        : ''
  const lower = raw.toLowerCase()
  if (/playwright|msedge|chrome|chromium|screenshot|preview\.png|headless/.test(lower)) {
    return { verb: '正在用本机浏览器检查页面效果并截预览图', done: '用本机浏览器检查了页面效果', phase: 'verifying' }
  }
  if (/artifacts|new-item.*directory|mkdir/.test(lower)) {
    return { verb: '正在准备本轮输出目录', done: '准备好本轮输出目录', phase: 'executing' }
  }
  if (/apply_patch|set-content|out-file|writefilesync|index\.html/.test(lower)) {
    return { verb: '正在编写并生成页面文件', done: '编写并生成了页面文件', phase: 'editing' }
  }
  if (/node\s+--test|npm\s+test|pytest|vitest|jest|\btsc\b|check/.test(lower)) {
    return { verb: '正在运行自动检查与测试', done: '完成自动检查与测试', phase: 'verifying' }
  }
  if (/get-command|get-location|get-childitem|get-psdrive|test-path|node\s+-v|python\s+--version|where\b/.test(lower)) {
    return { verb: '正在检查本机运行环境', done: '检查完本机运行环境', phase: 'executing' }
  }
  if (/\bgit\s+/.test(lower)) {
    return { verb: '正在检查项目代码状态', done: '检查完项目代码状态', phase: 'executing' }
  }
  return { verb: '正在运行本机脚本处理内容', done: '完成一步本机脚本处理', phase: 'executing' }
}

function extractSafeFileNames(item: Record<string, unknown>): string[] {
  const rawPaths: string[] = []
  const changes = item.changes
  if (Array.isArray(changes)) {
    for (const c of changes) {
      if (c && typeof c === 'object' && typeof (c as { path?: unknown }).path === 'string') {
        rawPaths.push((c as { path: string }).path)
      }
    }
  } else if (changes && typeof changes === 'object') {
    rawPaths.push(...Object.keys(changes as Record<string, unknown>))
  }
  if (typeof item.path === 'string') rawPaths.push(item.path)
  const names: string[] = []
  for (const p of rawPaths) {
    const base = p.split(/[\\/]/).pop()?.trim() || ''
    if (!base || base.startsWith('.') || base.length > 60) continue
    if (/\.(?:env|key|pem|p12|db|sqlite)$/i.test(base)) continue
    if (/^[A-Za-z0-9._\u4e00-\u9fa5-]+$/.test(base) && !names.includes(base)) {
      names.push(base)
      if (names.length >= 3) break
    }
  }
  return names
}

function classifyCodexFailure(errorText: string): FailureKind {
  if (/需要登录|未登录|unauthorized|401|authentication required|please use \/login|signed\s*out/i.test(errorText)) return 'auth'
  if (/quota|rate.?limit|429|额度|限流|too many requests/i.test(errorText)) return 'quota'
  if (/etimedout|econnrefused|econnreset|enotfound|eai_again|socket|network|502|503|504|unreachable|fetch failed|disconnected|stream closed/i.test(errorText)) return 'network'
  return 'other'
}

export function createCodexProgressTracker(onProgress?: (event: AgentProgress) => void) {
  let sessionId: string | undefined
  let completedSteps = 0
  let inLongTool = false
  let lastStage = '正在理解你的需求并规划方案'
  let latestNote = ''
  let activeAction = ''
  let phase: AgentProgressPhase = 'thinking'
  const completedStepIds = new Set<string>()
  const activeToolIds = new Set<string>()
  const activeToolMeta = new Map<string, { verb: string, done: string, phase: AgentProgressPhase }>()
  const doneHistory: string[] = []
  let lastEmitAt = 0
  let lastReasoningEmitAt = 0

  const pushDone = (label: string) => {
    const clean = label.trim()
    if (!clean) return
    if (doneHistory.at(-1) === clean) return
    doneHistory.push(clean)
    if (doneHistory.length > 6) doneHistory.shift()
  }

  const buildSteps = (): string[] => {
    const recentDone = doneHistory.slice(activeAction ? -3 : -4).map(s => `✓ ${s}`)
    return activeAction ? [...recentDone, `⏳ ${activeAction}…`] : recentDone
  }

  const emit = (nextPhase: AgentProgressPhase, summary: string, force = false) => {
    phase = nextPhase
    lastStage = latestNote || summary
    if (!onProgress) return
    const now = Date.now()
    if (!force && now - lastEmitAt < 200) return
    lastEmitAt = now
    try {
      onProgress({
        phase,
        completedSteps,
        at: now,
        summary,
        note: latestNote || undefined,
        steps: buildSteps(),
      })
    } catch { /* 进度回调异常绝不能中断 CLI 执行 */ }
  }

  return {
    getSessionId: () => sessionId,
    snapshot: (elapsedMs: number, lastActivityAt: number) => ({
      completedSteps,
      lastStage: latestNote || activeAction || doneHistory.at(-1) || lastStage,
      elapsedMs,
      lastActivityAt,
    }),
    onLine(line: string): StdoutLineActivity {
      let event: Record<string, unknown>
      try { event = JSON.parse(line) as Record<string, unknown> } catch { return { activity: false } }
      const type = typeof event?.type === 'string' ? event.type : ''
      if (!type) return { activity: false }
      if (type === 'thread.started') {
        if (typeof event.thread_id === 'string' && event.thread_id) sessionId = event.thread_id
        return { activity: true, inLongTool }
      }
      if (type === 'turn.started') {
        inLongTool = false
        activeToolIds.clear()
        activeToolMeta.clear()
        activeAction = ''
        emit('thinking', '正在理解你的需求并规划方案', true)
        return { activity: true, inLongTool: false }
      }
      if (type === 'turn.completed') {
        inLongTool = false
        activeToolIds.clear()
        activeToolMeta.clear()
        activeAction = ''
        return { activity: true, inLongTool: false }
      }
      // 重复错误或重连提示绝不能用来无限续命空闲计时器
      if (type === 'error' || type === 'turn.failed') {
        return { activity: false, inLongTool }
      }
      if (type === 'item.started' || type === 'item.updated' || type === 'item.completed') {
        const item = event.item as Record<string, unknown> | undefined
        const itemType = typeof item?.type === 'string' ? item.type : ''
        const itemId = typeof item?.id === 'string' ? item.id : ''
        if (!itemType) return { activity: false, inLongTool }

        if (itemType === 'reasoning') {
          const now = Date.now()
          if (now - lastReasoningEmitAt >= 4_000) {
            lastReasoningEmitAt = now
            emit(phase, activeAction || '正在深度思考与规划方案', true)
          }
          return { activity: true, inLongTool }
        }
        if (itemType === 'agent_message') {
          const text = typeof item?.text === 'string' ? item.text : ''
          const isFinal = item?.phase === 'final_answer'
          if (!isFinal && text) {
            const safe = sanitizeProgressSnippet(text)
            if (safe) {
              latestNote = safe
              emit(phase === 'thinking' ? 'executing' : phase, safe, true)
            }
          } else if (isFinal && (type === 'item.started' || type === 'item.updated')) {
            emit('delivering', '正在生成最终回复…')
          }
          return { activity: true, inLongTool }
        }
        if (itemType === 'file_change' || itemType === 'patch' || itemType === 'apply_patch') {
          const files = extractSafeFileNames(item!)
          const fileSuffix = files.length ? `：${files.join('、')}` : ''
          if (type === 'item.completed') {
            if (!itemId || !completedStepIds.has(itemId)) {
              if (itemId) completedStepIds.add(itemId)
              completedSteps++
            }
            activeAction = ''
            const doneLabel = `已生成/更新文件${fileSuffix}`
            pushDone(doneLabel)
            emit('editing', doneLabel, true)
          } else {
            activeAction = `正在编写文件${fileSuffix}`
            emit('editing', activeAction, true)
          }
          return { activity: true, inLongTool }
        }
        if (itemType === 'image_view' || itemType === 'ImageView') {
          if (type === 'item.completed') {
            if (!itemId || !completedStepIds.has(itemId)) {
              if (itemId) completedStepIds.add(itemId)
              completedSteps++
            }
            activeAction = ''
            pushDone('检查并验收了预览截图')
            emit('verifying', '已验收预览截图，准备收尾', true)
          } else {
            activeAction = '正在查看并验收预览截图'
            emit('verifying', activeAction, true)
          }
          return { activity: true, inLongTool }
        }
        if (itemType === 'command_execution' || itemType === 'mcp_tool_call' || itemType === 'custom_tool_call' || itemType === 'web_search') {
          const isTool = itemType === 'command_execution' || itemType === 'mcp_tool_call' || itemType === 'custom_tool_call'
          const desc = itemType === 'mcp_tool_call'
            ? { verb: '正在读写 Kairo 工作区资料', done: '读写完工作区资料', phase: 'executing' as AgentProgressPhase }
            : itemType === 'web_search'
              ? { verb: '正在检索参考资料', done: '检索完参考资料', phase: 'executing' as AgentProgressPhase }
              : describeCommandAction(item!)
          if (type === 'item.started') {
            if (isTool && itemId) {
              activeToolIds.add(itemId)
              activeToolMeta.set(itemId, desc)
            }
            inLongTool = activeToolIds.size > 0 || isTool
            activeAction = desc.verb
            emit(desc.phase, desc.verb, true)
          } else if (type === 'item.completed') {
            const saved = (itemId && activeToolMeta.get(itemId)) || desc
            if (itemId) {
              activeToolIds.delete(itemId)
              activeToolMeta.delete(itemId)
            }
            inLongTool = activeToolIds.size > 0
            if (!itemId || !completedStepIds.has(itemId)) {
              if (itemId) completedStepIds.add(itemId)
              completedSteps++
            }
            activeAction = ''
            pushDone(saved.done)
            emit(saved.phase, saved.done, true)
          }
          return { activity: true, inLongTool }
        }
        if (itemType === 'todo_list') {
          activeAction = '正在整理任务步骤'
          emit('thinking', activeAction)
          return { activity: true, inLongTool }
        }
        return { activity: true, inLongTool }
      }
      return { activity: false, inLongTool }
    },
  }
}

export function parseCodexJsonl(stdout: string, exitCode: number | null, stderr: string): AgentTurnResult {
  const result: AgentTurnResult = { ok: false, text: '' }
  let completed = false
  for (const line of stdout.split(/\r?\n/)) {
    let event
    try { event = JSON.parse(line) } catch { continue }
    switch (event?.type) {
      case 'thread.started':
        result.sessionId = event.thread_id
        break
      case 'turn.started':
        completed = false
        result.text = ''
        break
      case 'item.completed':
        if (event.item?.type === 'agent_message') result.text = event.item.text
        break
      case 'turn.completed':
        completed = true
        delete result.error // 重连过程可能已经报过 error，以本轮最终事件为准
        if (event.usage) result.usage = {
          input: event.usage.input_tokens ?? 0, output: event.usage.output_tokens ?? 0,
          cached: event.usage.cached_input_tokens ?? 0,
        }
        break
      case 'turn.failed':
      case 'error':
        completed = false
        result.error = event.error?.message || event.message || String(event.error ?? 'Codex 执行失败')
        break
    }
  }
  result.ok = completed && exitCode === 0 && !result.error
  if (!result.ok) {
    result.error ||= stderr.trim() || `Codex 未完成，退出码 ${exitCode}`
    result.failureKind = classifyCodexFailure(result.error)
  }
  return result
}

export const codexAdapter: EngineAdapter = {
  async models() {
    const home = process.env.CODEX_HOME || join(homedir(), '.codex')
    return parseModelList(readFileSync(join(home, 'models_cache.json'), 'utf8'), true)
  },
  async check(options) {
    try {
      const { command, prefix } = executable(options.bin || 'codex')
      await promisify(execFile)(command, [...prefix, 'login', 'status'], {
        encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 65536, env: childEnv(false),
      })
      return { ok: true, detail: 'Codex 已登录' }
    } catch { return { ok: false, detail: '请检查 CODEX_BIN 或运行 codex login' } }
  },
  async execute({ request, options, stdinText, timeout, idleTimeoutMs, toolIdleTimeoutMs, maxOutputBytes, sandbox }) {
    const { cwd, effort, resumeSessionId: resume } = request
    const { model, bin } = options
    const mcp = request.scheduleMcp
    const mcpTools = mcp?.enabledTools ?? ['schedule_list', 'schedule_create', 'schedule_update', 'schedule_remove']
    const mcpRequired = mcp?.required !== false
    const config = mcp && 'mcp_servers.kairo={url=' + JSON.stringify(mcp.url) +
      ',bearer_token_env_var="KAIRO_MCP_TOKEN",required=' + (mcpRequired ? 'true' : 'false') +
      ',enabled_tools=' + JSON.stringify(mcpTools) + ',default_tools_approval_mode="approve"}'
    const disableSkills = request.managedSkillPaths?.map(path => '{path='+JSON.stringify(path)+',enabled=false}').join(',')
    const imageArgs = (request.images ?? [])
      .filter(p => typeof p === 'string' && p.trim().length > 0 && existsSync(p))
      .slice(0, 4)
      .map(p => `--image=${p}`)
    const args = ['exec', ...(resume ? ['resume'] : []), '--json', '--skip-git-repo-check',
      ...(request.ephemeral && !resume ? ['--ephemeral'] : []),
      ...(request.chatOnly ? ['-c','features.shell_tool=false','-c','web_search="disabled"'] : []),
      ...(options.useUserConfig && !request.ephemeral && !request.managedSkillPaths ? [] : ['--ignore-user-config']),
      ...(disableSkills ? ['-c','skills.config=['+disableSkills+']'] : []),
      ...(config ? ['-c',config] : []),
      ...imageArgs,
      ...(model ? ['-m', model] : []), ...(effort ? ['-c', `model_reasoning_effort="${effort}"`] : []),
      '-c', `sandbox_mode="${sandbox}"`, '-c', 'approval_policy="never"', ...(resume ? [resume] : []), '-']
    const earlySettle = request.ephemeral && request.chatOnly
      ? (out: string) => parseCodexJsonl(out, 0, '').ok
      : undefined
    const tracker = createCodexProgressTracker(request.onProgress)
    return await invoke(parseCodexJsonl, bin || 'codex', args, cwd, timeout, stdinText, 'default', {
      mcpToken: mcp?.token,
      maxOutputBytes,
      idleTimeoutMs,
      toolIdleTimeoutMs,
      onStdoutLine: line => tracker.onLine(line),
      onTimeoutResult: (_reason, _stdout, _stderr, elapsedMs, lastActivityAt) => ({
        sessionId: tracker.getSessionId() ?? resume ?? undefined,
        progress: tracker.snapshot(elapsedMs, lastActivityAt),
      }),
      earlySettle,
      signal: request.signal,
    })
  },
}
