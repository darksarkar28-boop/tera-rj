import { randomUUID } from 'node:crypto'
import { defineEventHandler, getHeaders, readBody, setHeader, setResponseStatus } from 'h3'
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

  const body = await readBody(event)
  const idempotencyKey =
    readHeaderValue(headers, 'idempotency-key') ??
    readHeaderValue(headers, 'x-idempotency-key') ??
    randomUUID()
  const correlationId = readHeaderValue(headers, 'x-correlation-id')

  const service = getR07TelemetryMeteringService()
  const result = service.createOrReplay(auth.principal, idempotencyKey, body, correlationId)
  setResponseStatus(event, result.statusCode)

  const accept = readHeaderValue(headers, 'accept') ?? ''
  if (accept.toLowerCase().includes('text/event-stream')) {
    setHeader(event, 'Content-Type', 'text/event-stream; charset=utf-8')
    setHeader(event, 'Connection', 'keep-alive')
    const eventName = result.ok ? 'telemetry.metered' : 'telemetry.error'
    return `event: ${eventName}\ndata: ${JSON.stringify(result)}\n\n`
  }

  return result
})
