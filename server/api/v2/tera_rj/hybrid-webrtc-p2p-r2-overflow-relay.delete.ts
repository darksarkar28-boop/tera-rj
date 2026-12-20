import { randomUUID } from 'node:crypto'
import { defineEventHandler, getHeader, getQuery, setResponseStatus } from 'h3'
import { createErrorEnvelope } from '../../../../core/shared/r31_prod_kernel.ts'
import { getHybridWebRtcRelayService } from '../../../../p2p/hybrid-relay/hybrid_webrtc_p2p_r2_overflow_relay_adapter.ts'

export default defineEventHandler((event) => {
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

  const id = typeof query.id === 'string' ? query.id.trim() : ''
  if (!id) {
    setResponseStatus(event, 400)
    return createErrorEnvelope({
      code: 'MISSING_ID',
      message: 'Relay record id is required',
      retryable: false,
      correlation_id: correlationId,
    })
  }

  const service = getHybridWebRtcRelayService()
  const result = service.deleteRecord(tenantId, id, correlationId)
  setResponseStatus(event, result.status)
  return result.ok ? result.data : result.error
})
