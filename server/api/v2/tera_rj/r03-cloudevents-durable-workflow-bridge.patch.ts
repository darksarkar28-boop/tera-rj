import { defineEventHandler, getHeaders, getQuery, readBody, setResponseHeader, setResponseStatus } from 'h3'
import { getDatabase } from '../../../utils/db.ts'
import { authenticateRequest } from '../../../utils/authGuard.ts'
import { getR03CloudEventsBridgeService } from '../../../../integrations/n8n/r03_cloudevents_durable_workflow_bridge_adapter.ts'

export default defineEventHandler(async (event) => {
  setResponseHeader(event, 'Cache-Control', 'no-store')
  const headers = getHeaders(event)
  const auth = authenticateRequest(getDatabase(), headers, { requiredRoles: ['admin', 'writer'] })
  if (!auth.ok) {
    setResponseStatus(event, auth.statusCode)
    return { ok: false, error: { code: auth.code, message: auth.message } }
  }

  const query = getQuery(event)
  const body = await readBody(event)
  const id =
    (typeof query.id === 'string' && query.id.trim()) ||
    (body && typeof body === 'object' && typeof (body as Record<string, unknown>).id === 'string'
      ? String((body as Record<string, unknown>).id).trim()
      : '')
  const correlationId = headers['x-correlation-id']

  const service = getR03CloudEventsBridgeService()
  const result = service.updateOptimistic(auth.principal, id, body, correlationId)
  setResponseStatus(event, result.statusCode)
  return result
})
