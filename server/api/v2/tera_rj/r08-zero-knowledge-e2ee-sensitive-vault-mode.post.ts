import { defineEventHandler, getHeader, getHeaders, getQuery, readBody, setHeader, setResponseStatus } from 'h3'
import { getZeroKnowledgeE2eeVaultService } from '../../../../security/e2ee/r08_zero_knowledge_e2ee_sensitive_vault_mode_adapter.ts'
import { F18_EVENT_TYPE } from '../../../../security/e2ee/r08_zero_knowledge_e2ee_sensitive_vault_mode_schema.ts'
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
  const result = getZeroKnowledgeE2eeVaultService().createOrReplay(
    auth.principal,
    getHeader(event, 'idempotency-key'),
    body,
    getHeader(event, 'x-correlation-id'),
  )
  const wantsSse = (getHeader(event, 'accept') || '').includes('text/event-stream') || getQuery(event).stream === 'true'
  if (wantsSse && result.ok && result.event) {
    setResponseStatus(event, result.statusCode)
    setHeader(event, 'Content-Type', 'text/event-stream; charset=utf-8')
    return `event: ${F18_EVENT_TYPE}\nid: ${result.event.id}\ndata: ${JSON.stringify(result.event)}\n\n`
  }
  setResponseStatus(event, result.statusCode)
  return result
})
