import { randomUUID } from 'node:crypto'
import { defineEventHandler, getHeaders, getQuery, readBody, setHeader, setResponseStatus } from 'h3'
import { authenticateRequest } from '../../../utils/authGuard.ts'
import { getDatabase } from '../../../utils/db.ts'
import { createErrorEnvelope } from '../../../../core/shared/r31_prod_kernel.ts'
import { getR13DownloadPipeService } from '../../../../core/r13/r13_resumable_high_speed_download_pipe_adapter.ts'

function readHeader(headers: Record<string, string | undefined>, name: string): string | undefined {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name.toLowerCase() && typeof value === 'string' && value.trim()) {
      return value.trim()
    }
  }
  return undefined
}

export default defineEventHandler(async (event) => {
  setHeader(event, 'Cache-Control', 'no-store')
  const headers = getHeaders(event)
  const correlationId = readHeader(headers, 'x-correlation-id') ?? randomUUID()

  const auth = authenticateRequest(getDatabase(), headers, {
    requiredRoles: ['admin', 'writer'],
  })
  if (!auth.ok) {
    setResponseStatus(event, auth.statusCode)
    return createErrorEnvelope({
      code: auth.code,
      message: auth.message,
      retryable: false,
      correlation_id: correlationId,
    })
  }

  let body: unknown
  try {
    body = await readBody(event)
  } catch {
    setResponseStatus(event, 400)
    return createErrorEnvelope({
      code: 'INVALID_JSON',
      message: 'Malformed JSON request body',
      retryable: false,
      correlation_id: correlationId,
    })
  }

  const query = getQuery(event)
  const queryId = Array.isArray(query.id) ? query.id[0] : query.id
  const bodyId =
    body && typeof body === 'object' && 'id' in body && typeof (body as Record<string, unknown>).id === 'string'
      ? String((body as Record<string, unknown>).id)
      : ''
  const id = typeof queryId === 'string' && queryId.trim() ? queryId.trim() : bodyId.trim()

  const result = getR13DownloadPipeService().advanceCheckpoint(
    auth.principal,
    id,
    body,
    correlationId,
  )
  setResponseStatus(event, result.statusCode)
  return result.body
})
