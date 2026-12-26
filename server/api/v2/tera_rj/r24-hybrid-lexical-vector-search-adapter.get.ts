import { defineEventHandler, getHeaders, getQuery, setResponseHeader, setResponseStatus } from 'h3'
import { getDatabase } from '../../../utils/db.ts'
import { authenticateRequest } from '../../../utils/authGuard.ts'
import { getR24HybridSearchAdapterService } from '../../../../search/meili/r24_hybrid_lexical_vector_search_adapter_adapter.ts'

export default defineEventHandler((event) => {
  setResponseHeader(event, 'Cache-Control', 'no-store')
  const headers = getHeaders(event)
  const auth = authenticateRequest(getDatabase(), headers, {
    requiredRoles: ['admin', 'writer', 'reader'],
  })
  if (!auth.ok) {
    setResponseStatus(event, auth.statusCode)
    return { ok: false, error: { code: auth.code, message: auth.message } }
  }

  const query = getQuery(event)
  const rawId = query.id
  const id = typeof rawId === 'string' && rawId.trim() ? rawId.trim() : undefined

  const service = getR24HybridSearchAdapterService()
  const result = service.getOrList(auth.principal, id)
  setResponseStatus(event, result.statusCode)
  return result
})
