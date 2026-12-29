import { basename, extname } from 'node:path'
import { ENGINES } from '../../codex.ts'
import {
  DocExtractError,
  MAX_SPECIALIST_UPLOAD_BYTES,
  parseSpecialistAttachmentBase64,
  sanitizeUploadFileName,
} from '../../specialists/doc-extract.ts'
import { isValidAnyKnowledgeFileName } from '../../specialists/registry.ts'
import { MAX_CUSTOM_KNOWLEDGE_BYTES, type SpecialistTurnAttachment } from '../../specialists/types.ts'
import { HttpError, check, nonempty, oneOf } from '../http.ts'
import type { ApiRequest, RouteContext } from '../route-context.ts'

const MAX_CHAT_ATTACHMENTS_PER_TURN = 3
const MAX_CHAT_ATTACHMENTS_TOTAL_BYTES = 8 * 1024 * 1024
const MAX_CHAT_EXTRACT_CHARS = 24_000
const MAX_CHAT_TOTAL_EXTRACT_CHARS = 48_000
const MAX_CHAT_TEXT_CHARS = 64_000

function accountIdOf(ctx: RouteContext): string {
  return ctx.config.appId || 'local'
}

function asHttpError(err: unknown): HttpError {
  if (err instanceof HttpError) return err
  if (err instanceof DocExtractError) return new HttpError(400, err.message)
  return new HttpError(400, err instanceof Error ? err.message : '专业助手参数错误')
}

function sliceUtf16Safe(str: string, maxLen: number): string {
  if (str.length <= maxLen) return str
  let end = Math.max(0, maxLen)
  if (end > 0) {
    const code = str.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end--
  }
  return str.slice(0, end)
}

function fitUtf8ByteCap(text: string, maxBytes: number): { content: string, truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { content: text, truncated: false }
  const notice = '\n\n> 注：原文件较长，已自动截取核心前段存入知识包，你可以按需精简保留关键条款。\n'
  const budget = Math.max(256, maxBytes - Buffer.byteLength(notice, 'utf8'))
  let out = text
  while (Buffer.byteLength(out, 'utf8') > budget) {
    const ratio = budget / Buffer.byteLength(out, 'utf8')
    const nextLen = Math.max(1, Math.min(out.length - 1, Math.floor(out.length * ratio)))
    out = sliceUtf16Safe(out, nextLen)
  }
  return { content: out.trimEnd() + notice, truncated: true }
}

function parseTurnAttachments(
  ctx: RouteContext,
  accountId: string,
  specialistId: string,
  engine: string,
  rawAttachments: unknown,
): SpecialistTurnAttachment[] {
  if (rawAttachments === undefined || rawAttachments === null) return []
  check(Array.isArray(rawAttachments), '附件列表格式无效')
  check(rawAttachments.length <= MAX_CHAT_ATTACHMENTS_PER_TURN, `单次最多附加 ${MAX_CHAT_ATTACHMENTS_PER_TURN} 个文件`)

  // 先在内存中完整解析与校验全部附件，全部通过后再将图片落盘，避免中途失败留下孤立文件
  const parsedList = []
  let totalRawBytes = 0
  let totalTextChars = 0
  for (const item of rawAttachments) {
    check(item && typeof item === 'object' && !Array.isArray(item), '附件项格式无效')
    const rec = item as Record<string, unknown>
    const name = typeof rec.name === 'string' ? rec.name.trim() : ''
    const contentBase64 = typeof rec.contentBase64 === 'string' ? rec.contentBase64 : ''
    check(name && contentBase64, '附件缺少文件名或内容')
    const parsed = parseSpecialistAttachmentBase64(
      { name, contentBase64 },
      { allowImages: true, maxChars: MAX_CHAT_EXTRACT_CHARS, maxBytes: MAX_SPECIALIST_UPLOAD_BYTES },
    )
    totalRawBytes += parsed.originalBytes
    check(totalRawBytes <= MAX_CHAT_ATTACHMENTS_TOTAL_BYTES, '单次附件总大小不能超过 8 MB')
    if (parsed.kind === 'image' && engine !== 'default') {
      throw new HttpError(400, '图片/截图审阅目前仅支持 Codex 引擎，请切换到 Codex 或发送 Word/文本文件')
    }
    if (parsed.kind === 'text') {
      const remainingChars = MAX_CHAT_TOTAL_EXTRACT_CHARS - totalTextChars
      if (remainingChars <= 0) {
        throw new HttpError(400, '单次附加文档总字数过多，请拆分分批发送')
      }
      if (parsed.text.length > remainingChars) {
        parsed.text = sliceUtf16Safe(parsed.text, remainingChars) + '\n…（多文档总字数超上限，已截断后段）'
        parsed.truncated = true
      }
      totalTextChars += parsed.text.length
    }
    parsedList.push(parsed)
  }

  const resolved: SpecialistTurnAttachment[] = []
  for (const parsed of parsedList) {
    if (parsed.kind === 'image') {
      const localPath = ctx.specialists.saveChatImageAttachment(ctx.owner, accountId, specialistId, parsed.buffer, parsed.ext)
      resolved.push({ kind: 'image', name: parsed.fileName, localPath })
    } else {
      resolved.push({ kind: 'text', name: parsed.fileName, text: parsed.text, truncated: parsed.truncated })
    }
  }
  return resolved
}

