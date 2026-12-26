import { randomUUID } from 'node:crypto'
import {
  defineEventHandler,
  getHeader,
  getHeaders,
  readBody,
  setResponseHeader,
  setResponseStatus,
} from 'h3'
import { getDatabase } from '../../../utils/db.ts'
import { authenticateRequest } from '../../../utils/authGuard.ts'
import { createErrorEnvelope } from '../../../../core/shared/r31_prod_kernel.ts'
import { getBatchLinkVerificationService } from '../../../../core/batch/batch_link_verification_metadata_ui_adapter.ts'

export default defineEventHandler(async (event) => {
  setResponseHeader(event, 'Cache-Control', 'no-store')
  const corrId = getHeader(event, 'x-correlation-id')?.trim() || randomUUID()

  const auth = authenticateRequest(getDatabase(), getHeaders(event), {
    requiredRoles: ['admin', 'writer'],
  })
  if (!auth.ok) {
    setResponseStatus(event, auth.statusCode)
    return {
      ok: false,
      error: createErrorEnvelope({
        code: auth.code,
        message: auth.message,
        retryable: false,
        correlation_id: corrId,
      }),
    }
  }

  const idempotencyKey =
    getHeader(event, 'idempotency-key')?.trim() ||
    getHeader(event, 'x-idempotency-key')?.trim() ||
    ''
  const body = await readBody(event)
  const result = getBatchLinkVerificationService().createOrReplay(
    auth.principal,
    idempotencyKey,
    body,
    corrId,
  )

  setResponseStatus(event, result.statusCode)

  const accept = getHeader(event, 'accept') || ''
  if (accept.includes('text/event-stream')) {
    setResponseHeader(event, 'Content-Type', 'text/event-stream; charset=utf-8')
    setResponseHeader(event, 'Connection', 'keep-alive')
    if (!result.ok) {
      return `event: error\ndata: ${JSON.stringify(result)}\n\n`
    }
    const eventName = result.payload?.degraded_fallback_used ? 'degraded_fallback' : 'verified'
    return (
      `event: ${eventName}\ndata: ${JSON.stringify({
        ok: true,
        record: result.record,
        payload: result.payload,
        event: result.event,
        replayed: result.replayed,
      })}\n\n` +
      `event: complete\ndata: ${JSON.stringify({
        ok: true,
        id: result.record?.id ?? null,
        status: result.record?.status ?? null,
      })}\n\n`
    )
  }

  return result
})
