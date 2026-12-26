import { randomUUID } from 'node:crypto'
import {
  defineEventHandler,
  getHeaders,
  readBody,
  setResponseHeader,
  setResponseStatus,
} from 'h3'
import { createErrorEnvelope } from '../../../../core/shared/r31_prod_kernel.ts'
import { getMulticloudS2sCopyService } from '../../../../relay/s2s-copy/multicloud_s2s_copy_adapter.ts'
import { authenticateRequest } from '../../../utils/authGuard.ts'
import { getDatabase } from '../../../utils/db.ts'

export default defineEventHandler(async (event) => {
  setResponseHeader(event, 'Cache-Control', 'no-store')
  const headers = getHeaders(event)
  const correlationId = headers['x-correlation-id']?.trim() || randomUUID()
  setResponseHeader(event, 'x-correlation-id', correlationId)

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

  const bodyObj = body && typeof body === 'object' ? (body as Record<string, unknown>) : null
  const idempotencyKey = (
    headers['x-idempotency-key']?.trim()
    || headers['idempotency-key']?.trim()
    || (typeof bodyObj?.idempotency_key === 'string' ? bodyObj.idempotency_key.trim() : '')
    || randomUUID()
  )

  const service = getMulticloudS2sCopyService(db)
  const result = service.createOrReplay(auth.principal, idempotencyKey, body, correlationId)
  setResponseStatus(event, result.statusCode)
  if (!result.ok) {
    return { ok: false, error: result.error }
  }
  return {
    ok: true,
    correlation_id: result.correlationId,
    replayed: result.data.replayed,
    record: result.data.record,
    payload: result.data.payload,
    event: result.event,
  }
})
