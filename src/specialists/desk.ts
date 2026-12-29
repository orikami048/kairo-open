import { createHash } from 'node:crypto'
import type { AgentProgressPhase, AgentRunner, AgentTurnRequest, AgentTurnResult, CodexEffort, Engine } from '../codex.ts'
import type { ExtensionHost } from '../extensions/host.ts'
import type { Conversation, Store } from '../store.ts'
import type { SpecialistRegistry } from './registry.ts'
import type { SpecialistDetail, SpecialistTurnAttachment } from './types.ts'

const MAX_CUSTOM_KNOWLEDGE_PROMPT_BYTES = 96 * 1024
const MAX_PENDING_TURNS_PER_CONV = 4

export interface SpecialistEngineConfig {
  model?: string
  effort?: CodexEffort
  cwd?: string
  timeoutMs?: number
}

export interface SpecialistThinkingState {
  active: boolean
  stage: string
  startedAt: number
  phase?: AgentProgressPhase
  completedSteps?: number
  steps?: string[]
  lastActivityAt?: number
}

const PHASE_LABELS: Record<AgentProgressPhase, string> = {
  queued: '前方任务执行中，已进入排队…',
  thinking: '正在深度思考与分析…',
  executing: '正在调用工具或查阅资料…',
  editing: '正在整理或编写文档…',
  verifying: '正在核验结果…',
  delivering: '正在生成最终回复…',
}

export interface SpecialistDeskDeps {
  store: Store
  registry: SpecialistRegistry
  extensions: ExtensionHost
  runner: AgentRunner
  getOwner: () => string
  getAccountId: () => string
  getEngineConfig: (engine: Engine) => SpecialistEngineConfig
  update: (reason: string) => void
  onProgress?: (conversationId: string, thinking: SpecialistThinkingState) => void
}

interface ActiveTurn {
  specialistId: string
  owner: string
  accountId: string
  controller: AbortController
  thinking: SpecialistThinkingState
}

function sha256(parts: readonly string[]): string {
  const h = createHash('sha256')
  for (const part of parts) {
    h.update(part)
    h.update('\0')
  }
  return h.digest('hex')
}

function sessionScopeKey(owner: string, accountId: string, specialistId: string, conversationId: string, engine: Engine): string {
  return `specialist:${owner}:${accountId}:${specialistId}:${conversationId}:${engine}`
}

function buildSpecialistPrompt(detail: SpecialistDetail): string {
  const sections: string[] = [
    `你是老板在 Kairo 内启用的独立专业助手「${detail.name}」。`,
    '【工作身份与方法论】',
    detail.role,
    '',
    '【执行与输出流程】',
    detail.workflow,
  ]
  if (detail.customRules.trim()) {
    sections.push('', '【老板补充规则】', detail.customRules.trim())
  }
  sections.push(
    '',
    '【隔离与诚实铁律】',
    '1. 本会话处于严格隔离的专业助手空间：仅依据下方 <CONTEXT_DATA_JSON> 中的本助手知识包（knowledgePack）、本轮上传附件（attachedFiles/images）与当前会话消息（recentMessages）回答，严禁猜测或假称读取了通用参谋台、其他业务线或未提供的文件。',
    '2. 绝不编造未核实的法规文号、税率、司法解释或地方补贴政策；无法确认的最新口径必须显式标注「待结合官方原文/当地主管机关复核」。',
    '3. 当公司画像缺失关键前提（如所在城市、行业、纳税人身份、交易对手角色等）时，先给审慎框架，再提出 2~3 个最关键的确认问题，帮助老板迅速补齐。',
    '4. 回复使用清晰的 Markdown 结构（结论先行、风险分级、可直接落地的修改措辞/算账清单或下一步动作），不要输出任何内部系统标签或 boss-card 代码块。',
    `5. 边界提醒：${detail.disclaimer}`,
  )
  return sections.join('\n')
}

export class SpecialistDeskManager {
  private readonly deps: SpecialistDeskDeps
  private readonly active = new Map<string, ActiveTurn>()
  private readonly queues = new Map<string, Promise<void>>()
  private readonly pendingCounts = new Map<string, number>()
  private closed = false

  constructor(deps: SpecialistDeskDeps) {
    this.deps = deps
  }

  getThinkingState(conversationId: string): SpecialistThinkingState | null {
    const turn = this.active.get(conversationId)
    return turn ? { ...turn.thinking } : null
  }

  cancelConversation(conversationId: string): void {
    const turn = this.active.get(conversationId)
    if (turn) {
      turn.controller.abort()
      this.active.delete(conversationId)
      this.deps.update('specialists')
    }
  }

  clearConversationSession(owner: string, accountId: string, specialistId: string, conversationId: string, engine: Engine): void {
    this.deps.store.clearSession(sessionScopeKey(owner, accountId, specialistId, conversationId, engine))
  }

  cancelSpecialist(specialistId?: string): void {
    for (const [convId, turn] of this.active.entries()) {
      if (!specialistId || turn.specialistId === specialistId) {
        turn.controller.abort()
        this.active.delete(convId)
      }
    }
    this.deps.update('specialists')
  }

