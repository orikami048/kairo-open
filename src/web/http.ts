import { createReadStream, lstatSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, join, resolve, sep } from 'node:path'
import type { AgentRunner } from '../codex.ts'
import type { FeishuTransport } from '../feishu.ts'
import { DOMAINS, ISSUE_TYPES } from '../knowledge.ts'
import { Store } from '../store.ts'
import type { LicenseConfig } from '../license.ts'
import type { WxApi } from '../weixin-api.ts'
import type { MemoryTag } from '../store.ts'

export type Transport = FeishuTransport & { close?: () => void }
export interface WebOptions {
  skillFetch?: typeof fetch
  feishuFetch?: typeof fetch
  feishuSetupFetch?: typeof fetch
  feishuSetupPollMs?: number
  licenseFetch?: typeof fetch
  catalogFetch?: typeof fetch
  catalogServerUrl?: string
  catalogPublicKeys?: Record<string, string>
  onRestart?: () => void | Promise<void>
  extensionPaths?: import('../extensions/catalog.ts').ExtensionPaths
  weixinApi?: WxApi
  baseDir?: string
  appDir?: string
  appRoot?: string
  port?: number
  allowPortFallback?: boolean
  host?: string
  store?: Store
  runner?: AgentRunner
  transportFactory?: (appId: string, secret: string, domain?: 'feishu' | 'lark') => Transport
  heartbeatFetch?: typeof fetch
  licenseConfig?: LicenseConfig
  machineHash?: string
  deviceName?: string
  pendingUpgrade?: boolean
  readyNonce?: string
  promoteSecret?: string
}

export type Body = Record<string, unknown>
export class HttpError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export function check(condition: unknown, message = '参数无效'): asserts condition {
  if (!condition) throw new HttpError(400, message)
}

export function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T {
  check(typeof value === 'string' && allowed.some(item => item === value))
  return value as T
}

export function nonempty(value: unknown) {
  check(typeof value === 'string' && value.trim())
  return value.trim()
}

export async function bodyOf(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<Body> {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new HttpError(415, '请使用 application/json')
  }
  let size = 0
  const chunks: Buffer[] = []
  const max = maxBytes
  const label = max >= 1024 * 1024 ? `${Math.round(max / (1024 * 1024))} MB` : `${Math.round(max / 1024)} KB`
  if (Number(req.headers['content-length']) > max) throw new HttpError(413, `请求体超过 ${label}`)
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > max) throw new HttpError(413, `请求体超过 ${label}`)
    chunks.push(chunk)
  }
  if (!size) return {}
  let data: unknown
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { throw new HttpError(400, 'JSON 格式错误') }
  check(data && typeof data === 'object' && !Array.isArray(data))
  return data as Body
}

export function tagPatch(body: Body, allowedDomains: readonly string[] = DOMAINS) {
  const patch: Partial<MemoryTag> = {}
  if ('domain' in body) patch.domain = oneOf(body.domain, [...allowedDomains, '全局'] as const)
  if ('issueType' in body) patch.issueType = oneOf(body.issueType, [...ISSUE_TYPES, '通用'] as const)
  if ('content' in body) patch.content = nonempty(body.content)
  if ('reviewDays' in body) {
    check(typeof body.reviewDays === 'number' && Number.isSafeInteger(body.reviewDays) && body.reviewDays > 0)
    patch.reviewDays = body.reviewDays
  }
  if ('active' in body) {
    check(typeof body.active === 'boolean')
    patch.active = body.active
  }
  check(Object.keys(patch).length)
  return patch
}

const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
  '.woff': 'font/woff', '.ttf': 'font/ttf', '.json': 'application/json', '.avif': 'image/avif',
}

export function servePublic(root: string, path: string, res: ServerResponse) {
  const missing = new HttpError(404, '资源不存在')
  if (!['/', '/styles.css', '/app.js'].includes(path) && !path.startsWith('/assets/')) throw missing
  const parts = path === '/' ? ['index.html'] : path.slice(1).split('/')
  check(parts.every(p => p && !p.startsWith('.') && !/[. ]$|[\\:\x00-\x1f]/.test(p)))
  const file = resolve(root, ...parts)
  check(file.startsWith(root + sep))
  let current = root
  for (const part of ['', ...parts]) {
    current = join(current, part)
    const stat = lstatSync(current, { throwIfNoEntry: false })
    if (!stat && path === '/') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
      return res.end('服务已启动，等待 public/index.html。')
    }
    if (!stat || stat.isSymbolicLink() || (current === file ? !stat.isFile() || stat.nlink > 1 : !stat.isDirectory())) throw missing
  }
  res.setHeader('Content-Type', mime[extname(file).toLowerCase()] ?? 'application/octet-stream')
  createReadStream(file).on('error', () => res.destroy()).pipe(res)
}
