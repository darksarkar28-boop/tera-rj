import { defineEventHandler, getHeader, getHeaders, getQuery, setHeader, setResponseStatus } from 'h3'
import { getSandboxedPluginRuntimeService } from '../../../../plugins/runtime/sandboxed_plugin_marketplace_hook_runtime_adapter.ts'
import { authenticateRequest } from '../../../utils/authGuard.ts'
import { getDatabase } from '../../../utils/db.ts'

export default defineEventHandler((event) => {
  setHeader(event, 'Cache-Control', 'no-store')
  const auth = authenticateRequest(getDatabase(), getHeaders(event), { requiredRoles: ['admin', 'writer', 'reader'] })
  if (!auth.ok) {
    setResponseStatus(event, auth.statusCode)
    return { ok: false, error: { code: auth.code, message: auth.message } }
  }
  const query = getQuery(event)
  const id = typeof query.id === 'string' && query.id.trim().length > 0 ? query.id.trim() : undefined
  const result = getSandboxedPluginRuntimeService().getOrList(auth.principal, id, getHeader(event, 'x-correlation-id'))
  setResponseStatus(event, result.statusCode)
  return result
})
