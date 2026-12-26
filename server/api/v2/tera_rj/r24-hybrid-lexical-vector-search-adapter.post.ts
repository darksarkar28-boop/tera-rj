import { randomUUID } from 'node:crypto'
import { defineEventHandler, getHeaders, readBody, setResponseHeader, setResponseStatus } from 'h3'
import { getDatabase } from '../../../utils/db.ts'
import { authenticateRequest } from '../../../utils/authGuard.ts'
import { getR24HybridSearchAdapterService } from '../../../../search/meili/r24_hybrid_lexical_vector_search_adapter_adapter.ts'

export default defineEventHandler(async (event) => {
  setResponseHeader(event, 'Cache-Control', 'no-store')
  const headers = getHeaders(event)
  const auth = authenticateRequest(getDatabase(), headers, {
    requiredRoles: ['admin', 'writer'],
  })
  if (!auth.ok) {
    setResponseStatus(event, auth.statusCode)
    return { ok: false, error: { code: auth.code, message: auth.message } }
  }

  const body: unknown = await readBody(event)
  const idempotencyKey = headers['idempotency-key'] || randomUUID()
  const correlationId = headers['x-correlation-id'] || randomUUID()

  const service = getR24HybridSearchAdapterService()
  const result = service.createOrReplay(auth.principal, idempotencyKey, body, correlationId)
  setResponseStatus(event, result.statusCode)

  const accept = String(headers.accept ?? '')
  if (accept.includes('text/event-stream')) {
    setResponseHeader(event, 'Content-Type', 'text/event-stream; charset=utf-8')
    setResponseHeader(event, 'Connection', 'keep-alive')
    const eventName = result.ok ? 'hybrid_search_result' : 'error'
    return `event: ${eventName}\ndata: ${JSON.stringify(result)}\n\n`
  }

  return result
})
