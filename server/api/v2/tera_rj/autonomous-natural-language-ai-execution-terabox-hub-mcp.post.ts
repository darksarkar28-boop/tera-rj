import { defineEventHandler, getHeader, readBody, setResponseHeader, setResponseStatus } from 'h3'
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
  const idempotencyKey = getHeader(event, 'idempotency-key') ?? undefined
  const correlationId = getHeader(event, 'x-correlation-id') ?? undefined
  const result = getAutonomousNlExecutionService().createOrReplay(auth.principal, idempotencyKey, body, correlationId)
  setResponseStatus(event, result.statusCode)
  return result
})
