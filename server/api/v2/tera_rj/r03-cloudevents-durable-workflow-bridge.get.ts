import { defineEventHandler, getHeaders, getQuery, setResponseHeader, setResponseStatus } from 'h3'
import { getDatabase } from '../../../utils/db.ts'
import { authenticateRequest } from '../../../utils/authGuard.ts'
import { getR03CloudEventsBridgeService } from '../../../../integrations/n8n/r03_cloudevents_durable_workflow_bridge_adapter.ts'

export default defineEventHandler((event) => {
  setResponseHeader(event, 'Cache-Control', 'no-store')
  const headers = getHeaders(event)
  const auth = authenticateRequest(getDatabase(), headers, { requiredRoles: ['admin', 'writer', 'reader'] })
  if (!auth.ok) {
    setResponseStatus(event, auth.statusCode)
    return { ok: false, error: { code: auth.code, message: auth.message } }
  }

  const query = getQuery(event)
  const id = typeof query.id === 'string' && query.id.trim() ? query.id.trim() : undefined

  const service = getR03CloudEventsBridgeService()
  const result = service.getOrList(auth.principal, id)
  setResponseStatus(event, result.statusCode)
  return result
})
