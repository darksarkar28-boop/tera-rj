import { defineEventHandler, getHeader, getHeaders, getQuery, readBody, setHeader, setResponseStatus } from 'h3'
import { getBrandedCustomDomainPortalService } from '../../../../portals/custom-domain/branded_custom_domain_portal_adapter.ts'
import { F56_EVENT_TYPE } from '../../../../portals/custom-domain/branded_custom_domain_portal_schema.ts'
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
  const result = getBrandedCustomDomainPortalService().createOrReplay(
    auth.principal,
    getHeader(event, 'idempotency-key'),
    body,
    getHeader(event, 'x-correlation-id'),
  )
  const wantsSse = (getHeader(event, 'accept') || '').includes('text/event-stream') || getQuery(event).stream === 'true'
  if (wantsSse && result.ok && result.event) {
    setResponseStatus(event, result.statusCode)
    setHeader(event, 'Content-Type', 'text/event-stream; charset=utf-8')
    return `event: ${F56_EVENT_TYPE}\nid: ${result.event.id}\ndata: ${JSON.stringify(result.event)}\n\n`
  }
  setResponseStatus(event, result.statusCode)
  return result
})
