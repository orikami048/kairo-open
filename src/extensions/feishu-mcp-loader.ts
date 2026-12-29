import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { isBuiltin, registerHooks } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { compareSemver, SEMVER_RE } from '../updater.ts'

type PluginModule = typeof import('../../plugins/feishu-mcp/index.ts')
export type { FeishuMcpAccount } from '../../plugins/feishu-mcp/index.ts'

export const FEISHU_MCP_PLUGIN_ID: PluginModule['FEISHU_MCP_PLUGIN_ID'] = 'plugin:feishu-mcp'
export interface FeishuMcpPlugin {
  id: typeof FEISHU_MCP_PLUGIN_ID
  version: string
  meta: PluginModule['FEISHU_MCP_META']
  createServer: PluginModule['createFeishuMcpServer']
  inspectPermissions: PluginModule['inspectFeishuMcpPermissions']
}

function asPlugin(mod: PluginModule & Partial<FeishuMcpPlugin>, version?: string): FeishuMcpPlugin | null {
  const meta = mod.FEISHU_MCP_META ?? mod.meta
  const id = mod.FEISHU_MCP_PLUGIN_ID ?? mod.id ?? meta?.id
  const createServer = mod.createFeishuMcpServer ?? mod.createServer
  const inspectPermissions = mod.inspectFeishuMcpPermissions ?? mod.inspectPermissions
  if (id !== FEISHU_MCP_PLUGIN_ID || meta?.id !== id || typeof meta.name !== 'string' ||
      typeof meta.source !== 'string' || typeof meta.detail !== 'string' ||
      !Array.isArray(meta.readOnlyTools) || !Array.isArray(meta.writeTools) ||
      typeof createServer !== 'function' || typeof inspectPermissions !== 'function') return null
  const bundled = (meta as { version?: string }).version
  return { id, meta, createServer, inspectPermissions, version: version ?? (bundled && SEMVER_RE.test(bundled) ? bundled : '1.0.0') }
}

// 内置版只从程序包查找，始终保留为卸载或校验失败时的回退实例。
export async function loadFeishuMcpPlugin(appDir?: string): Promise<FeishuMcpPlugin | null> {
  const candidates = [
    ...(appDir ? ['index.mjs', 'index.ts'].map(file => pathToFileURL(join(appDir, 'plugins', 'feishu-mcp', file))) : []),
    new URL('../../plugins/feishu-mcp/index.mjs', import.meta.url),
    new URL('../../plugins/feishu-mcp/index.ts', import.meta.url),
  ]
  for (const path of new Set(candidates.map(url => url.href))) {
    if (!existsSync(new URL(path))) continue
    try {
      const plugin = asPlugin(await import(path))
      if (plugin) return plugin
    } catch { /* 可继续尝试开发版入口，不记录模块错误中的路径或环境信息。 */ }
  }
  return null
}

// 仅使用已验签、验哈希的单文件字节。保留打包入口所需的 file: import.meta.url，
// 避免校验后由 import 再次读取可能已被替换的文件。
export async function loadFeishuMcpUpdate(file: string, version: string, verified: Buffer, bundledVersion?: string) {
  if (bundledVersion && compareSemver(version, bundledVersion) <= 0) return null
  const url = pathToFileURL(file).href + '?' + randomUUID()
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === url) return { url, shortCircuit: true }
      if (context.parentURL === url && !isBuiltin(specifier)) throw Error('官方 MCP 必须是独立模块')
      return next(specifier, context)
    },
    load(path, context, next) {
      if (path === url) return { format: 'module', source: verified, shortCircuit: true }
      return next(path, context)
    },
  })
  try {
    return asPlugin(await import(url), version)
  } finally {
    hooks.deregister()
  }
}
