import { defineEventHandler, getQuery, setResponseHeader, setResponseStatus } from 'h3'
import { requireAuthenticatedPrincipal } from '../../../utils/authGuard.ts'
import { getAutonomousNlExecutionService } from '../../../../ai/autonomous-exec/autonomous_nl_execution_adapter.ts'

export default defineEventHandler((event) => {
  setResponseHeader(event, 'Cache-Control', 'no-store')
  const auth = requireAuthenticatedPrincipal(event, ['reader', 'writer', 'admin'])
  if (!auth.ok) {
    setResponseStatus(event, auth.statusCode)
    return { ok: false, error: auth.error }
  }
  const q = getQuery(event)
  const id = typeof q.id === 'string' ? q.id : ''
  const result = id ? getAutonomousNlExecutionService().getRecord(auth.principal, id) : getAutonomousNlExecutionService().listRecords(auth.principal)
  setResponseStatus(event, result.statusCode)
  return result
})
