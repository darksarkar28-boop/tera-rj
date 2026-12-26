import { authenticateRequest } from '../../../../server/utils/authGuard.ts'
import { getDatabase } from '../../../../server/utils/db.ts'
import { getUnifiedCloudLinkResolverPreviewService } from '../../../../core/unified/unified_cloud_link_resolver_preview_adapter.ts'

export default defineEventHandler((event) => {
  setHeader(event, 'Cache-Control', 'no-store')
  const auth = authenticateRequest(getDatabase(), getHeaders(event), { requiredRoles: ['admin', 'writer'] })
  if (!auth.ok) {
    setResponseStatus(event, auth.statusCode)
    return { error: { code: auth.code, message: auth.message, retryable: false, degraded_fallback_used: false } }
  }

  const query = getQuery(event)
  const id = typeof query.id === 'string' ? query.id.trim() : ''
  if (!id) {
    setResponseStatus(event, 400)
    return { error: { code: 'OWN31_MISSING_ID', message: 'Query parameter id is required', retryable: false, degraded_fallback_used: false } }
  }

  const result = getUnifiedCloudLinkResolverPreviewService().softDelete(auth.principal, id)
  setResponseStatus(event, result.statusCode)
  return result.ok ? result.payload : { error: result.error }
})
