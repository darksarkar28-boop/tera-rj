import { defineEventHandler, getHeaders, getQuery, setHeader, setResponseStatus } from 'h3'
import { createErrorEnvelope } from '../../../../core/shared/r31_prod_kernel.ts'
import { getDatabase } from '../../../utils/db.ts'
import { authenticateRequest } from '../../../utils/authGuard.ts'
import { getR22RebacIsolationService } from '../../../../auth/rebac/r22_authzed_rebac_tenant_isolation_adapter.ts'

export default defineEventHandler((event) => {
  setHeader(event, 'Cache-Control', 'no-store')
  const auth = authenticateRequest(getDatabase(), getHeaders(event), { requiredRoles: ['admin', 'writer', 'reader'] })
  if (!auth.ok) {
    setResponseStatus(event, auth.statusCode)
    return {
      ok: false,
      error: createErrorEnvelope({ code: auth.code, message: auth.message, retryable: false }),
    }
  }

  const query = getQuery(event)
  const service = getR22RebacIsolationService()

  // Optional tenant-scoped ReBAC permission check
  const resourceType = typeof query.resource_type === 'string' ? query.resource_type : undefined
  const resourceId = typeof query.resource_id === 'string' ? query.resource_id : undefined
  const relation = typeof query.relation === 'string' ? query.relation : undefined
  const subjectId = typeof query.subject_id === 'string' ? query.subject_id : undefined
  if (resourceType && resourceId && relation && subjectId) {
    const decision = service.checkPermission(auth.principal, resourceType, resourceId, relation, subjectId)
    setResponseStatus(event, 200)
    return { ok: true, ...decision }
  }

  const id = typeof query.id === 'string' && query.id.trim() ? query.id.trim() : undefined
  const result = service.getOrList(auth.principal, id)
  setResponseStatus(event, result.statusCode)
  return result
})