  cancelAll(close = false): void {
    if (close) this.closed = true
    for (const turn of this.active.values()) {
      turn.controller.abort()
    }
    this.active.clear()
  }

  async waitForIdle(): Promise<void> {
    await Promise.allSettled([...this.queues.values()])
  }

  private compositeFingerprint(owner: string, detail: SpecialistDetail, engine: Engine): string {
    const mcpFp = this.deps.extensions.scopedMcpFingerprint(owner, detail.optionalMcpIds)
    return sha256([detail.fingerprint, mcpFp, engine]).slice(0, 32)
  }

  sendMessage(
    conversation: Conversation,
    text: string,
    attachments: readonly SpecialistTurnAttachment[] = [],
  ): { queued: true, conversationId: string } {
    const specialistId = conversation.specialistId
    if (!specialistId) throw new Error('非专业助手会话')
    const owner = this.deps.getOwner()
    const accountId = this.deps.getAccountId()
    const detail = this.deps.registry.detail(owner, accountId, specialistId, 0)
    if (!detail.enabled) throw new Error(`请先启用「${detail.name}」后再发起对话`)

    const queuedCount = this.pendingCounts.get(conversation.id) ?? 0
    if (queuedCount >= MAX_PENDING_TURNS_PER_CONV) {
      throw new Error('当前对话有过多待处理消息，请等待当前分析完成后再发送')
    }

    const displayText = attachments.length
      ? `📎 附件：${attachments.map(a => a.name).join('、')}\n\n${text}`
      : text
    const bossMsg = this.deps.store.addChatMessage(
      { channel: 'web', sender: 'boss', text: displayText },
      owner,
      conversation.id,
    )
    this.deps.update('specialists')

    this.pendingCounts.set(conversation.id, queuedCount + 1)
    const prev = this.queues.get(conversation.id) ?? Promise.resolve()
    const job = prev.then(() => this.runTurn(owner, accountId, specialistId, conversation, bossMsg.id, text, attachments))
      .catch(() => {})
      .finally(() => {
        const left = (this.pendingCounts.get(conversation.id) ?? 1) - 1
        if (left <= 0) this.pendingCounts.delete(conversation.id)
        else this.pendingCounts.set(conversation.id, left)
        if (this.queues.get(conversation.id) === job) {
          this.queues.delete(conversation.id)
        }
      })
    this.queues.set(conversation.id, job)
    return { queued: true, conversationId: conversation.id }
  }

