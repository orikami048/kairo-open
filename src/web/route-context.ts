import type { HealthRegistry } from '../health.ts'
import type { ExternalHeartbeat } from '../heartbeat.ts'
import type { LicenseManager } from '../license.ts'
import type { BossAgentApp } from '../main.ts'
import type { OfflineRecoveryReport } from '../recovery.ts'
import type { Store } from '../store.ts'
import type { Schedules } from '../schedules.ts'
import type { AutoUpdater } from '../updater.ts'
import type { WeixinChannel } from '../weixin.ts'
import type { Conversation } from '../store.ts'
import type { WebOptions as BaseWebOptions, Body } from './http.ts'
import type { Settings } from './env-settings.ts'
import type { createModelCache } from './model-cache.ts'
import type { FeishuLifecycle } from './feishu-lifecycle.ts'
import type { FeishuQuickSetup } from './feishu-setup.ts'

export interface WebOptions extends BaseWebOptions {
  shutdownToken?: string
  onShutdown?: () => void | Promise<void>
  verifyOfficialSources?: import('../specialists/onboarding.ts').OfficialLawVerifier
  officeCliBin?: string
}

export interface RouteContext {
  bossSkills: import('../extensions/boss-skills.ts').BossSkills
  extensions: import('../extensions/host.ts').ExtensionHost
  officialCatalog: import('../official-catalog.ts').OfficialCatalog
  specialists: import('../specialists/registry.ts').SpecialistRegistry
  specialistDesk: import('../specialists/desk.ts').SpecialistDeskManager
  specialistOnboarding: import('../specialists/onboarding.ts').SpecialistOnboardingManager
  getOfficeCliStatus: () => Promise<{ available: boolean, binaryPath?: string, version?: string, source: string, installHint: string }>
  mcpAuth: import('../mcp/auth.ts').McpAuthManager
  getMcpEndpoint: () => string
  wecom: import('../wecom.ts').WeComChannel
  store: Store
  config: Settings
  app: BossAgentApp
  owner: string
  weixin: WeixinChannel
  link: FeishuLifecycle
  feishuSetup: FeishuQuickSetup
  getConfigRevision: () => number
  schedules: Schedules
  schedulesChanged: () => void
  options: WebOptions
  externalHeartbeat: ExternalHeartbeat
  models: ReturnType<typeof createModelCache>
  envPath: string
  desk: (conversation: Conversation) => BossAgentApp
  forCard: (id: string) => BossAgentApp
  state: () => unknown
  currentHealth: () => ReturnType<HealthRegistry['snapshot']>
  apply: (next: Settings) => void
  update: (reason: string) => void
  restart: () => Promise<{ ok: boolean, restarting: boolean, mode: 'supervisor' | 'manual', detail: string }>
  requestShutdown: (token: unknown) => { ok: true, shuttingDown: true }
  serverMeta: { version: string, bootId: string, startedAt: number, supervised: boolean, hostMode: 'tray' | 'console' }
  recovery: { report: OfflineRecoveryReport | null }
  license: LicenseManager
  updater: AutoUpdater
  onLicenseUnlocked: () => Promise<void>
  promote: (nonce: string) => Promise<{ ok: boolean, promoted: boolean }>
  getPromotionState: () => { promoted: boolean, readyNonce?: string }
}
export interface ApiRequest {
  method: string
  path: string
  query: URLSearchParams
  body: Body
  route: string
}
