import { randomUUID } from 'node:crypto'
import {
  defineEventHandler,
  getHeaders,
  getQuery,
  setHeader,
  setResponseStatus,
  type H3Event,
} from 'h3'
import { getDatabase } from '../../../utils/db.ts'
import { authenticateRequest } from '../../../utils/authGuard.ts'
import { createErrorEnvelope } from '../../../../core/shared/r31_prod_kernel.ts'
import { getBrowserFileUtilityService } from '../../../../core/browser-based/browser_based_file_utility_swiss_army_adapter.ts'

export default defineEventHandler((event: H3Event) => {
  setHeader(event, 'Cache-Control', 'no-store')
  const headers = getHeaders(event)
  const correlationId = headers['x-correlation-id'] || randomUUID()

  const auth = authenticateRequest(getDatabase(), headers, {
    requiredRoles: ['admin', 'writer', 'reader'],
  })
  if (!auth.ok) {
    setResponseStatus(event, auth.statusCode)
    return createErrorEnvelope({
      code: auth.code,
      message: auth.message,
      retryable: false,
      correlation_id: correlationId,
    })
  }

  const query = getQuery(event)
  const rawId = Array.isArray(query.id) ? query.id[0] : query.id
  const id = typeof rawId === 'string' && rawId.trim() ? rawId.trim() : undefined

  const rawLimit = Array.isArray(query.limit) ? query.limit[0] : query.limit
  const parsedLimit = rawLimit !== undefined ? Number(rawLimit) : 50
  if (!Number.isFinite(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
    setResponseStatus(event, 400)
    return createErrorEnvelope({
      code: 'INVALID_LIMIT',
      message: 'Query parameter limit must be between 1 and 100',
      retryable: false,
      correlation_id: correlationId,
    })
  }

  const service = getBrowserFileUtilityService()
  const result = service.getOrList(
    {
      tenantId: auth.principal.tenantId,
      actorId: auth.principal.actorId,
      correlationId,
    },
    id,
    parsedLimit,
  )

  setResponseStatus(event, result.statusCode)
  return result.ok ? result.data : result.error
})
