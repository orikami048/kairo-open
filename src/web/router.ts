import { extensionRoutes } from './routes/extensions.ts'
import { HttpError } from './http.ts'
import type { Body } from './http.ts'
import type { RouteContext, ApiRequest } from './route-context.ts'
import { conversationsRoutes } from './routes/conversations.ts'
import { agentsRoutes } from './routes/agents.ts'
import { channelsRoutes } from './routes/channels.ts'
import { memoryRoutes } from './routes/memory.ts'
import { operationsRoutes } from './routes/operations.ts'
import { staffRoutes } from './routes/staff.ts'
import { dispatchRoutes } from './routes/dispatch.ts'
import { cardsRoutes } from './routes/cards.ts'
import { schedulesRoutes } from './routes/schedules.ts'
import { licenseRoutes } from './routes/license.ts'
import { specialistsRoutes } from './routes/specialists.ts'
import { mcpRoutes } from './routes/mcp.ts'
import { wecomRoutes } from './routes/wecom.ts'

const routes: Record<string, (ctx: RouteContext, req: ApiRequest) => Promise<unknown>> = {
  conversations: conversationsRoutes, chat: conversationsRoutes,
  specialists: specialistsRoutes,
  extensions: extensionRoutes, agents: agentsRoutes, models: agentsRoutes, config: agentsRoutes,
  weixin: channelsRoutes, feishu: channelsRoutes, connection: channelsRoutes, heartbeat: channelsRoutes,
  knowledge: memoryRoutes, memory: memoryRoutes, tags: memoryRoutes, automations: memoryRoutes,
  state: operationsRoutes, health: operationsRoutes, outbox: operationsRoutes, recovery: operationsRoutes, system: operationsRoutes,
  people: staffRoutes, staff: staffRoutes,
  dispatches: dispatchRoutes,
  cards: cardsRoutes, approvals: cardsRoutes, finance: cardsRoutes,
  schedules: schedulesRoutes,
  license: licenseRoutes, updates: licenseRoutes,
  mcp: mcpRoutes,
  wecom: wecomRoutes,
}

export function dispatch(ctx: RouteContext, method: string, path: string, query: URLSearchParams, body: Body) {
  const key = path.split('/')[2]
  if (!Object.hasOwn(routes, key)) throw new HttpError(404, '接口不存在')
  return routes[key](ctx, { method, path, query, body, route: method + ' ' + path })
}
