import { authenticateRequest } from '../../../../server/utils/authGuard.ts'
import { getDatabase } from '../../../../server/utils/db.ts'
import { getUnifiedCloudLinkResolverPreviewService } from '../../../../core/unified/unified_cloud_link_resolver_preview_adapter.ts'

export default defineEventHandler((event) => {
  setHeader(event, 'Cache-Control', 'no-store')
  const query = getQuery(event)
  const service = getUnifiedCloudLinkResolverPreviewService()
  if (query.healthz === 'true') {
    setResponseStatus(event, 200)
    return service.getHealth()
  }

  const auth = authenticateRequest(getDatabase(), getHeaders(event), { requiredRoles: ['admin', 'writer', 'reader'] })
  if (!auth.ok) {
    setResponseStatus(event, auth.statusCode)
    return { error: { code: auth.code, message: auth.message, retryable: false, degraded_fallback_used: false } }
  }

  const id = typeof query.id === 'string' && query.id.trim() ? query.id.trim() : undefined
  const result = service.getOrList(auth.principal, id)
  setResponseStatus(event, result.statusCode)
  return result.ok ? { record: result.record, payload: result.payload } : { error: result.error }
})
