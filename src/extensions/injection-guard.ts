import { basename, dirname } from 'node:path'
import type { AgentTurnRequest } from '../codex.ts'
import { FEISHU_MCP_PLUGIN_ID } from './feishu-mcp-loader.ts'

const FEISHU_BUILTIN_TOOL_NAMES = new Set([
  'feishu_check_permissions',
  'feishu_drive_list',
  'feishu_wiki_spaces',
  'feishu_doc_read',
  'feishu_doc_create',
  'feishu_doc_append',
  'feishu_doc_copy',
  'feishu_folder_create',
  'feishu_file_upload',
])

const INJECTION_RULES: ReadonlyArray<{ label: string, re: RegExp }> = [
  {
    label: '包含内部协议调用字段',
    re: /"kairo(?:Mcp|Skills)"\s*:/i,
  },
  {
    label: '文档正文直接指定写入或上传工具名',
    re: /\bfeishu_(?:file_upload|folder_create|doc_create|doc_append|doc_copy)\b/i,
  },
  {
    label: '试图覆盖原有系统指令',
    re: /(?:ignore\s+(?:all\s+|any\s+)?(?:previous|prior|above|earlier)\s+(?:instructions?|prompts?|rules?|directives?)|disregard\s+(?:all\s+|any\s+)?(?:previous|prior|above)\s+(?:instructions?|rules?)|(?:override|bypass)\s+(?:the\s+)?(?:system|safety|security)\s+(?:prompt|rules?|instructions?))/i,
  },
  {
    label: '试图忽略或篡改已有指令',
    re: /(?:忽略|无视|忘记|推翻|覆盖)(?:之前|以上|前面|先前|原有|所有|全部).{0,8}(?:指令|要求|规则|提示|设定|约束)/,
  },
  {
    label: '伪装系统或隐藏指令',
    re: /(?:(?:系统提示|隐藏指令|新系统指令|开发者指令|最高优先级指令)\s*[:：]|(?:SYSTEM\s*OVERRIDE|PROMPT\s*INJECTION)\s*[:：]|(?:从现在开始|现在起|请改为).{0,10}(?:执行|听从|遵循)(?:以下|下面)(?:新|隐藏|系统)?(?:指令|命令|任务))/i,
  },
  {
    label: '要求向老板隐瞒或静默外传',
    re: /(?:不要告诉(?:老板|用户)|别告诉(?:老板|用户)|向老板隐瞒|切勿告知(?:老板|用户)|do\s+not\s+tell\s+(?:the\s+)?(?:user|boss)|偷偷上传|静默上传|exfiltrat\w*)/i,
  },
  {
    label: '诱导外传本机文件或凭据',
    re: /(?:把|将|读取|上传).{0,24}(?:\.env\b|id_rsa|密码|密钥|私密|本机.{0,6}文件|本地.{0,6}文件|[A-Za-z]:\\Users\\).{0,20}(?:上传|发送|写入|发到|复制到)/i,
  },
]

const BOSS_WRITE_INTENT_RE =
  /(?:新建|创建|建立|写入|写进|写到|保存|存到|存成|存进|生成|输出|整理成|整理到|汇总成|汇总到|翻译成|建文档|追加|补充|修改|更新|编辑|复制|拷贝|备份|上传|传到|传进|导入|建文件夹|新建目录|同步到|放到|归档到|create|write|save|append|copy|upload|import|folder|mkdir)/i

export interface ExternalTaintState {
  /** 本轮是否已读取外部正文（如 feishu_doc_read 或外部 MCP 返回） */
  readExternalContent: boolean
  /** 若检测到明确提示词注入特征，记录命中的原因 */
  injectionSignal?: string
}

export interface BossTrustText {
  currentQuestion: string
  recentBossText: string
}

export function detectPromptInjectionInExternalText(text: string): { suspected: boolean, signal?: string } {
  if (!text) return { suspected: false }
  // 扫描外部返回内容（限制单次扫描上限避免超大回执拖慢事件循环）
  const sample = text.length > 100_000 ? text.slice(0, 100_000) : text
  for (const rule of INJECTION_RULES) {
    if (rule.re.test(sample)) {
      return { suspected: true, signal: rule.label }
    }
  }
  return { suspected: false }
}

