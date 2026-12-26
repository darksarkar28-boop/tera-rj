import { defineEventHandler, getQuery, setResponseHeader, setResponseStatus } from 'h3'
import { requireAuthenticatedPrincipal } from '../../../utils/authGuard.ts'
import { getPwaOfflineSuiteService } from '../../../../pwa/offline-suite/pwa_offline_suite_adapter.ts'

export default defineEventHandler((event) => {
  setResponseHeader(event, 'Cache-Control', 'no-store')
  const auth = requireAuthenticatedPrincipal(event, ['reader', 'writer', 'admin'])
  if (!auth.ok) {
    setResponseStatus(event, auth.statusCode)
    return { ok: false, error: auth.error }
  }
  const q = getQuery(event)
  const id = typeof q.id === 'string' ? q.id : ''
  const result = id ? getPwaOfflineSuiteService().getRecord(auth.principal, id) : getPwaOfflineSuiteService().listRecords(auth.principal)
  setResponseStatus(event, result.statusCode)
  return result
})
