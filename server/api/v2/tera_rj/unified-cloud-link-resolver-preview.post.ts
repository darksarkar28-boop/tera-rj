import { authenticateRequest } from '../../../../server/utils/authGuard.ts'
import { getDatabase } from '../../../../server/utils/db.ts'
import { F01_ENTITY, F01_EVENT_TYPE } from '../../../../core/unified/unified_cloud_link_resolver_preview_schema.ts'
import { getUnifiedCloudLinkResolverPreviewService } from '../../../../core/unified/unified_cloud_link_resolver_preview_adapter.ts'
import { SCHEMA_VERSION } from '../../../../core/shared/r31_prod_kernel.ts'

export default defineEventHandler(async (event) => {
  setHeader(event, 'Cache-Control', 'no-store')
  const auth = authenticateRequest(getDatabase(), getHeaders(event), { requiredRoles: ['admin', 'writer'] })
  if (!auth.ok) {
    setResponseStatus(event, auth.statusCode)
    return { error: { code: auth.code, message: auth.message, retryable: false, degraded_fallback_used: false } }
  }

  const body = await readBody(event).catch(() => null)
  const idempotencyKey = getHeader(event, 'idempotency-key')
  const correlationId = getHeader(event, 'x-correlation-id')
  const service = getUnifiedCloudLinkResolverPreviewService()
  const result = service.createOrReplay(auth.principal, idempotencyKey, body, correlationId)

  const wantsSse = (getHeader(event, 'accept') || '').includes('text/event-stream') || getQuery(event).stream === 'true'
  if (wantsSse && result.ok && result.events) {
    setResponseStatus(event, result.statusCode)
    setHeader(event, 'Content-Type', 'text/event-stream; charset=utf-8')
    const frames = result.events.map((evt) => `event: ${F01_EVENT_TYPE}\nid: ${evt.id}\ndata: ${JSON.stringify(evt)}\n\n`).join('')
    return frames
  }

  setResponseStatus(event, result.statusCode)
  if (!result.ok) return { error: result.error }
  setHeader(event, 'X-Idempotency-Replay', result.replayed ? 'true' : 'false')
  return {
    entity: F01_ENTITY,
    schema_version: SCHEMA_VERSION,
    replayed: result.replayed,
    record: result.record,
    payload: result.payload,
    events: result.events,
  }
})
