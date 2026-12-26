import { defineEventHandler, getHeader, getHeaders, getQuery, setHeader, setResponseStatus } from 'h3'
import { getR03EventTriggersService } from '../../../../automation/r03-triggers/r03_event_triggers_adapter.ts'
import { authenticateRequest } from '../../../utils/authGuard.ts'
import { getDatabase } from '../../../utils/db.ts'

export default defineEventHandler((event) => {
  setHeader(event, 'Cache-Control', 'no-store')
  const auth = authenticateRequest(getDatabase(), getHeaders(event), { requiredRoles: ['admin', 'writer', 'reader'] })
  if (!auth.ok) {
    setResponseStatus(event, auth.statusCode)
    return { ok: false, error: { code: auth.code, message: auth.message } }
  }
  const id = typeof getQuery(event).id === 'string' ? String(getQuery(event).id).trim() : ''
  const result = id
    ? getR03EventTriggersService().getRecord(auth.principal, id, getHeader(event, 'x-correlation-id'))
    : getR03EventTriggersService().listRecords(auth.principal)
  setResponseStatus(event, result.statusCode)
  return result
})
