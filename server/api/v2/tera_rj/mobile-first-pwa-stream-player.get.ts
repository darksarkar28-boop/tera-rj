import {
  defineEventHandler,
  getHeaders,
  getQuery,
  setResponseHeader,
  setResponseStatus,
} from 'h3'
import { getDatabase } from '../../../utils/db.ts'
import { authenticateRequest } from '../../../utils/authGuard.ts'
import { createErrorEnvelope } from '../../../../core/shared/r31_prod_kernel.ts'
import { getMobileFirstPwaStreamPlayerService } from '../../../../core/mobile-first/mobile_first_pwa_stream_player_adapter.ts'

export default defineEventHandler((event) => {
  setResponseHeader(event, 'Cache-Control', 'no-store')
  const headers = getHeaders(event)

  const auth = authenticateRequest(getDatabase(), headers, {
    requiredRoles: ['admin', 'writer', 'reader'],
  })
  if (!auth.ok) {
    setResponseStatus(event, auth.statusCode)
    return {
      ok: false,
      error: createErrorEnvelope({
        code: auth.code,
        message: auth.message,
        retryable: false,
      }),
    }
  }

  const query = getQuery(event)
  const id = typeof query.id === 'string' && query.id.trim() ? query.id.trim() : undefined

  const service = getMobileFirstPwaStreamPlayerService()
  const result = service.getOrList(auth.principal, id)
  setResponseStatus(event, result.statusCode)
  return result
})
