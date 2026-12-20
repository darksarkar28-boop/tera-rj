import { defineEventHandler, getQuery, setResponseHeader, setResponseStatus } from 'h3'
import { requireAuthenticatedPrincipal } from '../../../utils/authGuard.ts'
import { getR43R01HandoffService } from '../../../../handoff/r43-r01-bar/r43_r01_handoff_adapter.ts'

export default defineEventHandler((event) => {
  setResponseHeader(event, 'Cache-Control', 'no-store')
  const auth = requireAuthenticatedPrincipal(event, ['reader', 'writer', 'admin'])
  if (!auth.ok) {
    setResponseStatus(event, auth.statusCode)
    return { ok: false, error: auth.error }
  }
  const q = getQuery(event)
  const id = typeof q.id === 'string' ? q.id : ''
  const result = id ? getR43R01HandoffService().getRecord(auth.principal, id) : getR43R01HandoffService().listRecords(auth.principal)
  setResponseStatus(event, result.statusCode)
  return result
})
