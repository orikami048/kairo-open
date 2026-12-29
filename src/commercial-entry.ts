import { join } from 'node:path'
import type { LicenseConfig } from './license.ts'
import { resolveAppDir, resolveAppRoot, resolveDataDir } from './paths.ts'
import { acquireInstanceLock, appendCrashLog, InstanceAlreadyRunningError } from './supervisor.ts'
import type { InstanceLock } from './supervisor.ts'
import { readEnv } from './web/env-settings.ts'
import { createWebServer } from './web.ts'

export interface EmbeddedBuildConfig {
  commercial: true
  serverUrl: string
  channel: 'stable' | 'beta'
  licensePublicKeys: Record<string, string>
  releasePublicKeys: Record<string, string>
}

function isApprovedHttpsUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || !raw.trim()) return false
  try {
    const u = new URL(raw.trim())
    return u.protocol === 'https:' && !u.username && !u.password && Boolean(u.hostname)
  } catch {
    return false
  }
}

/**
 * 商业版信任锚点直接编译内置在 bundle 常量 `__KAIRO_EMBEDDED_CONFIG__` 中，
 * 绝不读取磁盘明文配置文件，也禁止通过环境变量劫持授权服务器地址或验签公钥（严格 Fail-Closed）。
 */
export function loadCommercialLicenseConfig(): LicenseConfig {
  const embedded = (globalThis as Record<string, unknown>).__KAIRO_EMBEDDED_CONFIG__ as Partial<EmbeddedBuildConfig> | undefined
  if (!embedded || typeof embedded !== 'object' || embedded.commercial !== true) {
    return {
      enforced: true,
      serverUrl: '',
      licensePublicKeys: {},
      releasePublicKeys: {},
      channel: 'stable',
    }
  }
  const serverUrl = isApprovedHttpsUrl(embedded.serverUrl) ? embedded.serverUrl.trim().replace(/\/+$/, '') : ''
  const licensePublicKeys = embedded.licensePublicKeys && typeof embedded.licensePublicKeys === 'object'
    ? embedded.licensePublicKeys
    : {}
  const releasePublicKeys = embedded.releasePublicKeys && typeof embedded.releasePublicKeys === 'object'
    ? embedded.releasePublicKeys
    : {}
  return {
    enforced: true,
    serverUrl,
    licensePublicKeys,
    releasePublicKeys,
    channel: embedded.channel === 'beta' ? 'beta' : 'stable',
  }
}

export async function startCommercialWeb() {
  const dataDir = resolveDataDir()
  const appDir = resolveAppDir()
  const appRoot = resolveAppRoot()
  const env = readEnv(join(dataDir, '.env'))
  const configuredPort = Number(process.env.PORT || env.PORT || 3188)
  const licenseConfig = loadCommercialLicenseConfig()

  let lock: InstanceLock | undefined
  try {
    lock = acquireInstanceLock(join(dataDir, 'data', 'boss-agent.db.lock'), { mode: 'web', port: configuredPort })
  } catch (error) {
    console.error(error instanceof InstanceAlreadyRunningError ? error.message : '单实例锁获取失败')
    process.exitCode = 2
    return
  }

  const activeLock = lock
  process.on('uncaughtException', err => {
    appendCrashLog(dataDir, 'uncaughtException', err)
    activeLock.release()
    process.exit(1)
  })
  process.on('unhandledRejection', err => {
    appendCrashLog(dataDir, 'unhandledRejection', err)
  })
  process.once('exit', () => activeLock.release())

  let web: Awaited<ReturnType<typeof createWebServer>> | undefined
  try {
    web = await createWebServer({
      baseDir: dataDir,
      appDir,
      appRoot,
      allowPortFallback: true,
      licenseConfig,
    })
    activeLock.setPort(web.port)
    console.log('Kairo Commercial 已启动', web.url)
    await web.autoConnectFeishu()
    const exitGracefully = () => void web!.close().finally(() => activeLock.release())
    process.once('SIGINT', exitGracefully)
    process.once('SIGTERM', exitGracefully)
  } catch (error) {
    if (web) await web.close().catch(() => {})
    activeLock.release()
    appendCrashLog(dataDir, 'startCommercialWeb 启动失败', error)
    console.error((error as NodeJS.ErrnoException)?.code === 'EADDRINUSE' ? '端口已被占用，请检查现有服务或修改 PORT' : '启动失败，请检查本地配置和目录权限')
    process.exit((error as NodeJS.ErrnoException)?.code === 'EADDRINUSE' ? 2 : 1)
  }
}

const BUNDLED_ENTRY = (globalThis as Record<string, unknown>).__KAIRO_BUNDLED_ENTRY__
if (import.meta.main && (!BUNDLED_ENTRY || BUNDLED_ENTRY === 'commercial')) {
  void startCommercialWeb()
}
