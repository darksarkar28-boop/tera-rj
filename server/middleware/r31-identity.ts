import { defineEventHandler, getHeaders, getQuery, getRequestURL, setResponseStatus } from 'h3'
import { requireAuthenticatedPrincipal } from '../utils/authGuard.ts'

export default defineEventHandler((event) => {
  const path = getRequestURL(event).pathname
  if (!/^\/api\/v2\/tera_rj(?:\/|$)/i.test(path)) return
  const read = event.method === 'GET' || event.method === 'HEAD'
  const result = requireAuthenticatedPrincipal(event, read ? ['reader', 'writer', 'admin'] : ['writer', 'admin'])
  if (!result.ok) {
    setResponseStatus(event, result.statusCode)
    return { ok: false, error: result.error }
  }
  const query = getQuery(event)
  const headers = getHeaders(event)
  if (!read && !headers.authorization && !headers['x-api-key']) {
    setResponseStatus(event, 403)
    return { ok: false, error: { code: 'EXPLICIT_CREDENTIAL_REQUIRED', message: 'Use an API key or bearer session' } }
  }
  if (query.tenant_id !== undefined && query.tenant_id !== result.principal.tenantId) {
    setResponseStatus(event, 403)
    return { ok: false, error: { code: 'TENANT_MISMATCH', message: 'Tenant does not match credential' } }
  }
  event.context.principal = result.principal
  event.context.tenantId = result.principal.tenantId
  // Older feature handlers read this value directly. Supply only the verified identity.
  event.node.req.headers['x-tenant-id'] = result.principal.tenantId
})
