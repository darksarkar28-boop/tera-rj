import { defineEventHandler, readBody, setResponseHeader, setResponseStatus } from 'h3'
import { requireAuthenticatedPrincipal } from '../../../utils/authGuard.ts'
import { getAutonomousNlExecutionService } from '../../../../ai/autonomous-exec/autonomous_nl_execution_adapter.ts'

export default defineEventHandler(async (event) => {
  setResponseHeader(event, 'Cache-Control', 'no-store')
  const auth = requireAuthenticatedPrincipal(event, ['writer', 'admin'])
  if (!auth.ok) {
    setResponseStatus(event, auth.statusCode)
    return { ok: false, error: auth.error }
  }
  const body = await readBody(event).catch(() => ({}))
  const result = getAutonomousNlExecutionService().updateRecord(auth.principal, body)
  setResponseStatus(event, result.statusCode)
  return result
})
