import { authenticateRequest } from '../../../../server/utils/authGuard.ts'
import { getDatabase } from '../../../../server/utils/db.ts'
import { getQuotaAbuseRateGuardedApiService } from '../../../../core/quota/quota_abuse_rate_guarded_public_api_adapter.ts'

export default defineEventHandler((event) => {
  setHeader(event, 'Cache-Control', 'no-store')
  const auth = authenticateRequest(getDatabase(), getHeaders(event), { requiredRoles: ['admin', 'writer', 'reader'] })
  if (!auth.ok) {
    setResponseStatus(event, auth.statusCode)
    return { error: { code: auth.code, message: auth.message, retryable: false, degraded_fallback_used: false } }
  }

  const query = getQuery(event)
  const id = typeof query.id === 'string' && query.id.trim() ? query.id.trim() : undefined
  const result = getQuotaAbuseRateGuardedApiService().getOrList(auth.principal, id)
  setResponseStatus(event, result.statusCode)
  return result.ok ? { record: result.record, payload: result.payload } : { error: result.error }
})
