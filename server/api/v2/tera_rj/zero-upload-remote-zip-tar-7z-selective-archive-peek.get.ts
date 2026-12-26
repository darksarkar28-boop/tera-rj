import { randomUUID } from 'node:crypto'
import {
  defineEventHandler,
  getHeaders,
  getQuery,
  setResponseHeader,
  setResponseStatus,
} from 'h3'
import { createErrorEnvelope } from '../../../../core/shared/r31_prod_kernel.ts'
import { getRemoteArchivePeekService } from '../../../../media/archive-peek/remote_archive_selective_peek_adapter.ts'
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
  const id = typeof query.id === 'string' && query.id.trim() ? query.id.trim() : undefined
  const rawLimit = typeof query.limit === 'string' ? Number(query.limit) : undefined
  if (rawLimit !== undefined && (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 100)) {
    setResponseStatus(event, 400)
    return {
      ok: false,
      error: createErrorEnvelope({
        code: 'VALIDATION_ERROR',
        message: 'Query parameter limit must be an integer between 1 and 100',
        retryable: false,
        correlation_id: correlationId,
      }),
    }
  }

  const service = getRemoteArchivePeekService(db)
  const result = service.getOrList(
    {
      tenantId: auth.principal.tenantId,
      actorId: auth.principal.actorId,
      correlationId,
    },
    { id, limit: rawLimit },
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
