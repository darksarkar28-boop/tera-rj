import { randomUUID } from 'node:crypto'
import {
  defineEventHandler,
  getHeader,
  getQuery,
  readBody,
  setResponseHeader,
  setResponseStatus,
} from 'h3'
import { createErrorEnvelope } from '../../../../core/shared/r31_prod_kernel.ts'
import { getHybridWebRtcRelayService } from '../../../../p2p/hybrid-relay/hybrid_webrtc_p2p_r2_overflow_relay_adapter.ts'

export default defineEventHandler(async (event) => {
  const correlationId = getHeader(event, 'x-correlation-id') || randomUUID()
  const query = getQuery(event)
  const tenantId = (
    (event.context?.tenantId as string | undefined) ||
    getHeader(event, 'x-tenant-id') ||
    (typeof query.tenant_id === 'string' ? query.tenant_id : '')
  ).trim()

  if (!tenantId) {
    setResponseStatus(event, 400)
    return createErrorEnvelope({
      code: 'MISSING_TENANT',
      message: 'x-tenant-id header is required',
      retryable: false,
      correlation_id: correlationId,
    })
  }

  const idempotencyKey = getHeader(event, 'idempotency-key') || undefined
  const body = await readBody(event)
  const service = getHybridWebRtcRelayService()
  const result = service.createOrReplay(body, {
    tenantId,
    idempotencyKey,
    correlationId,
  })

  if (!result.ok) {
    setResponseStatus(event, result.status)
    return result.error
  }

  const accept = getHeader(event, 'accept') || ''
  const wantsSse = (
    accept.includes('text/event-stream') ||
    query.stream === '1' ||
    query.stream === 'true' ||
    query.sse === 'true'
  )

  if (wantsSse) {
    setResponseStatus(event, result.status)
    setResponseHeader(event, 'content-type', 'text/event-stream; charset=utf-8')
    setResponseHeader(event, 'cache-control', 'no-cache, no-transform')
    setResponseHeader(event, 'connection', 'keep-alive')
    const chunks = [
      `event: cloudevent\ndata: ${JSON.stringify(result.data.event)}\n\n`,
      `event: result\ndata: ${JSON.stringify(result.data)}\n\n`,
      'event: done\ndata: {"ok":true}\n\n',
    ]
    return chunks.join('')
  }

  setResponseStatus(event, result.status)
  return result.data
})
