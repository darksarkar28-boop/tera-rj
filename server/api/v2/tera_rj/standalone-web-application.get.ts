import { defineEventHandler, getHeader, getHeaders, getQuery, setHeader, setResponseStatus } from 'h3'
import { getStandaloneWebAppService } from '../../../../apps/web/src/shell/standalone_web_application_adapter.ts'
import { authenticateRequest } from '../../../utils/authGuard.ts'
import { getDatabase } from '../../../utils/db.ts'

export default defineEventHandler((event) => {
  setHeader(event, 'Cache-Control', 'no-store')
  const auth = authenticateRequest(getDatabase(), getHeaders(event), { requiredRoles: ['admin', 'writer', 'reader'] })
  if (!auth.ok) {
    setResponseStatus(event, auth.statusCode)
    return { ok: false, error: { code: auth.code, message: auth.message } }
  }
  const query = getQuery(event)
  const id = typeof query.id === 'string' ? query.id.trim() : ''
  const result = id
    ? getStandaloneWebAppService().getRecord(auth.principal, id, getHeader(event, 'x-correlation-id'))
    : getStandaloneWebAppService().listRecords(auth.principal)
  setResponseStatus(event, result.statusCode)
  return result
})
