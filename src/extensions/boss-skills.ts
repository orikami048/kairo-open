import { existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Store } from '../store.ts'
import { LOCAL_BOSS_ID } from '../store.ts'

export type SkillTurn = {
  scope: string
  text: string
  analyze: (guide: string, data: unknown, signal: AbortSignal) => Promise<string | undefined>
}
export interface BossSkill {
  id: string
  name: string
  description: string
  matches(scope: string, text: string): boolean
  run(turn: SkillTurn): Promise<string>
  inspect(): Promise<string>
  dispose(): void
}
export type SkillAccount = { appId: string, appSecret: string, bossOpenId: string, feishuDomain?: 'feishu' | 'lark' }
type Factory = (account: SkillAccount, http: typeof fetch) => BossSkill

export function legacyBossSkillKey(id: string, { appId, bossOpenId }: Pick<SkillAccount, 'appId' | 'bossOpenId'>) {
  const owner = createHash('sha256').update(JSON.stringify([appId, bossOpenId])).digest('hex')
  return 'boss-skill:' + id + ':' + owner
}

// 旧版正则插件只供显式指定目录的兼容测试使用。正常启动由 ExtensionHost 接管。
export async function loadBossSkills(store: Store, account: SkillAccount, http: typeof fetch = fetch, appDir?: string) {
  const factories: Factory[] = []
  const candidates: URL[] = []
  if (appDir) {
    candidates.push(
      pathToFileURL(join(appDir, 'plugins', 'feishu-docs', 'index.mjs')),
      pathToFileURL(join(appDir, 'plugins', 'feishu-docs', 'index.ts')),
    )
  }
  const path = candidates.find(candidate => existsSync(candidate) && existsSync(new URL('SKILL.md', candidate)))
  if (path) {
    try {
      const plugin = await import(path.href)
      if (typeof plugin.createSkill === 'function') factories.push(plugin.createSkill)
    } catch { console.warn('飞书云文档插件加载失败，已跳过，请检查插件文件是否完整。') }
  }
  return new BossSkills(store, factories, account, http)
}

export class BossSkills {
  private readonly entries = new Map<string, { plugin: BossSkill, factory: Factory, key: string, enabled: boolean }>()
  private readonly store: Store
  private readonly factories: Factory[]
  private readonly http: typeof fetch
  private account!: SkillAccount

  constructor(store: Store, factories: Factory[], account: SkillAccount, http: typeof fetch) {
    this.store = store
    this.factories = factories
    this.http = http
    this.reset(account)
  }

  reset({appId, appSecret, bossOpenId, feishuDomain}: SkillAccount) {
    this.dispose()
    this.account = { appId, appSecret, bossOpenId, feishuDomain }
    for (const factory of this.factories) {
      const plugin = factory(this.account, this.http)
      const key = legacyBossSkillKey(plugin.id, this.account)
      this.entries.set(plugin.id, {plugin, factory, key, enabled:this.store.getMeta(key) !== '0'})
    }
  }

  list() {
    return Array.from(this.entries.values(), ({plugin, enabled}) => ({
      id:plugin.id, name:plugin.name, description:plugin.description, enabled,
    }))
  }

  setEnabled(id: string, enabled: boolean) {
    const entry = this.entries.get(id)
    if (!entry) return false
    if (entry.enabled !== enabled) {
      this.store.setMeta(entry.key, enabled ? '1' : '0')
      entry.plugin.dispose()
      entry.plugin = entry.factory(this.account, this.http)
      entry.enabled = enabled
    }
    return true
  }

  inspect(id: string) {
    const entry = this.entries.get(id)
    return entry?.enabled ? entry.plugin.inspect() : undefined
  }

  match(owner: string, scope: string, text: string) {
    if (owner !== (this.account.bossOpenId || LOCAL_BOSS_ID)) return
    for (const {plugin, enabled} of this.entries.values()) {
      if (plugin.matches(scope,text)) return {plugin,enabled}
    }
  }

  dispose() {
    for (const entry of this.entries.values()) entry.plugin.dispose()
    this.entries.clear()
  }
}
