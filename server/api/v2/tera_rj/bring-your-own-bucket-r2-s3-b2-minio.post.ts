import { randomUUID } from 'node:crypto'
import { createErrorEnvelope } from '../../../../core/shared/r31_prod_kernel.ts'
import { getByoBucketService } from '../../../../storage/byo-bucket/bring_your_own_bucket_adapter.ts'

function formatSse(eventName: string, data: unknown): string {
  return `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`
}

export default defineEventHandler(async (event) => {
  const query = getQuery(event)
  const accept = String(getHeader(event, 'accept') || '')
  const wantsSse = accept.includes('text/event-stream') || query.stream === 'true'
  const tenantId = String(getHeader(event, 'x-tenant-id') || query.tenant_id || 'default').trim()
  const correlationId = String(getHeader(event, 'x-correlation-id') || randomUUID())
  const body = (await readBody(event).catch(() => ({}))) as Record<string, unknown>
  const idempotencyKey = String(
    getHeader(event, 'x-idempotency-key')
    || (typeof body?.idempotency_key === 'string' ? body.idempotency_key : '')
    || randomUUID(),
  ).trim()

  setHeader(event, 'x-correlation-id', correlationId)
  const service = getByoBucketService()
  const res = service.createOrReplay(tenantId, idempotencyKey, body, correlationId)

  if (wantsSse) {
    setHeader(event, 'content-type', 'text/event-stream; charset=utf-8')
    setHeader(event, 'cache-control', 'no-cache, no-transform')
    setHeader(event, 'connection', 'keep-alive')

    if (!res.ok) {
      setResponseStatus(event, res.statusCode)
      const errPayload = createErrorEnvelope({
        code: res.code,
        message: res.message,
        retryable: res.retryable,
        degraded_fallback_used: res.degradedFallbackUsed,
        correlation_id: res.correlationId,
        details: res.details,
      })
      return formatSse('error', errPayload)
    }

    setResponseStatus(event, res.statusCode)
    const chunks = [
      formatSse('status', {
        status: res.data.record.status,
        replayed: res.data.replayed,
        id: res.data.record.id,
        correlation_id: res.correlationId,
      }),
      formatSse('event', res.data.event),
      formatSse('done', {
        ok: true,
        replayed: res.data.replayed,
        record: res.data.record,
      }),
    ]
    return chunks.join('')
  }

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
    replayed: res.data.replayed,
    record: res.data.record,
    event: res.data.event,
  }
})
