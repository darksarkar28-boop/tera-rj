import { defineEventHandler, getHeader, getHeaders, getQuery, readBody, setHeader, setResponseStatus } from 'h3'
import { getRfc8188E2eeTransferService } from '../../../../security/e2ee-rfc8188/rfc_8188_streaming_e2ee_transfer_adapter.ts'
import { authenticateRequest } from '../../../utils/authGuard.ts'
import { getDatabase } from '../../../utils/db.ts'

export default defineEventHandler(async (event) => {
  setHeader(event, 'Cache-Control', 'no-store')
  const auth = authenticateRequest(getDatabase(), getHeaders(event), { requiredRoles: ['admin', 'writer'] })
  if (!auth.ok) {
    setResponseStatus(event, auth.statusCode)
    return { ok: false, error: { code: auth.code, message: auth.message } }
  }
  const query = getQuery(event)
  const id = typeof query.id === 'string' ? query.id.trim() : ''
  if (!id) {
    setResponseStatus(event, 400)
    return { ok: false, error: { code: 'MISSING_ID', message: 'Query parameter id is required' } }
  }
  const body = await readBody(event).catch(() => null)
  const result = getRfc8188E2eeTransferService().updateRecord(
    auth.principal,
    id,
    body,
    getHeader(event, 'x-correlation-id'),
  )
  setResponseStatus(event, result.statusCode)
  return result
})
