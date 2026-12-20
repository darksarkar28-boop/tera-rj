import { randomUUID } from 'node:crypto'
import {
  defineEventHandler,
  getHeaders,
  readBody,
  setHeader,
  setResponseStatus,
  type H3Event,
} from 'h3'
import { getDatabase } from '../../../utils/db.ts'
import { authenticateRequest } from '../../../utils/authGuard.ts'
import { createErrorEnvelope } from '../../../../core/shared/r31_prod_kernel.ts'
import { getBrowserFileUtilityService } from '../../../../core/browser-based/browser_based_file_utility_swiss_army_adapter.ts'

export default defineEventHandler(async (event: H3Event) => {
  setHeader(event, 'Cache-Control', 'no-store')
  const headers = getHeaders(event)
  const correlationId = headers['x-correlation-id'] || randomUUID()

  const auth = authenticateRequest(getDatabase(), headers, {
    requiredRoles: ['admin', 'writer'],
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

  let body: unknown
  try {
    body = await readBody(event)
  } catch {
    setResponseStatus(event, 400)
    return createErrorEnvelope({
      code: 'INVALID_JSON',
      message: 'Malformed JSON request body',
      retryable: false,
      correlation_id: correlationId,
    })
  }

  const idempotencyKey = headers['idempotency-key'] || headers['x-idempotency-key']
  const service = getBrowserFileUtilityService()
  const result = service.create(
    {
      tenantId: auth.principal.tenantId,
      actorId: auth.principal.actorId,
      correlationId,
      idempotencyKey,
    },
    body,
  )

  setResponseStatus(event, result.statusCode)
  return result.ok ? result.data : result.error
})
