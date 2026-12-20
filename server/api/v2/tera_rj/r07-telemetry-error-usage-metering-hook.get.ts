import { defineEventHandler, getHeaders, getQuery, setHeader, setResponseStatus } from 'h3'
import { getDatabase } from '../../../utils/db.ts'
import { authenticateRequest } from '../../../utils/authGuard.ts'
import { getR07TelemetryMeteringService } from '../../../../telemetry/otel/r07_telemetry_error_usage_metering_hook_adapter.ts'

export default defineEventHandler((event) => {
  setHeader(event, 'Cache-Control', 'no-store')
  const headers = getHeaders(event)
  const auth = authenticateRequest(getDatabase(), headers, {
    requiredRoles: ['admin', 'writer', 'reader'],
  })

  if (!auth.ok) {
    setResponseStatus(event, auth.statusCode)
    return { ok: false, error: { code: auth.code, message: auth.message } }
  }

  const query = getQuery(event)
  const rawId = Array.isArray(query.id) ? query.id[0] : query.id
  const id = typeof rawId === 'string' && rawId.trim() ? rawId.trim() : undefined

  const service = getR07TelemetryMeteringService()
  const result = service.getOrList(auth.principal, id)
  setResponseStatus(event, result.statusCode)
  return result
})
