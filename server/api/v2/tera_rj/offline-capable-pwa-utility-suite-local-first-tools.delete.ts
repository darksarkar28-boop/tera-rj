import { defineEventHandler, getQuery, setResponseHeader, setResponseStatus } from 'h3'
import { requireAuthenticatedPrincipal } from '../../../utils/authGuard.ts'
import { getPwaOfflineSuiteService } from '../../../../pwa/offline-suite/pwa_offline_suite_adapter.ts'

export default defineEventHandler((event) => {
  setResponseHeader(event, 'Cache-Control', 'no-store')
  const auth = requireAuthenticatedPrincipal(event, ['admin'])
  if (!auth.ok) {
    setResponseStatus(event, auth.statusCode)
    return { ok: false, error: auth.error }
  }
  const q = getQuery(event)
  const id = typeof q.id === 'string' ? q.id : ''
  const result = getPwaOfflineSuiteService().deleteRecord(auth.principal, id)
  setResponseStatus(event, result.statusCode)
  return result
})
