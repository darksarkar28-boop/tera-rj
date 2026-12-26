import { randomUUID } from 'node:crypto'
import { defineEventHandler, getHeaders, getQuery, readBody, setResponseHeader, setResponseStatus } from 'h3'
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

  const query = getQuery(event)
  const body: unknown = await readBody(event)
  const bodyObj = body && typeof body === 'object' ? (body as Record<string, unknown>) : null
  const rawId = typeof query.id === 'string' ? query.id : typeof bodyObj?.id === 'string' ? bodyObj.id : ''
  const id = rawId.trim()
  if (!id) {
    setResponseStatus(event, 400)
    return { ok: false, error: { code: 'MISSING_ID', message: 'Missing checkpoint id' } }
  }

  const correlationId = headers['x-correlation-id'] || randomUUID()
  const service = getR24HybridSearchAdapterService()
  const result = service.updateOptimistic(auth.principal, id, body, correlationId)
  setResponseStatus(event, result.statusCode)
  return result
})
