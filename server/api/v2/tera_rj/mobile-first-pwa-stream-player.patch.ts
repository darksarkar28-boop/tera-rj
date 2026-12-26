import {
  defineEventHandler,
  getHeaders,
  getQuery,
  readBody,
  setResponseHeader,
  setResponseStatus,
} from 'h3'
import { getDatabase } from '../../../utils/db.ts'
import { authenticateRequest } from '../../../utils/authGuard.ts'
import { createErrorEnvelope } from '../../../../core/shared/r31_prod_kernel.ts'
import { getMobileFirstPwaStreamPlayerService } from '../../../../core/mobile-first/mobile_first_pwa_stream_player_adapter.ts'

function readHeader(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === name.toLowerCase()) {
      const val = Array.isArray(v) ? v[0] : v
      return typeof val === 'string' && val.trim() ? val.trim() : undefined
    }
  }
  return undefined
}

export default defineEventHandler(async (event) => {
  setResponseHeader(event, 'Cache-Control', 'no-store')
  const headers = getHeaders(event)
  const correlationId = readHeader(headers, 'x-correlation-id')

  const auth = authenticateRequest(getDatabase(), headers, {
    requiredRoles: ['admin', 'writer'],
  })
  if (!auth.ok) {
    setResponseStatus(event, auth.statusCode)
    return {
      ok: false,
      error: createErrorEnvelope({
        code: auth.code,
        message: auth.message,
        retryable: false,
        correlation_id: correlationId,
      }),
    }
  }

  const query = getQuery(event)
  const body = await readBody(event)
  const bodyId =
    body && typeof body === 'object' && typeof (body as Record<string, unknown>).id === 'string'
      ? String((body as Record<string, unknown>).id).trim()
      : ''
  const id = typeof query.id === 'string' && query.id.trim() ? query.id.trim() : bodyId

  if (!id) {
    setResponseStatus(event, 400)
    return {
      ok: false,
      error: createErrorEnvelope({
        code: 'MISSING_ID',
        message: 'Resource id query parameter or body field is required',
        retryable: false,
        correlation_id: correlationId,
      }),
    }
  }

  const service = getMobileFirstPwaStreamPlayerService()
  const result = service.updateOptimistic(auth.principal, id, body, correlationId)
  setResponseStatus(event, result.statusCode)
  return result
})
