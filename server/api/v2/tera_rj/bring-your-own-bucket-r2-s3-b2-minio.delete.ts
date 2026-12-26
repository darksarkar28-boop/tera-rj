import { randomUUID } from 'node:crypto'
import { createErrorEnvelope } from '../../../../core/shared/r31_prod_kernel.ts'
import { getByoBucketService } from '../../../../storage/byo-bucket/bring_your_own_bucket_adapter.ts'

export default defineEventHandler((event) => {
  const query = getQuery(event)
  const tenantId = String(getHeader(event, 'x-tenant-id') || query.tenant_id || 'default').trim()
  const correlationId = String(getHeader(event, 'x-correlation-id') || randomUUID())
  const id = typeof query.id === 'string' ? query.id.trim() : ''

  setHeader(event, 'x-correlation-id', correlationId)

  if (!id) {
    setResponseStatus(event, 400)
    return createErrorEnvelope({
      code: 'VALIDATION_ERROR',
      message: 'Missing required query parameter: id',
      retryable: false,
      correlation_id: correlationId,
    })
  }

  const service = getByoBucketService()
  const res = service.deleteRecord(tenantId, id, correlationId)
  setResponseStatus(event, res.statusCode)
  if (!res.ok) {
    return createErrorEnvelope({
      code: res.code,
      message: res.message,
      retryable: res.retryable,
      degraded_fallback_used: res.degradedFallbackUsed,
      correlation_id: res.correlationId,
      details: res.details,
    })
  }

  return {
    ok: true,
    correlation_id: res.correlationId,
    deleted: res.data.deleted,
    id: res.data.id,
  }
})
