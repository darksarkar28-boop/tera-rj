import { defineEventHandler, getHeader, getHeaders, getQuery, readBody, setHeader, setResponseStatus } from 'h3'
import { getExpiringEncryptedShareVaultsService } from '../../../../core/expiring/expiring_encrypted_share_vaults_r08_adapter.ts'
import { F06_EVENT_TYPE } from '../../../../core/expiring/expiring_encrypted_share_vaults_r08_schema.ts'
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
  const idempotencyKey = getHeader(event, 'idempotency-key')
  const correlationId = getHeader(event, 'x-correlation-id')
  const result = getExpiringEncryptedShareVaultsService().createOrReplay(auth.principal, idempotencyKey, body, correlationId)
  const wantsSse = (getHeader(event, 'accept') || '').includes('text/event-stream') || getQuery(event).stream === 'true'
  if (wantsSse && result.ok && result.event) {
    setResponseStatus(event, result.statusCode)
    setHeader(event, 'Content-Type', 'text/event-stream; charset=utf-8')
    return `event: ${F06_EVENT_TYPE}\nid: ${result.event.id}\ndata: ${JSON.stringify(result.event)}\n\n`
  }
  setResponseStatus(event, result.statusCode)
  return result
})
