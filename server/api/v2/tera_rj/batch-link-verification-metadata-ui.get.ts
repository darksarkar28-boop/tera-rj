import { randomUUID } from 'node:crypto'
import {
  defineEventHandler,
  getHeader,
  getHeaders,
  getQuery,
  setResponseHeader,
  setResponseStatus,
} from 'h3'
import { getDatabase } from '../../../utils/db.ts'
import { authenticateRequest } from '../../../utils/authGuard.ts'
import { createErrorEnvelope } from '../../../../core/shared/r31_prod_kernel.ts'
import { getBatchLinkVerificationService } from '../../../../core/batch/batch_link_verification_metadata_ui_adapter.ts'

export default defineEventHandler((event) => {
  setResponseHeader(event, 'Cache-Control', 'no-store')
  const corrId = getHeader(event, 'x-correlation-id')?.trim() || randomUUID()

  const auth = authenticateRequest(getDatabase(), getHeaders(event), {
    requiredRoles: ['admin', 'writer', 'reader'],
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

  const query = getQuery(event)
  const rawId = Array.isArray(query.id) ? query.id[0] : query.id
  const id = typeof rawId === 'string' && rawId.trim() ? rawId.trim() : undefined

  const result = getBatchLinkVerificationService().getOrList(auth.principal, id)
  setResponseStatus(event, result.statusCode)
  return result
})
