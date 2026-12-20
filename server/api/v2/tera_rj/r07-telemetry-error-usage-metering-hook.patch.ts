import { defineEventHandler, getHeaders, getQuery, readBody, setHeader, setResponseStatus } from 'h3'
import { getDatabase } from '../../../utils/db.ts'
import { authenticateRequest } from '../../../utils/authGuard.ts'
import { getR07TelemetryMeteringService } from '../../../../telemetry/otel/r07_telemetry_error_usage_metering_hook_adapter.ts'

function readHeaderValue(headers: Record<string, string | undefined>, name: string): string | undefined {
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === name.toLowerCase() && typeof v === 'string' && v.trim()) {
      return v.trim()
    }
  }
  return undefined
}

export default defineEventHandler(async (event) => {
  setHeader(event, 'Cache-Control', 'no-store')
  const headers = getHeaders(event)
  const auth = authenticateRequest(getDatabase(), headers, {
    requiredRoles: ['admin', 'writer'],
  })

  if (!auth.ok) {
    setResponseStatus(event, auth.statusCode)
    return { ok: false, error: { code: auth.code, message: auth.message } }
  }

  const query = getQuery(event)
  const body = (await readBody(event)) as Record<string, unknown> | null
  const rawId = Array.isArray(query.id) ? query.id[0] : query.id
  const id =
    (typeof rawId === 'string' && rawId.trim() ? rawId.trim() : undefined) ??
    (body && typeof body.id === 'string' && body.id.trim() ? body.id.trim() : undefined)

  if (!id) {
    setResponseStatus(event, 400)
    return { ok: false, error: { code: 'VALIDATION_ERROR', message: 'Missing required id parameter' } }
  }

  const correlationId = readHeaderValue(headers, 'x-correlation-id')
  const service = getR07TelemetryMeteringService()
  const result = service.updateOptimistic(auth.principal, id, body, correlationId)
  setResponseStatus(event, result.statusCode)
  return result
})
