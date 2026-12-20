import { defineEventHandler, getHeader, getHeaders, getQuery, readBody, setHeader, setResponseStatus } from 'h3'
import { getRfc8188E2eeTransferService } from '../../../../security/e2ee-rfc8188/rfc_8188_streaming_e2ee_transfer_adapter.ts'
import { F41_EVENT_TYPE } from '../../../../security/e2ee-rfc8188/rfc_8188_streaming_e2ee_transfer_schema.ts'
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
  const result = getRfc8188E2eeTransferService().createOrReplay(
    auth.principal,
    getHeader(event, 'idempotency-key'),
    body,
    getHeader(event, 'x-correlation-id'),
  )
  const wantsSse = (getHeader(event, 'accept') || '').includes('text/event-stream') || getQuery(event).stream === 'true'
  if (wantsSse && result.ok && result.event) {
    setResponseStatus(event, result.statusCode)
    setHeader(event, 'Content-Type', 'text/event-stream; charset=utf-8')
    return `event: ${F41_EVENT_TYPE}\nid: ${result.event.id}\ndata: ${JSON.stringify(result.event)}\n\n`
  }
  setResponseStatus(event, result.statusCode)
  return result
})
