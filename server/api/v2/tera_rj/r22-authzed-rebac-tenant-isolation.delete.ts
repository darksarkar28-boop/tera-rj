import { defineEventHandler, getHeader, getHeaders, getQuery, setHeader, setResponseStatus } from 'h3'
import { createErrorEnvelope } from '../../../../core/shared/r31_prod_kernel.ts'
import { getDatabase } from '../../../utils/db.ts'
import { authenticateRequest } from '../../../utils/authGuard.ts'
import { getR22RebacIsolationService } from '../../../../auth/rebac/r22_authzed_rebac_tenant_isolation_adapter.ts'

export default defineEventHandler((event) => {
  setHeader(event, 'Cache-Control', 'no-store')
  const auth = authenticateRequest(getDatabase(), getHeaders(event), { requiredRoles: ['admin', 'writer'] })
  if (!auth.ok) {
    setResponseStatus(event, auth.statusCode)
    return {
      ok: false,
      error: createErrorEnvelope({ code: auth.code, message: auth.message, retryable: false }),
    }
  }

  const query = getQuery(event)
  const id = typeof query.id === 'string' && query.id.trim() ? query.id.trim() : ''
  const correlationId = getHeader(event, 'x-correlation-id') || undefined
  if (!id) {
    setResponseStatus(event, 400)
    return {
      ok: false,
      error: createErrorEnvelope({
        code: 'MISSING_ID',
        message: 'Record id is required',
        retryable: false,
        correlation_id: correlationId,
      }),
    }
  }

  const service = getR22RebacIsolationService()
  const result = service.softDelete(auth.principal, id, correlationId)
  setResponseStatus(event, result.statusCode)
  return result
})