function defaultAttachmentPrompt(specialistId: string): string {
  if (specialistId === 'cn-finance') {
    return '请审阅这份财税/账目资料，核对核心金额、税率与毛利口径，标出潜在红线并给出可执行建议。'
  }
  return '请审阅这份合同/文档，按风险等级列出高危红线、可直接替换的修改条款与下一步沟通建议。'
}

export async function specialistsRoutes(ctx: RouteContext, req: ApiRequest) {
  const { method, path, body } = req
  const { store, owner, specialists, specialistDesk, specialistOnboarding, getOfficeCliStatus, extensions, update } = ctx
  const accountId = accountIdOf(ctx)

  if (method === 'GET' && path === '/api/specialists') {
    return {
      specialists: specialists.list(owner, accountId, id => store.countSpecialistConversations(owner, id, accountId)),
    }
  }

  // GET /api/specialists/:id
  const detailMatch = path.match(/^\/api\/specialists\/([^/]+)$/)
  if (detailMatch && method === 'GET') {
    const id = detailMatch[1]
    if (!specialists.has(id)) throw new HttpError(404, '专业助手不存在')
    const conversations = store.specialistConversations(owner, id, accountId)
    const availableMcps = extensions.catalog.listAvailableSpecialistMcps(owner)
    const officeStatus = await getOfficeCliStatus().catch(() => ({
      available: false,
      source: 'missing',
      installHint: '未能检测本机 OfficeCLI 状态，可手动下载 officecli-win-x64.exe 放入 bin/ 目录。',
    }))
    return {
      specialist: specialists.detail(owner, accountId, id, conversations.length),
      grill: specialistOnboarding.getGrill(owner, accountId, id),
      learning: specialistOnboarding.getLearning(owner, accountId, id),
      officeStatus,
      conversations,
      availableMcps,
    }
  }

  // GET /api/specialists/:id/office-status
  const officeMatch = path.match(/^\/api\/specialists\/([^/]+)\/office-status$/)
  if (officeMatch && method === 'GET') {
    const id = officeMatch[1]
    if (!specialists.has(id)) throw new HttpError(404, '专业助手不存在')
    return { ok: true, officeStatus: await getOfficeCliStatus() }
  }

  // POST /api/specialists/:id/grill/start|answer|cancel
  const grillMatch = path.match(/^\/api\/specialists\/([^/]+)\/grill\/(start|answer|cancel)$/)
  if (grillMatch && method === 'POST') {
    const [, id, action] = grillMatch
    if (!specialists.has(id)) throw new HttpError(404, '专业助手不存在')
    try {
      if (action === 'start') {
        const grill = specialistOnboarding.startGrill(owner, accountId, id)
        return { ok: true, grill }
      }
      if (action === 'cancel') {
        specialistOnboarding.cancelGrill(owner, accountId, id)
        return { ok: true }
      }
      const { session, completed } = specialistOnboarding.answerGrill(owner, accountId, id, {
        answer: typeof body.answer === 'string' ? body.answer : undefined,
        skip: body.skip === true,
        finishEarly: body.finishEarly === true,
      })
      return {
        ok: true,
        grill: completed ? null : session,
        completed,
        specialist: specialists.detail(owner, accountId, id, store.countSpecialistConversations(owner, id, accountId)),
      }
    } catch (err) {
      throw asHttpError(err)
    }
  }

  // POST /api/specialists/:id/learn  &  POST /api/specialists/:id/learn/cancel
  const learnMatch = path.match(/^\/api\/specialists\/([^/]+)\/learn(\/cancel)?$/)
  if (learnMatch && method === 'POST') {
    const [, id, cancelSuffix] = learnMatch
    if (!specialists.has(id)) throw new HttpError(404, '专业助手不存在')
    try {
      if (cancelSuffix === '/cancel') {
        const cancelled = specialistOnboarding.cancelLearning(owner, accountId, id)
        return { ok: true, cancelled }
      }
      const engine = body.engine !== undefined ? oneOf(body.engine, ENGINES) : undefined
      const offlineOnly = body.offlineOnly === true
      const learning = specialistOnboarding.startLearning(owner, accountId, id, { engine, offlineOnly })
      return { ok: true, learning }
    } catch (err) {
      throw asHttpError(err)
    }
  }

  // PATCH /api/specialists/:id/config
  const configMatch = path.match(/^\/api\/specialists\/([^/]+)\/config$/)
  if (configMatch && method === 'PATCH') {
    const id = configMatch[1]
    if (!specialists.has(id)) throw new HttpError(404, '专业助手不存在')

    const patch: Parameters<typeof specialists.updateConfig>[3] = {}
    if ('enabled' in body) {
      check(typeof body.enabled === 'boolean', 'enabled 必须为布尔值')
      patch.enabled = body.enabled
    }
    if ('pinned' in body) {
      check(typeof body.pinned === 'boolean', 'pinned 必须为布尔值')
      patch.pinned = body.pinned
    }
    if ('engine' in body) {
      patch.engine = oneOf(body.engine, ENGINES)
    }
    if ('optionalMcpIds' in body) {
      check(Array.isArray(body.optionalMcpIds) && body.optionalMcpIds.length <= 16, '工具绑定列表格式无效')
      const validIds = new Set(extensions.catalog.listAvailableSpecialistMcps(owner).map(e => e.id))
      const list = body.optionalMcpIds as unknown[]
      const clean: string[] = []
      for (const item of list) {
        check(typeof item === 'string' && validIds.has(item), '包含不存在或未加载的 MCP 工具，请刷新后重试')
        clean.push(item as string)
      }
      patch.optionalMcpIds = clean
    }
    if ('starterPrompts' in body) {
      check(Array.isArray(body.starterPrompts) && body.starterPrompts.length >= 1 && body.starterPrompts.length <= 8, '快捷提问需为 1 至 8 条')
      const clean: string[] = []
      for (const item of body.starterPrompts as unknown[]) {
        check(typeof item === 'string' && item.trim().length > 0 && item.trim().length <= 200, '每条快捷提问需为 1 至 200 字')
        clean.push((item as string).trim())
      }
      patch.starterPrompts = clean
    }
    if ('customRules' in body) {
      check(typeof body.customRules === 'string', '补充规则必须为文本')
      patch.customRules = body.customRules
    }

    const prevMcps = new Set(specialists.readConfig(owner, accountId, id).optionalMcpIds)
    let updated: ReturnType<typeof specialists.updateConfig>
    try {
      updated = specialists.updateConfig(owner, accountId, id, patch)
    } catch (err) {
      throw asHttpError(err)
    }
    const nextMcps = new Set(updated.config.optionalMcpIds)
    const mcpRevoked = [...prevMcps].some(mid => !nextMcps.has(mid))
    if (updated.disabledNow) {
      specialistDesk.cancelSpecialist(id)
      specialistOnboarding.cancelLearning(owner, accountId, id)
    } else if (mcpRevoked) {
      specialistDesk.cancelSpecialist(id)
    }
    update('specialists')
    return {
      ok: true,
      config: updated.config,
      specialist: specialists.detail(owner, accountId, id, store.countSpecialistConversations(owner, id, accountId)),
    }
  }

  // POST /api/specialists/:id/profile
  const profileMatch = path.match(/^\/api\/specialists\/([^/]+)\/profile$/)
  if (profileMatch && method === 'POST') {
    const id = profileMatch[1]
    if (!specialists.has(id)) throw new HttpError(404, '专业助手不存在')
    check(body.answers && typeof body.answers === 'object' && !Array.isArray(body.answers), '请提供有效的建档字段')
    const rawAnswers = body.answers as Record<string, unknown>
    const answers: Record<string, string> = {}
    for (const [k, v] of Object.entries(rawAnswers)) {
      if (typeof v === 'string') answers[k] = v
    }
    const localDocsPath = typeof body.localDocsPath === 'string' ? body.localDocsPath : undefined
    try {
      specialistOnboarding.cancelLearning(owner, accountId, id)
      specialists.saveQuickProfile(owner, accountId, id, answers, localDocsPath)
    } catch (err) {
      throw asHttpError(err)
    }
    update('specialists')
    return {
      ok: true,
      specialist: specialists.detail(owner, accountId, id, store.countSpecialistConversations(owner, id, accountId)),
    }
  }

  // POST /api/specialists/:id/knowledge/create
  const createDocMatch = path.match(/^\/api\/specialists\/([^/]+)\/knowledge\/create$/)
  if (createDocMatch && method === 'POST') {
    const id = createDocMatch[1]
    if (!specialists.has(id)) throw new HttpError(404, '专业助手不存在')
    const title = nonempty(body.title)
    const content = typeof body.content === 'string' ? body.content : undefined
    let doc
    try {
      doc = specialists.createCustomKnowledgeDoc(owner, accountId, id, title, content)
    } catch (err) {
      throw asHttpError(err)
    }
    update('specialists')
    return {
      ok: true,
      doc,
      specialist: specialists.detail(owner, accountId, id, store.countSpecialistConversations(owner, id, accountId)),
    }
  }

  // POST /api/specialists/:id/knowledge/upload
  const uploadDocMatch = path.match(/^\/api\/specialists\/([^/]+)\/knowledge\/upload$/)
  if (uploadDocMatch && method === 'POST') {
    const id = uploadDocMatch[1]
    if (!specialists.has(id)) throw new HttpError(404, '专业助手不存在')
    const rawName = nonempty(body.fileName)
    const contentBase64 = nonempty(body.contentBase64)
    let doc
    let truncated = false
    try {
      const parsed = parseSpecialistAttachmentBase64(
        { name: rawName, contentBase64 },
        { allowImages: false, maxChars: 60_000, maxBytes: MAX_SPECIALIST_UPLOAD_BYTES },
      )
      if (parsed.kind !== 'text') throw new HttpError(400, '知识包仅支持文本文档（.docx / .xlsx / .md / .txt / .csv / .json）')
      const cleanFile = sanitizeUploadFileName(rawName)
      const stem = basename(cleanFile, extname(cleanFile)).trim() || '上传文档'
      const header = `# ${stem}\n\n> 来源文件：${cleanFile} · 导入日期：${new Date().toISOString().slice(0, 10)}\n\n`
      const fitted = fitUtf8ByteCap(header + parsed.text, MAX_CUSTOM_KNOWLEDGE_BYTES - 128)
      truncated = parsed.truncated || fitted.truncated
      doc = specialists.createCustomKnowledgeDoc(owner, accountId, id, stem, fitted.content, { autoRename: true })
    } catch (err) {
      throw asHttpError(err)
    }
    update('specialists')
    return {
      ok: true,
      doc,
      truncated,
      specialist: specialists.detail(owner, accountId, id, store.countSpecialistConversations(owner, id, accountId)),
    }
  }

  // POST /api/specialists/:id/knowledge/reset
  const resetDocMatch = path.match(/^\/api\/specialists\/([^/]+)\/knowledge\/reset$/)
  if (resetDocMatch && method === 'POST') {
    const id = resetDocMatch[1]
    if (!specialists.has(id)) throw new HttpError(404, '专业助手不存在')
    specialistDesk.cancelSpecialist(id)
    specialistOnboarding.cancelGrill(owner, accountId, id)
    specialistOnboarding.cancelLearning(owner, accountId, id)
    try {
      specialists.resetKnowledgePack(owner, accountId, id)
    } catch (err) {
      throw asHttpError(err)
    }
    update('specialists')
    return {
      ok: true,
      specialist: specialists.detail(owner, accountId, id, store.countSpecialistConversations(owner, id, accountId)),
    }
  }

  // PUT / DELETE /api/specialists/:id/knowledge/:file
  const docMatch = path.match(/^\/api\/specialists\/([^/]+)\/knowledge\/([^/]+)$/)
  if (docMatch && (method === 'PUT' || method === 'DELETE')) {
    const [, id, file] = docMatch
    if (!specialists.has(id)) throw new HttpError(404, '专业助手不存在')
    check(isValidAnyKnowledgeFileName(file), '不支持的知识包文件名')
    if (method === 'DELETE') {
      let removed
      try {
        specialistOnboarding.cancelLearning(owner, accountId, id)
        removed = specialists.deleteKnowledgeDoc(owner, accountId, id, file)
      } catch (err) {
        throw asHttpError(err)
      }
      update('specialists')
      return {
        ok: true,
        ...removed,
        specialist: specialists.detail(owner, accountId, id, store.countSpecialistConversations(owner, id, accountId)),
      }
    }
    check(typeof body.content === 'string', '知识内容必须为文本')
    let doc
    try {
      specialistOnboarding.cancelLearning(owner, accountId, id)
      doc = specialists.writeKnowledgeDoc(owner, accountId, id, file, body.content)
    } catch (err) {
      throw asHttpError(err)
    }
    update('specialists')
    return {
      ok: true,
      doc,
      specialist: specialists.detail(owner, accountId, id, store.countSpecialistConversations(owner, id, accountId)),
    }
  }

  // POST /api/specialists/:id/conversations
  const newConvMatch = path.match(/^\/api\/specialists\/([^/]+)\/conversations$/)
  if (newConvMatch && method === 'POST') {
    const id = newConvMatch[1]
    if (!specialists.has(id)) throw new HttpError(404, '专业助手不存在')
    const detail = specialists.detail(owner, accountId, id, 0)
    check(detail.enabled, `请先启用「${detail.name}」后再开始对话`)
    const engine = body.engine !== undefined ? oneOf(body.engine, ENGINES) : detail.engine
    const rawText = typeof body.text === 'string' ? body.text.trim() : ''
    check(rawText.length <= MAX_CHAT_TEXT_CHARS, `单条消息不能超过 ${MAX_CHAT_TEXT_CHARS} 字`)
    let attachments: SpecialistTurnAttachment[]
    try {
      attachments = parseTurnAttachments(ctx, accountId, id, engine, body.attachments)
    } catch (err) {
      throw asHttpError(err)
    }
    check(rawText.length > 0 || attachments.length > 0, '请输入问题或添加附件文档')
    const text = rawText || defaultAttachmentPrompt(id)
    const titleSeed = rawText || `审阅：${attachments[0]?.name || '附件文档'}`
    const conversation = store.createConversation(owner, engine, titleSeed, id, accountId)
    try {
      specialistDesk.sendMessage(conversation, text, attachments)
    } catch (err) {
      throw asHttpError(err)
    }
    return {
      ok: true,
      id: conversation.id,
      engine: conversation.engine,
      title: conversation.title,
      specialistId: id,
    }
  }

  // GET / DELETE /api/specialists/:id/conversations/:convId  &  POST .../chat
  const convMatch = path.match(/^\/api\/specialists\/([^/]+)\/conversations\/([^/]+)(\/chat)?$/)
  if (convMatch) {
    const [, id, convId, chatSuffix] = convMatch
    if (!specialists.has(id)) throw new HttpError(404, '专业助手不存在')
    const current = store.conversation(owner, convId)
    if (!current || current.specialistId !== id || (current.accountId ?? '') !== accountId) {
      throw new HttpError(404, '会话不存在')
    }
    if (method === 'GET' && !chatSuffix) {
      return {
        ...current,
        messages: store.listChatMessages(80, owner, current.id),
        thinking: specialistDesk.getThinkingState(current.id),
      }
    }
    if (method === 'DELETE' && !chatSuffix) {
      specialistDesk.cancelConversation(current.id)
      specialistDesk.clearConversationSession(owner, accountId, id, current.id, current.engine)
      const deleted = store.deleteSpecialistConversation(owner, id, current.id, accountId)
      update('specialists')
      return {
        ok: true,
        deleted,
        specialist: specialists.detail(owner, accountId, id, store.countSpecialistConversations(owner, id, accountId)),
      }
    }
    if (method === 'POST' && chatSuffix === '/chat') {
      const detail = specialists.detail(owner, accountId, id, 0)
      check(detail.enabled, `请先启用「${detail.name}」后再继续对话`)
      check(!('engine' in body), '已有会话不能更换引擎，请新建对话')
      const rawText = typeof body.text === 'string' ? body.text.trim() : ''
      check(rawText.length <= MAX_CHAT_TEXT_CHARS, `单条消息不能超过 ${MAX_CHAT_TEXT_CHARS} 字`)
      let attachments: SpecialistTurnAttachment[]
      try {
        attachments = parseTurnAttachments(ctx, accountId, id, current.engine, body.attachments)
      } catch (err) {
        throw asHttpError(err)
      }
      check(rawText.length > 0 || attachments.length > 0, '请输入问题或添加附件文档')
      const text = rawText || defaultAttachmentPrompt(id)
      try {
        specialistDesk.sendMessage(current, text, attachments)
      } catch (err) {
        throw asHttpError(err)
      }
      return {
        ok: true,
        id: current.id,
        engine: current.engine,
        specialistId: id,
      }
    }
  }

  throw new HttpError(404, '接口不存在')
}
