import {
  defineEventHandler,
  getHeaders,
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

  const body = await readBody(event)
  const bodyKey =
    body && typeof body === 'object' && typeof (body as Record<string, unknown>).idempotency_key === 'string'
      ? String((body as Record<string, unknown>).idempotency_key)
      : ''
  const idempotencyKey =
    readHeader(headers, 'idempotency-key') ??
    readHeader(headers, 'x-idempotency-key') ??
    bodyKey

  const service = getMobileFirstPwaStreamPlayerService()
  const result = service.createOrReplay(auth.principal, idempotencyKey, body, correlationId)
  setResponseStatus(event, result.statusCode)

  const accept = readHeader(headers, 'accept') ?? ''
  if (result.ok && accept.includes('text/event-stream')) {
    setResponseHeader(event, 'Content-Type', 'text/event-stream; charset=utf-8')
    setResponseHeader(event, 'Connection', 'keep-alive')
    const frames = [
      `event: status\ndata: ${JSON.stringify({ id: result.record?.id, status: result.record?.status, replayed: result.replayed ?? false })}\n\n`,
      `event: cloudevent\ndata: ${JSON.stringify(result.event ?? result.record)}\n\n`,
      `event: done\ndata: ${JSON.stringify({ ok: true, id: result.record?.id })}\n\n`,
    ]
    return frames.join('')
  }

  return result
})
