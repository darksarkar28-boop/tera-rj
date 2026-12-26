import { defineEventHandler, getHeader, getHeaders, readBody, setHeader, setResponseStatus } from 'h3'
import { createErrorEnvelope } from '../../../../core/shared/r31_prod_kernel.ts'
import { getDatabase } from '../../../utils/db.ts'
import { authenticateRequest } from '../../../utils/authGuard.ts'
import { getR22RebacIsolationService } from '../../../../auth/rebac/r22_authzed_rebac_tenant_isolation_adapter.ts'

export default defineEventHandler(async (event) => {
  setHeader(event, 'Cache-Control', 'no-store')
  const auth = authenticateRequest(getDatabase(), getHeaders(event), { requiredRoles: ['admin', 'writer'] })
  if (!auth.ok) {
    setResponseStatus(event, auth.statusCode)
    return {
      ok: false,
      error: createErrorEnvelope({ code: auth.code, message: auth.message, retryable: false }),
    }
  }

  const idempotencyKey = getHeader(event, 'idempotency-key') || getHeader(event, 'x-idempotency-key') || ''
  const correlationId = getHeader(event, 'x-correlation-id') || undefined
  const body = await readBody(event)
  const service = getR22RebacIsolationService()
  const result = service.createOrReplay(auth.principal, idempotencyKey, body, correlationId)
  setResponseStatus(event, result.statusCode)

  const accept = getHeader(event, 'accept') || ''
  if (accept.includes('text/event-stream')) {
    setHeader(event, 'Content-Type', 'text/event-stream; charset=utf-8')
    setHeader(event, 'Cache-Control', 'no-store')
    setHeader(event, 'Connection', 'keep-alive')
    const eventName = result.ok ? 'rebac.tuple.persisted' : 'rebac.tuple.error'
    return `event: ${eventName}\ndata: ${JSON.stringify(result)}\n\nevent: done\ndata: ${JSON.stringify({ ok: result.ok })}\n\n`
  }

  return result
})
