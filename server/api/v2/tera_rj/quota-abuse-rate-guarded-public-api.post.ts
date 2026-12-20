import { authenticateRequest } from '../../../../server/utils/authGuard.ts'
import { getDatabase } from '../../../../server/utils/db.ts'
import { F05_ENTITY, F05_EVENT_TYPE } from '../../../../core/quota/quota_abuse_rate_guarded_public_api_schema.ts'
import { getQuotaAbuseRateGuardedApiService } from '../../../../core/quota/quota_abuse_rate_guarded_public_api_adapter.ts'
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
  const result = getQuotaAbuseRateGuardedApiService().createOrReplay(auth.principal, idempotencyKey, body, correlationId)

  const wantsSse = (getHeader(event, 'accept') || '').includes('text/event-stream') || getQuery(event).stream === 'true'
  if (wantsSse && result.ok && result.events) {
    setResponseStatus(event, result.statusCode)
    setHeader(event, 'Content-Type', 'text/event-stream; charset=utf-8')
    return result.events.map((evt) => `event: ${F05_EVENT_TYPE}\nid: ${evt.id}\ndata: ${JSON.stringify(evt)}\n\n`).join('')
  }

  setResponseStatus(event, result.statusCode)
  if (!result.ok) return { error: result.error }
  setHeader(event, 'X-Idempotency-Replay', result.replayed ? 'true' : 'false')
  return {
    entity: F05_ENTITY,
    schema_version: SCHEMA_VERSION,
    replayed: result.replayed,
    record: result.record,
    payload: result.payload,
    events: result.events,
  }
})
