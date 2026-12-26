import { defineEventHandler, getHeader, getHeaders, getQuery, setHeader, setResponseStatus } from 'h3'
import { getRfc8188E2eeTransferService } from '../../../../security/e2ee-rfc8188/rfc_8188_streaming_e2ee_transfer_adapter.ts'
import { authenticateRequest } from '../../../utils/authGuard.ts'
import { getDatabase } from '../../../utils/db.ts'

export default defineEventHandler((event) => {
  setHeader(event, 'Cache-Control', 'no-store')
  const auth = authenticateRequest(getDatabase(), getHeaders(event), { requiredRoles: ['admin', 'writer', 'reader'] })
  if (!auth.ok) {
    setResponseStatus(event, auth.statusCode)
    return { ok: false, error: { code: auth.code, message: auth.message } }
  }
  const query = getQuery(event)
  const id = typeof query.id === 'string' ? query.id.trim() : ''
  const result = id
    ? getRfc8188E2eeTransferService().getRecord(auth.principal, id, getHeader(event, 'x-correlation-id'))
    : getRfc8188E2eeTransferService().listRecords(auth.principal)
  setResponseStatus(event, result.statusCode)
  return result
})
