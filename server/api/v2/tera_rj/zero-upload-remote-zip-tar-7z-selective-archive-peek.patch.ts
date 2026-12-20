import { randomUUID } from 'node:crypto'
import {
  defineEventHandler,
  getHeaders,
  getQuery,
  readBody,
  setResponseHeader,
  setResponseStatus,
} from 'h3'
import { createErrorEnvelope } from '../../../../core/shared/r31_prod_kernel.ts'
import { getRemoteArchivePeekService } from '../../../../media/archive-peek/remote_archive_selective_peek_adapter.ts'
import { getDatabase } from '../../../utils/db.ts'
import { authenticateRequest } from '../../../utils/authGuard.ts'

export default defineEventHandler(async (event) => {
  setResponseHeader(event, 'Cache-Control', 'no-store')
  const headers = getHeaders(event)
  const correlationId: string = headers['x-correlation-id']?.trim() || randomUUID()

  const db = getDatabase()
  const auth = authenticateRequest(db, headers, { requiredRoles: ['admin', 'writer'] })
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

  let body: unknown
  try {
    body = await readBody(event)
  } catch {
    setResponseStatus(event, 400)
    return {
      ok: false,
      error: createErrorEnvelope({
        code: 'INVALID_JSON',
        message: 'Request body must be valid JSON',
        retryable: false,
        correlation_id: correlationId,
      }),
    }
  }

  const query = getQuery(event)
  const bodyObj = body && typeof body === 'object' ? (body as Record<string, unknown>) : null
  const id =
    (typeof query.id === 'string' && query.id.trim()) ||
    (bodyObj && typeof bodyObj.id === 'string' && bodyObj.id.trim()) ||
    ''

  if (!id) {
    setResponseStatus(event, 400)
    return {
      ok: false,
      error: createErrorEnvelope({
        code: 'MISSING_RECORD_ID',
        message: 'Record id is required via query or body',
        retryable: false,
        correlation_id: correlationId,
      }),
    }
  }

  const service = getRemoteArchivePeekService(db)
  const result = service.update(
    {
      tenantId: auth.principal.tenantId,
      actorId: auth.principal.actorId,
      correlationId,
    },
    id,
    body,
  )

  setResponseStatus(event, result.statusCode)
  if (!result.ok) {
    return { ok: false, error: result.error }
  }
  return {
    ok: true,
    ...result.data,
    event: result.event,
    correlation_id: result.correlationId,
  }
})
