import { z } from 'zod'
import type { Engine } from '../codex.ts'

export const SPECIALIST_ID_RE = /^[a-z0-9][a-z0-9-]{1,39}$/
export const MAX_CUSTOM_RULES_BYTES = 8 * 1024
export const MAX_CUSTOM_KNOWLEDGE_DOCS = 20
export const MAX_CUSTOM_KNOWLEDGE_BYTES = 64 * 1024

export const SPECIALIST_KNOWLEDGE_FILES = [
  '01-公司画像.md',
  '02-地区与行业法规政策.md',
  '03-红线审查清单.md',
] as const

export type SpecialistKnowledgeFileName = typeof SPECIALIST_KNOWLEDGE_FILES[number]

export const SPECIALIST_KNOWLEDGE_LABELS: Record<SpecialistKnowledgeFileName, { title: string, hint: string, maxBytes: number }> = {
  '01-公司画像.md': {
    title: '01 · 公司画像',
    hint: '行业、城市/园区、主体与纳税人身份、团队规模与经营痛点（仅本助手可见，绝不发给员工）。',
    maxBytes: 16 * 1024,
  },
  '02-地区与行业法规政策.md': {
    title: '02 · 地区与行业法规政策',
    hint: '结合城市与行业整理的法规依据、税率口径、优惠前提与待复核项。',
    maxBytes: 32 * 1024,
  },
  '03-红线审查清单.md': {
    title: '03 · 红线审查清单',
    hint: '精简可执行的审批与审查红线（上限 4 KiB，严禁写入公司机密；后续员工初审只读此文件）。',
    maxBytes: 4 * 1024,
  },
}

const onboardingQuestionSchema = z.object({
  id: z.string().regex(/^[a-z0-9_]{1,32}$/),
  label: z.string().min(1).max(80),
  placeholder: z.string().max(160).default(''),
}).strict()

export const specialistManifestSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().regex(SPECIALIST_ID_RE),
  name: z.string().min(1).max(40),
  shortName: z.string().min(1).max(16),
  badge: z.string().min(1).max(12),
  icon: z.enum(['scale', 'chart', 'shield', 'briefcase', 'book', 'spark']),
  accent: z.enum(['fjord', 'pine', 'stone', 'slate']).default('fjord'),
  description: z.string().min(1).max(240),
  defaultEngine: z.enum(['default', 'agy', 'workbuddy', 'dsh']).default('default'),
  roleFile: z.string().regex(/^[a-zA-Z0-9._-]+\.md$/),
  workflowFile: z.string().regex(/^[a-zA-Z0-9._-]+\.md$/),
  starterPrompts: z.array(z.string().min(1).max(200)).min(1).max(8),
  onboarding: z.object({
    intro: z.string().min(1).max(240),
    questions: z.array(onboardingQuestionSchema).min(1).max(8),
  }).strict(),
  capabilities: z.array(z.enum(['office', 'boss-dispatch'])).max(8).default([]),
  optionalBindings: z.array(z.string().min(1).max(80)).max(16).default([]),
  reviewScopes: z.array(z.enum(['contract', 'quotation', 'labor', 'reimbursement', 'payment'])).max(8).default([]),
  disclaimer: z.string().min(1).max(300),
}).strict()

export type SpecialistManifest = z.infer<typeof specialistManifestSchema>

export interface SpecialistConfig {
  enabled: boolean
  pinned: boolean
  engine: Engine
  optionalMcpIds: string[]
  starterPrompts: string[]
  revision: number
  updatedAt: number
}

export type SpecialistProfileStatus = 'new' | 'onboarding' | 'learning' | 'ready' | 'error'

export interface SpecialistProfile {
  status: SpecialistProfileStatus
  answers: Record<string, string>
  localDocsPath?: string
  learnedAt?: number
  learningEngine?: Engine
  sourceMode?: 'manual' | 'web' | 'hybrid' | 'offline'
  verifiedSourcesCount?: number
  verifiedAt?: string
  redactedCount?: number
  degradedWarning?: string
  lastError?: string
  updatedAt: number
}

export interface SpecialistGrillQuestion {
  id: string
  step: number
  title: string
  prompt: string
  placeholder: string
  chips: string[]
}

export interface SpecialistGrillSession {
  active: boolean
  specialistId: string
  round: number
  totalRounds: number
  currentQuestion: SpecialistGrillQuestion | null
  answers: Record<string, string>
  history: Array<{ id: string, title: string, answer: string }>
  startedAt: number
  updatedAt: number
  completed?: boolean
}

export interface SpecialistLearningProgress {
  active: boolean
  specialistId: string
  stage: 'desensitizing' | 'verifying_official' | 'synthesizing' | 'saving' | 'done' | 'error'
  stageLabel: string
  startedAt: number
  redactedCount?: number
  verifiedSourcesCount?: number
  degraded?: boolean
  error?: string
}

export interface SpecialistKnowledgeDoc {
  name: string
  title: string
  hint: string
  maxBytes: number
  content: string
  bytes: number
  updatedAt: number
  builtin: boolean
}

export type SpecialistTurnAttachment =
  | { kind: 'text', name: string, text: string, truncated?: boolean }
  | { kind: 'image', name: string, localPath: string }

export interface SpecialistSummary {
  id: string
  name: string
  shortName: string
  badge: string
  icon: SpecialistManifest['icon']
  accent: SpecialistManifest['accent']
  description: string
  enabled: boolean
  pinned: boolean
  engine: Engine
  status: SpecialistProfileStatus
  conversationCount: number
  knowledgeFilled: number
  knowledgeTotal: number
  customKnowledgeCount: number
  revision: number
}

export interface SpecialistDetail extends SpecialistSummary {
  disclaimer: string
  capabilities: SpecialistManifest['capabilities']
  reviewScopes: SpecialistManifest['reviewScopes']
  defaultEngine: Engine
  defaultStarterPrompts: string[]
  starterPrompts: string[]
  optionalMcpIds: string[]
  onboarding: SpecialistManifest['onboarding']
  profile: SpecialistProfile
  role: string
  workflow: string
  customRules: string
  knowledge: SpecialistKnowledgeDoc[]
  fingerprint: string
}