  private async runTurn(
    owner: string,
    accountId: string,
    specialistId: string,
    conversation: Conversation,
    currentBossMsgId: string,
    text: string,
    attachments: readonly SpecialistTurnAttachment[] = [],
  ): Promise<void> {
    if (this.closed || this.deps.getOwner() !== owner || this.deps.getAccountId() !== accountId) return
    if (!this.deps.store.conversation(owner, conversation.id)) return
    let detail: SpecialistDetail
    try {
      detail = this.deps.registry.detail(owner, accountId, specialistId, 0)
    } catch {
      return
    }
    if (!detail.enabled) return

    const controller = new AbortController()
    const startedAt = Date.now()
    const turn: ActiveTurn = {
      specialistId,
      owner,
      accountId,
      controller,
      thinking: { active: true, stage: `正在调用 ${detail.shortName} 分析…`, startedAt, phase: 'thinking', lastActivityAt: startedAt },
    }
    this.active.set(conversation.id, turn)
    this.deps.update('specialists')

    try {
      const engine = conversation.engine
      const scopeKey = sessionScopeKey(owner, accountId, specialistId, conversation.id, engine)
      const fpMetaKey = `spec-fp:${conversation.id}`
      const currentFp = this.compositeFingerprint(owner, detail, engine)
      const prevFp = this.deps.store.getMeta(fpMetaKey)
      let resumeSessionId: string | undefined
      if (prevFp === currentFp) {
        resumeSessionId = this.deps.store.session(scopeKey)
      } else {
        this.deps.store.clearSession(scopeKey)
      }

      const allMsgs = this.deps.store.listChatMessages(40, owner, conversation.id)
      const selfIdx = allMsgs.findIndex(m => m.id === currentBossMsgId)
      const priorMsgs = selfIdx >= 0 ? allMsgs.slice(0, selfIdx) : allMsgs
      const history = priorMsgs
        .filter(m => m.sender !== 'system')
        .slice(-16)
        .map(m => ({
          role: m.sender === 'boss' ? 'boss' : 'specialist',
          text: m.text.slice(0, 4000),
          at: m.createdAt,
        }))

      const knowledgePack: Array<{ file: string, title: string, builtin: boolean, content: string }> = []
      let customBytes = 0
      let omittedCustomDocs = 0
      for (const doc of detail.knowledge) {
        if (!doc.content.trim()) continue
        if (doc.builtin) {
          knowledgePack.push({ file: doc.name, title: doc.title, builtin: true, content: doc.content })
        } else if (customBytes + doc.bytes <= MAX_CUSTOM_KNOWLEDGE_PROMPT_BYTES) {
          customBytes += doc.bytes
          knowledgePack.push({ file: doc.name, title: doc.title, builtin: false, content: doc.content })
        } else {
          omittedCustomDocs++
        }
      }

      const attachedFiles = attachments
        .filter((a): a is Extract<SpecialistTurnAttachment, { kind: 'text' }> => a.kind === 'text')
        .map(a => ({ name: a.name, content: a.text, ...(a.truncated ? { truncated: true } : {}) }))
      const attachedImages = attachments
        .filter((a): a is Extract<SpecialistTurnAttachment, { kind: 'image' }> => a.kind === 'image')
        .map(a => a.localPath)

      const engineCfg = this.deps.getEngineConfig(engine)
      const req: AgentTurnRequest = {
        prompt: buildSpecialistPrompt(detail),
        contextData: {
          specialist: {
            id: detail.id,
            name: detail.name,
            badge: detail.badge,
            status: detail.status,
            disclaimer: detail.disclaimer,
          },
          knowledgePack,
          ...(omittedCustomDocs > 0 ? { omittedCustomDocs } : {}),
          ...(knowledgePack.length === 0
            ? { knowledgeEmptyHint: '老板尚未建档。回答具体问题时可先给稳妥通用框架，并提醒老板可在「知识包与配置」补齐公司画像或上传合同模板。' }
            : {}),
          ...(attachedFiles.length ? { attachedFiles } : {}),
          recentMessages: history,
          question: text,
        },
        ...(attachedImages.length ? { images: attachedImages } : {}),
        access: 'read',
        cwd: engineCfg.cwd || this.deps.store.baseDir,
        engine,
        ...(resumeSessionId ? { resumeSessionId } : {}),
        ...(engine === 'default' && engineCfg.effort ? { effort: engineCfg.effort } : {}),
        ...(engineCfg.timeoutMs ? { timeoutMs: engineCfg.timeoutMs } : {}),
        signal: controller.signal,
        bossChannel: 'web',
        onProgress: progress => {
          if (controller.signal.aborted) return
          const now = Date.now()
          const label = progress.note?.trim() || progress.summary?.trim() || PHASE_LABELS[progress.phase] || '正在分析…'
          turn.thinking.stage = label.slice(0, 80)
          turn.thinking.phase = progress.phase
          turn.thinking.completedSteps = progress.completedSteps
          turn.thinking.lastActivityAt = progress.at || now
          if (progress.steps?.length) turn.thinking.steps = [...progress.steps]
          if (this.deps.onProgress) this.deps.onProgress(conversation.id, { ...turn.thinking, ...(turn.thinking.steps ? { steps: [...turn.thinking.steps] } : {}) })
          else this.deps.update('specialists')
        },
      }

      let result: AgentTurnResult
      if (detail.optionalMcpIds.length > 0) {
        const convLabel = `${detail.shortName} · ${conversation.title || '新会话'}`
        const initialExternalTexts = [
          ...attachedFiles.map(f => f.content),
          ...knowledgePack.filter(k => !k.builtin).map(k => k.content),
        ]
        result = await this.deps.extensions.runScoped(owner, convLabel, detail.optionalMcpIds, req, this.deps.runner, {
          getAllowedMcpIds: () => {
            try {
              const cfg = this.deps.registry.readConfig(owner, accountId, specialistId)
              return cfg.enabled ? cfg.optionalMcpIds : []
            } catch {
              return []
            }
          },
          initialExternalTexts,
        })
      } else {
        result = await this.deps.runner.run({ ...req, skipExtensions: true })
      }

      if (this.closed || controller.signal.aborted || this.deps.getOwner() !== owner || this.deps.getAccountId() !== accountId) {
        return
      }
      // 再次核验专业助手在执行期间是否已被停用、或会话已被删除
      const latest = this.deps.registry.detail(owner, accountId, specialistId, 0)
      if (!latest.enabled || !this.deps.store.conversation(owner, conversation.id)) return

      if (result.ok && result.text.trim()) {
        if (result.sessionId && this.compositeFingerprint(owner, latest, engine) === currentFp) {
          this.deps.store.rememberSession(scopeKey, result.sessionId)
          this.deps.store.setMeta(fpMetaKey, currentFp)
        }
        this.deps.store.addChatMessage(
          { channel: 'web', sender: 'assistant', text: result.text.trim() },
          owner,
          conversation.id,
        )
      } else {
        const errMsg = result.error?.trim() || '当前引擎未能生成有效回复，请稍后重试或切换其他引擎。'
        this.deps.store.addChatMessage(
          { channel: 'web', sender: 'system', text: `未能完成分析：${errMsg}` },
          owner,
          conversation.id,
        )
      }
    } catch (err) {
      if (!this.closed && !controller.signal.aborted && this.deps.getOwner() === owner) {
        const msg = err instanceof Error ? err.message : '未知执行异常'
        this.deps.store.addChatMessage(
          { channel: 'web', sender: 'system', text: `执行异常：${msg}` },
          owner,
          conversation.id,
        )
      }
    } finally {
      if (this.active.get(conversation.id) === turn) {
        this.active.delete(conversation.id)
      }
      this.deps.update('specialists')
    }
  }
}
