import { randomUUID } from 'node:crypto'
import {
  defineEventHandler,
  getHeaders,
  getQuery,
  setResponseHeader,
  setResponseStatus,
} from 'h3'
import { createErrorEnvelope } from '../../../../core/shared/r31_prod_kernel.ts'
import { getSubtitleStemUtilityService } from '../../../../media/subtitle-stem/browser_subtitle_waveform_stem_adapter.ts'
import { getDatabase } from '../../../utils/db.ts'
import { authenticateRequest } from '../../../utils/authGuard.ts'

export default defineEventHandler((event) => {
  setResponseHeader(event, 'Cache-Control', 'no-store')
  const headers = getHeaders(event)
  const correlationId: string = headers['x-correlation-id']?.trim() || randomUUID()

  const db = getDatabase()
  const auth = authenticateRequest(db, headers, { requiredRoles: ['admin', 'writer', 'reader'] })
  if (!auth.ok) {
    setResponseStatus(event, auth.statusCode)
    return {
      ok: false,
      error: createErrorEnvelope({
        code: auth.code,
        message: auth.message,
        retryable: false,
        correlation_id: correlationId,
      }),
    }
  }

  const query = getQuery(event)
  const rawId = Array.isArray(query.id) ? query.id[0] : query.id
  const id = typeof rawId === 'string' && rawId.trim() ? rawId.trim() : undefined

  const rawLimit = Array.isArray(query.limit) ? query.limit[0] : query.limit
  const parsedLimit = rawLimit !== undefined ? Number(rawLimit) : 50
  if (!Number.isFinite(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
    setResponseStatus(event, 400)
    return {
      ok: false,
      error: createErrorEnvelope({
        code: 'INVALID_LIMIT',
        message: 'Query parameter limit must be between 1 and 100',
        retryable: false,
        correlation_id: correlationId,
      }),
    }
  }

  const service = getSubtitleStemUtilityService(db)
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
  if (!result.ok) {
    return { ok: false, error: result.error }
  }
  return {
    ok: true,
    ...result.data,
    correlation_id: result.correlationId,
  }
})
