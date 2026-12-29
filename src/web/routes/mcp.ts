import { join } from 'node:path'
import type { McpScope } from '../../mcp/auth.ts'
import { KAIRO_MCP_TOOL_META } from '../../mcp/server.ts'
import { HttpError, check, nonempty, oneOf } from '../http.ts'
import type { ApiRequest, RouteContext } from '../route-context.ts'

export function buildMcpClientSnippets(opts: {
  endpointUrl: string
  entryScript: string
  nodePath?: string
}) {
  const nodeBin = opts.nodePath || 'node'
  const entry = opts.entryScript.replaceAll('\\', '/')
  const codexToml = [
    '[mcp_servers.kairo]',
    `url = ${JSON.stringify(opts.endpointUrl)}`,
    'bearer_token_env_var = "KAIRO_MCP_TOKEN"',
  ].join('\n')

  const codexStdioToml = [
    '[mcp_servers.kairo]',
    `command = ${JSON.stringify(nodeBin)}`,
    `args = [${JSON.stringify(entry)}]`,
    'env_vars = ["KAIRO_MCP_TOKEN", "KAIRO_MCP_URL"]',
  ].join('\n')

  const jsonStdio = {
    mcpServers: {
      kairo: {
        command: nodeBin,
        args: [entry],
        env: {
          KAIRO_MCP_URL: opts.endpointUrl,
          KAIRO_MCP_TOKEN: '${KAIRO_MCP_TOKEN}',
        },
      },
    },
  }

  const jsonHttp = {
    mcpServers: {
      kairo: {
        url: opts.endpointUrl,
        headers: {
          Authorization: 'Bearer ${KAIRO_MCP_TOKEN}',
        },
      },
    },
  }

  return {
    codexHttpToml: codexToml,
    codexStdioToml,
    claudeCursorStdioJson: JSON.stringify(jsonStdio, null, 2),
    httpJson: JSON.stringify(jsonHttp, null, 2),
  }
}

export async function mcpRoutes(ctx: RouteContext, req: ApiRequest) {
  const { route, path, method, query, body } = req
  const { store, config, mcpAuth, getMcpEndpoint, options, update } = ctx
  const enabled = mcpAuth.isEnabled(k => store.getMeta(k))
  const legacySecretSet = Boolean(process.env.KAIRO_MCP_SECRET?.trim() || config.mcpSecret?.trim())
  const tokens = mcpAuth.listTokens()
  const authMode = legacySecretSet || tokens.some(t => !t.revokedAt) ? 'token' : 'local_default'
  const endpointUrl = getMcpEndpoint()
  const entryScript = join(options.appDir || process.cwd(), 'src', 'kairo-mcp.ts')

  if (route === 'GET /api/mcp/status') {
    const limitRaw = Number(query.get('limit') || 40)
    const limit = Number.isSafeInteger(limitRaw) && limitRaw >= 1 && limitRaw <= 200 ? limitRaw : 40
    return {
      enabled,
      authMode,
      legacySecretSet,
      endpointUrl,
      tokens,
      tools: KAIRO_MCP_TOOL_META,
      audit: mcpAuth.listAudit(limit),
      snippets: buildMcpClientSnippets({ endpointUrl, entryScript }),
    }
  }

  if (route === 'POST /api/mcp/toggle') {
    check(typeof body.enabled === 'boolean', '请指定 enabled 布尔值')
    mcpAuth.setEnabled((k, v, ts) => store.setMeta(k, v, ts), body.enabled)
    update('mcp')
    return { ok: true, enabled: body.enabled }
  }

  if (route === 'POST /api/mcp/tokens') {
    const label = nonempty(body.label)
    check([...label].length <= 60, '客户端名称最多 60 个字符')
    const scope: McpScope = body.scope === undefined ? 'read' : oneOf(body.scope, ['read', 'control'] as const)
    const issued = mcpAuth.createToken(label, scope)
    update('mcp')
    return { ok: true, token: issued.token, record: issued.record }
  }

  const revokeMatch = path.match(/^\/api\/mcp\/tokens\/([^/]+)$/)
  if (revokeMatch && method === 'DELETE') {
    const id = decodeURIComponent(revokeMatch[1])
    check(id.trim().length > 0 && id.length <= 120, 'Token ID 无效')
    const revoked = mcpAuth.revokeToken(id)
    if (!revoked) throw new HttpError(404, '未找到有效 Token 或已撤销')
    update('mcp')
    return { ok: true, revoked: true, id }
  }

  throw new HttpError(404, '接口不存在')
}
