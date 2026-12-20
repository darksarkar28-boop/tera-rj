import { randomUUID } from 'node:crypto'
import { createErrorEnvelope } from '../../../../core/shared/r31_prod_kernel.ts'
import { getByoBucketService } from '../../../../storage/byo-bucket/bring_your_own_bucket_adapter.ts'

export default defineEventHandler(async (event) => {
  const query = getQuery(event)
  const body = (await readBody(event).catch(() => ({}))) as Record<string, unknown>
  const tenantId = String(getHeader(event, 'x-tenant-id') || query.tenant_id || 'default').trim()
  const correlationId = String(getHeader(event, 'x-correlation-id') || randomUUID())
  const id = String(
    (typeof query.id === 'string' ? query.id : '')
    || (typeof body?.id === 'string' ? body.id : ''),
  ).trim()

  setHeader(event, 'x-correlation-id', correlationId)

  if (!id) {
    setResponseStatus(event, 400)
    return createErrorEnvelope({
      code: 'VALIDATION_ERROR',
      message: 'Missing required record id',
      retryable: false,
      correlation_id: correlationId,
    })
  }

  const service = getByoBucketService()
  const res = service.updateRecord(tenantId, id, body, correlationId)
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
    record: res.data.record,
    event: res.data.event,
  }
})
