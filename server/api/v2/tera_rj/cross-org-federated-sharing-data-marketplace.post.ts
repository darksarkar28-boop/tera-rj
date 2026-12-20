import { defineEventHandler, getHeader, getHeaders, getQuery, readBody, setHeader, setResponseStatus } from 'h3'
import { getCrossOrgFederationService } from '../../../../enterprise/federation/cross_org_federated_sharing_data_marketplace_adapter.ts'
import { F37_EVENT_TYPE } from '../../../../enterprise/federation/cross_org_federated_sharing_data_marketplace_schema.ts'
import { authenticateRequest } from '../../../utils/authGuard.ts'
import { getDatabase } from '../../../utils/db.ts'

export default defineEventHandler(async (event) => {
  setHeader(event, 'Cache-Control', 'no-store')
  const auth = authenticateRequest(getDatabase(), getHeaders(event), { requiredRoles: ['admin', 'writer'] })
  if (!auth.ok) {
    setResponseStatus(event, auth.statusCode)
    return { ok: false, error: { code: auth.code, message: auth.message } }
  }
  const body = await readBody(event).catch(() => null)
  const result = getCrossOrgFederationService().createOrReplay(
    auth.principal,
    getHeader(event, 'idempotency-key'),
    body,
    getHeader(event, 'x-correlation-id'),
  )
  const wantsSse = (getHeader(event, 'accept') || '').includes('text/event-stream') || getQuery(event).stream === 'true'
  if (wantsSse && result.ok && result.event) {
    setResponseStatus(event, result.statusCode)
    setHeader(event, 'Content-Type', 'text/event-stream; charset=utf-8')
    return `event: ${F37_EVENT_TYPE}\nid: ${result.event.id}\ndata: ${JSON.stringify(result.event)}\n\n`
  }
  setResponseStatus(event, result.statusCode)
  return result
})
