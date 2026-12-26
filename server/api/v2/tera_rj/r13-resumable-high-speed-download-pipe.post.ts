import { randomUUID } from 'node:crypto'
import { defineEventHandler, getHeaders, readBody, setHeader, setResponseStatus } from 'h3'
import { authenticateRequest } from '../../../utils/authGuard.ts'
import { getDatabase } from '../../../utils/db.ts'
import { createErrorEnvelope } from '../../../../core/shared/r31_prod_kernel.ts'
import { getR13DownloadPipeService } from '../../../../core/r13/r13_resumable_high_speed_download_pipe_adapter.ts'
import { F02_EVENT_TYPE } from '../../../../core/r13/r13_resumable_high_speed_download_pipe_service.ts'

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

  const idempotencyKey = readHeader(headers, 'idempotency-key')
  if (!idempotencyKey) {
    setResponseStatus(event, 400)
    return createErrorEnvelope({
      code: 'MISSING_IDEMPOTENCY_KEY',
      message: 'Idempotency-Key header is required',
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

  const result = getR13DownloadPipeService().createOrReplay(
    auth.principal,
    idempotencyKey,
    body,
    correlationId,
  )
  setResponseStatus(event, result.statusCode)

  const accept = readHeader(headers, 'accept') ?? ''
  if (accept.includes('text/event-stream') && result.statusCode < 400) {
    setHeader(event, 'Content-Type', 'text/event-stream; charset=utf-8')
    setHeader(event, 'Connection', 'keep-alive')
    const eventFrame = `event: ${F02_EVENT_TYPE}\ndata: ${JSON.stringify(result.event ?? result.body)}\n\n`
    const payloadFrame = `event: checkpoint\ndata: ${JSON.stringify(result.body)}\n\n`
    return `${eventFrame}${payloadFrame}`
  }

  return result.body
})
