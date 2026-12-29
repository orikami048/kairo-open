
export type CodexAccess = 'read' | 'edit' | 'full'
export const EFFORT_MODES = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] as const
export type CodexEffort = typeof EFFORT_MODES[number]

export const ENGINES = ['default', 'agy', 'workbuddy', 'dsh'] as const
export type Engine = typeof ENGINES[number]
export type WorkbuddyAuthMode = 'auto' | 'cli' | 'apikey'
export type WorkbuddyRegion = 'cn' | 'global'
export type DshAuthMode = 'auto' | 'account' | 'apikey'
export type EngineCliSource = 'custom' | 'standalone' | 'desktop_v5' | 'desktop_legacy' | 'missing'

export interface AgentCheckResult {
  ok: boolean
  detail: string
  account?: string
  source?: EngineCliSource | string
  cliPath?: string
  cliVersion?: string
  authMode?: WorkbuddyAuthMode | DshAuthMode
  effectiveAuthMode?: 'cli' | 'account' | 'apikey'
  region?: WorkbuddyRegion
  canInteractiveLogin?: boolean
  hasApiKey?: boolean
  nodeCompatible?: boolean
  nodeVersion?: string
  requiredNode?: string
}

export interface AgentLoginResult {
  ok: boolean
  launched?: boolean
  needManualInstall?: boolean
  account?: string
  detail: string
  installUrl?: string
  npmCmd?: string
  powershellCmd?: string
  nodeVersion?: string
  requiredNode?: string
}
export type FailureKind =
  | 'queue_timeout'
  | 'idle_timeout'
  | 'wall_timeout'
  | 'cancelled'
  | 'output_limit'
  | 'network'
  | 'auth'
  | 'quota'
  | 'other'

export type AgentProgressPhase = 'queued' | 'thinking' | 'executing' | 'editing' | 'verifying' | 'delivering'

export interface AgentProgress {
  phase: AgentProgressPhase
  completedSteps: number
  at: number
  summary?: string
  note?: string
  steps?: string[]
}

export interface AgentProgressSnapshot {
  completedSteps: number
  lastStage: string
  elapsedMs: number
  lastActivityAt: number
}

export interface TimeoutPolicy {
  queueMs: number
  idleMs: number
  toolIdleMs: number
  maxWallMs: number
  sharedBudget: boolean
}

export interface AgentTurnRequest {
  managedSkillPaths?: string[]
  bossChannel?: 'web' | 'feishu'
  scheduleRpc?: (message: unknown) => Record<string, unknown> | undefined
  scheduleMcp?: { url: string, token: string, enabledTools?: string[], required?: boolean }
  workspaceRpc?: (message: unknown) => Record<string, unknown> | undefined
  ephemeral?: boolean
  chatOnly?: boolean
  skipExtensions?: boolean
  engine?: Engine
  priority?: 'urgent' | 'normal' | 'schedule'
  sessionKey?: string
  prompt: string
  contextData: unknown
  images?: string[]
  cwd: string
  access: CodexAccess
  effort?: CodexEffort
  resumeSessionId?: string | null
  timeoutMs?: number
  idleTimeoutMs?: number
  toolIdleTimeoutMs?: number
  maxWallMs?: number
  timeoutIsFallback?: boolean
  onProgress?: (event: AgentProgress) => void
  signal?: AbortSignal
}

export interface AgentTurnResult {
  ok: boolean
  text: string
  sessionId?: string
  usage?: { input: number, output: number, cached: number }
  error?: string
  failureKind?: FailureKind
  progress?: AgentProgressSnapshot
}

export interface AgentRunner {
  run(request: AgentTurnRequest): Promise<AgentTurnResult>
  executeDirect?(request: AgentTurnRequest): Promise<AgentTurnResult>
  check?(engine?: Engine): Promise<AgentCheckResult>
}

export interface RunnerOptions {
  bin?: string
  agyBin?: string
  model?: string
  agyModel?: string
  workbuddyKey?: string
  workbuddyBin?: string
  workbuddyModel?: string
  workbuddyAuthMode?: WorkbuddyAuthMode
  workbuddyRegion?: WorkbuddyRegion
  dshKey?: string
  dshBin?: string
  dshModel?: string
  dshAuthMode?: DshAuthMode
  maxQueue?: number
  timeoutMs?: number
  timeoutFromEnv?: boolean
  useUserConfig?: boolean
}


export interface Invocation {
  request: AgentTurnRequest
  options: RunnerOptions
  stdinText: string
  timeout: number
  idleTimeoutMs?: number
  toolIdleTimeoutMs?: number
  maxOutputBytes?: number
  sandbox: string
}

export interface EngineAdapter {
  models(options: RunnerOptions): Promise<{ id: string, label: string, efforts?: CodexEffort[] }[]>
  check(options: RunnerOptions): Promise<AgentCheckResult>
  execute(input: Invocation): Promise<AgentTurnResult>
}
