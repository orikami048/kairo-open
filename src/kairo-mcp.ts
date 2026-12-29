import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { parseEnv } from 'node:util'
import { resolveDataDir } from './paths.ts'

function validPort(value: unknown): number | undefined {
  if (typeof value === 'string' && /^\d{1,5}$/.test(value.trim())) value = Number(value)
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 65535 ? value : undefined
}

function endpoint(): URL {
  const configured = process.env.KAIRO_MCP_URL?.trim()
  if (configured) {
    const url = new URL(configured)
    // 配置错误时拒绝转发，不能将凭证发送到意外的备用地址。
    if (!/^https?:\/\//i.test(configured) || !['http:', 'https:'].includes(url.protocol)
      || url.username || url.password || url.hash) throw new Error('无效的 MCP 地址')
    return url
  }

  const root = resolveDataDir()
  let port: number | undefined
  try {
    port = validPort(JSON.parse(readFileSync(join(root, 'data', 'boss-agent.db.lock'), 'utf8')).port)
  } catch { /* Kairo 尚未启动或正在重写锁文件。 */ }
  port ??= validPort(process.env.PORT)
  if (!port) {
    try {
      port = validPort(parseEnv(readFileSync(join(root, '.env'), 'utf8')).PORT)
    } catch { /* 未配置端口时使用默认值。 */ }
  }
  return new URL('http://127.0.0.1:' + (port ?? 3188) + '/mcp')
}

function write(value: unknown) {
  process.stdout.write(JSON.stringify(value) + '\n')
}

function rpcError(id: unknown, code: number, message: string) {
  write({ jsonrpc: '2.0', id, error: { code, message } })
}

async function forward(line: string) {
  let request: unknown
  try { request = JSON.parse(line) }
  catch { return rpcError(null, -32700, '无效的 JSON') }
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    return rpcError(null, -32600, '无效的 JSON-RPC 请求')
  }
  const id = 'id' in request ? request.id : undefined
  const expectsReply = id !== undefined && 'method' in request
  try {
    const url = endpoint()
    const token = process.env.KAIRO_MCP_TOKEN?.trim()
    const response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Origin: url.origin,
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
      },
      body: line,
    })
    if (response.status === 202) return
    if (!response.ok) {
      await response.body?.cancel()
      if (expectsReply) rpcError(id, -32000, 'Kairo MCP 请求失败，HTTP ' + response.status)
      return
    }
    const result = await response.json()
    if (expectsReply) {
      if (result?.jsonrpc !== '2.0' || result.id !== id || !('result' in result || 'error' in result)) {
        return rpcError(id, -32000, 'Kairo MCP 响应无效')
      }
      write(result)
    }
  } catch {
    // 不输出异常对象、端点、请求或响应正文，避免泄露环境配置与凭据。
    const message = '无法连接 Kairo MCP，请检查服务是否已启动及端点配置。'
    if (expectsReply) rpcError(id, -32000, message)
    else process.stderr.write(message + '\n')
  }
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
for await (const line of lines) {
  if (line.trim()) await forward(line)
}
