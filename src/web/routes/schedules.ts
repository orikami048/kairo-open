import { HttpError } from '../http.ts'
import type { RouteContext, ApiRequest } from '../route-context.ts'

export async function schedulesRoutes(ctx: RouteContext, req: ApiRequest) {
  const { route, path, method, query, body } = req
  const { owner, schedules, schedulesChanged } = ctx
  switch (route) {
    case 'GET /api/schedules': return { schedules: schedules.list(owner) }
    case 'GET /api/schedules/runs': return { runs: schedules.listRuns(owner, query.get('scheduleId') || undefined, 50) }
    case 'POST /api/schedules': {
      const schedule = schedules.create(owner, body)
      schedulesChanged()
      return { schedule }
    }
  }
  const scheduled = path.match(/^\/api\/schedules\/([^/]+)$/)
  if (scheduled && (method === 'PATCH' || method === 'DELETE')) {
    if (method === 'DELETE') {
      schedules.remove(owner, scheduled[1])
      schedulesChanged()
      return {ok:true}
    }
    const result = {schedule:schedules.update(owner, scheduled[1], body)}
    schedulesChanged()
    return result
  }
  throw new HttpError(404, '接口不存在')
}
