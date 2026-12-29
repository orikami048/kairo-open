import { HttpError, check } from '../http.ts'
import type { ApiRequest, RouteContext } from '../route-context.ts'

export async function licenseRoutes(ctx: RouteContext, req: ApiRequest) {
  const { route, body } = req
  const { license, updater, onLicenseUnlocked, update } = ctx

  switch (route) {
    case 'GET /api/license/status':
      return { ok: true, license: license.publicStatus(), update: updater.snapshot() }

    case 'POST /api/license/activate': {
      check(typeof body.licenseKey === 'string' && body.licenseKey.trim().length > 0, '请输入授权码')
      const replaceDeviceId = typeof body.replaceDeviceId === 'string' && body.replaceDeviceId.trim()
        ? body.replaceDeviceId.trim()
        : undefined
      const res = await license.activate(body.licenseKey, replaceDeviceId)
      if (res.ok && license.isLicensed()) {
        await onLicenseUnlocked()
      }
      update('license')
      return res
    }

    case 'POST /api/license/check': {
      const res = await license.checkOnline()
      update('license')
      return res
    }

    case 'POST /api/license/unbind': {
      check(body.confirm === true, '请确认要解绑本机授权')
      const res = await license.selfUnbind()
      update('license')
      return res
    }

    case 'GET /api/updates/status':
      return { ok: true, update: updater.snapshot() }

    case 'POST /api/updates/check': {
      const res = await updater.checkAndStage({ manual: true })
      update('app-update')
      return res
    }
  }

  throw new HttpError(404, '接口不存在')
}
