import { randomUUID } from 'node:crypto'
import {
  defineEventHandler,
  getHeaders,
  readBody,
  setResponseHeader,
  setResponseStatus,
} from 'h3'
import { createErrorEnvelope } from '../../../../core/shared/r31_prod_kernel.ts'
import { getSubtitleStemUtilityService } from '../../../../media/subtitle-stem/browser_subtitle_waveform_stem_adapter.ts'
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

  const idempotencyKey = headers['x-idempotency-key']?.trim() || headers['idempotency-key']?.trim()
  const service = getSubtitleStemUtilityService(db)
  const result = service.create(
    {
      tenantId: auth.principal.tenantId,
      actorId: auth.principal.actorId,
      idempotencyKey,
      correlationId,
    },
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
