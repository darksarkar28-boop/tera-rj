import { defineEventHandler, getHeader, readBody, setResponseHeader, setResponseStatus } from 'h3'
import { requireAuthenticatedPrincipal } from '../../../utils/authGuard.ts'
import { getOpenWeightModelRegistryService } from '../../../../ai/model-registry/open_weight_model_registry_adapter.ts'

export default defineEventHandler(async (event) => {
  setResponseHeader(event, 'Cache-Control', 'no-store')
  const auth = requireAuthenticatedPrincipal(event, ['writer', 'admin'])
  if (!auth.ok) {
    setResponseStatus(event, auth.statusCode)
    return { ok: false, error: auth.error }
  }
  const body = await readBody(event).catch(() => ({}))
  const idempotencyKey = getHeader(event, 'idempotency-key') ?? undefined
  const correlationId = getHeader(event, 'x-correlation-id') ?? undefined
  const result = getOpenWeightModelRegistryService().createOrReplay(auth.principal, idempotencyKey, body, correlationId)
  setResponseStatus(event, result.statusCode)
  return result
})
