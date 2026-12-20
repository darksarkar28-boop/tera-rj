import { defineEventHandler, getHeaders, readBody, setResponseHeader, setResponseStatus } from 'h3'
import { getDatabase } from '../../../utils/db.ts'
import { authenticateRequest } from '../../../utils/authGuard.ts'
import { getR03CloudEventsBridgeService } from '../../../../integrations/n8n/r03_cloudevents_durable_workflow_bridge_adapter.ts'

export default defineEventHandler(async (event) => {
  setResponseHeader(event, 'Cache-Control', 'no-store')
  const headers = getHeaders(event)
  const auth = authenticateRequest(getDatabase(), headers, { requiredRoles: ['admin', 'writer'] })
  if (!auth.ok) {
    setResponseStatus(event, auth.statusCode)
    return { ok: false, error: { code: auth.code, message: auth.message } }
  }

  const body = await readBody(event)
  const idempotencyKey =
    headers['idempotency-key'] ||
    headers['x-idempotency-key'] ||
    (body && typeof body === 'object' && typeof (body as Record<string, unknown>).idempotency_key === 'string'
      ? String((body as Record<string, unknown>).idempotency_key)
      : '')
  const correlationId = headers['x-correlation-id']

  const service = getR03CloudEventsBridgeService()
  const result = service.createOrReplay(auth.principal, idempotencyKey, body, correlationId)
  setResponseStatus(event, result.statusCode)

  const accept = String(headers.accept ?? '').toLowerCase()
  if (accept.includes('text/event-stream')) {
    setResponseHeader(event, 'Content-Type', 'text/event-stream; charset=utf-8')
    setResponseHeader(event, 'Connection', 'keep-alive')
    const chunks: string[] = []
    if (result.ok && result.event) {
      chunks.push(`event: cloudevent\ndata: ${JSON.stringify(result.event)}\n\n`)
    }
    chunks.push(`event: ${result.ok ? 'completed' : 'error'}\ndata: ${JSON.stringify(result)}\n\n`)
    return chunks.join('')
  }

  return result
})