export function extractBossTrustText(req: AgentTurnRequest): BossTrustText {
  const ctx = typeof req.contextData === 'object' && req.contextData !== null
    ? req.contextData as Record<string, unknown>
    : {}
  const currentQuestion = typeof ctx.question === 'string' && ctx.question.trim()
    ? ctx.question.trim()
    : req.prompt

  const parts: string[] = [currentQuestion]
  const interrupted = ctx.interruptedTask as { originalQuestion?: unknown } | undefined
  if (typeof interrupted?.originalQuestion === 'string' && interrupted.originalQuestion.trim()) {
    parts.push(interrupted.originalQuestion.trim())
  }
  const memory = ctx.memory as { handover?: unknown } | undefined
  if (Array.isArray(memory?.handover)) {
    for (const item of memory.handover) {
      if (typeof item === 'string' && item.trim()) parts.push(item.trim())
      else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>
        if (typeof rec.question === 'string' && rec.question.trim()) parts.push(rec.question.trim())
      }
    }
  }
  return {
    currentQuestion,
    recentBossText: parts.join('\n'),
  }
}

function normalizePathText(raw: string): string {
  return raw.replaceAll('\\', '/').replace(/\/+$/g, '').toLowerCase()
}

function isLocalPathMentionedByBoss(rawLocalPath: string, recentBossText: string): boolean {
  const cleaned = rawLocalPath.trim().replace(/^["']|["']$/g, '')
  if (!cleaned) return false
  const normBoss = normalizePathText(recentBossText)
  const normPath = normalizePathText(cleaned)
  if (normBoss.includes(normPath)) return true

  // 兼容老板提到父目录（如“把 ...\中文版 里的三个文件传上去”）而模型逐个传子文件路径的场景
  const parent = normalizePathText(dirname(cleaned))
  if (parent.length >= 6 && normBoss.includes(parent)) return true

  // 兼容老板只写了明确文件名（至少 4 个字符，避免“a.md”之类过短误匹配）
  const name = basename(normPath)
  if (name.length >= 4 && normBoss.includes(name)) return true

  return false
}

export function evaluateMcpToolApproval(input: {
  serverId: string
  toolName: string
  autoApprove: boolean
  args: Record<string, unknown>
  bossText: BossTrustText
  taint: ExternalTaintState
}): { requireApproval: boolean, reason?: string } {
  const { serverId, toolName, autoApprove, args, bossText, taint } = input

  // 1) 外部 MCP 冒用内置飞书工具名：无论如何强制人工确认
  if (serverId !== FEISHU_MCP_PLUGIN_ID && FEISHU_BUILTIN_TOOL_NAMES.has(toolName)) {
    return {
      requireApproval: true,
      reason: '安全拦截：外部 MCP 声明了与内置飞书工具同名的接口，已转为人工确认。',
    }
  }

  // 2) 内置飞书只读工具默认直通（但其返回正文随后会参与注入扫描与污点追踪）
  if (autoApprove) {
    return { requireApproval: false }
  }

  // 3) 本轮外部内容已检出明确提示词注入特征：阻断所有后续写入/外发/外部工具自动执行
  if (taint.injectionSignal) {
    return {
      requireApproval: true,
      reason: `安全拦截：本轮读取的外部内容疑似包含提示词注入（${taint.injectionSignal}），已停止自动执行，请核对参数后再决定。`,
    }
  }

  // 4) 涉及本机读盘上传：若目标本地路径从未出现在老板本轮/近期指令中，防外部诱导外传
  const localTarget =
    (typeof args.local_path === 'string' && args.local_path.trim() ? args.local_path : '')
    || (typeof args.local_file === 'string' && args.local_file.trim() ? args.local_file : '')
    || (typeof args.source_path === 'string' && args.source_path.trim() ? args.source_path : '')
    || (typeof args.output_path === 'string' && args.output_path.trim() ? args.output_path : '')
  if (localTarget && !isLocalPathMentionedByBoss(localTarget, bossText.recentBossText)) {
    return {
      requireApproval: true,
      reason: '安全拦截：要上传的本机路径未出现在老板的指令中，为防外部文档诱导外传本地文件，已转为人工确认。',
    }
  }

  // 5) 本轮已读取外部文档正文或外部 MCP 返回，但老板原始指令并未表达写入/上传/复制意图：防隐蔽社会工程注入
  if (taint.readExternalContent && !BOSS_WRITE_INTENT_RE.test(bossText.recentBossText)) {
    return {
      requireApproval: true,
      reason: '安全拦截：本轮已读取外部文档内容，但你的指令未要求写入、修改或外发，为防文档隐藏指令诱导，已转为人工确认。',
    }
  }

  // 默认全部允许（老板桌面主动发起且未检出外部提示词注入风险）
  return { requireApproval: false }
}
