import { randomUUID, timingSafeEqual } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { VerifiedPrincipal } from '../../server/utils/authGuard.ts'
import { getValidatedEnv } from '../../server/utils/env.ts'
import {
  canonicalJson,
  computeAuditChecksum,
  createCloudEvent,
  createErrorEnvelope,
  hmacSha256Hex,
  OTelSpanRingBuffer,
  SCHEMA_VERSION,
  sha256Hex,
  SqliteStateRepository,
  TenantCircuitBreaker,
  TenantTokenBucketLimiter,
  type CloudEventEnvelope,
  type ErrorEnvelope,
  type PersistedStateRecord,
  type StateTransition,
} from '../../core/shared/r31_prod_kernel.ts'
import {
  F26_CONTRACT,
  F26_EVENT_TYPE,
  F26_STATE_TABLE,
  F26CreateRequestSchema,
  F26UpdateRequestSchema,
} from './r25_branded_email_edge_inbound_reply_pipe_schema.ts'

export interface F26ServiceResult {
  ok: boolean
  statusCode: number
  record?: PersistedStateRecord
  records?: PersistedStateRecord[]
  payload?: Record<string, unknown>
  event?: CloudEventEnvelope<Record<string, unknown>>
  replayed?: boolean
  deleted?: boolean
  error?: ErrorEnvelope
}

const GENESIS = '0'.repeat(64)

function signDkimHeader(params: {
  from_domain: string
  to_address: string
  subject: string
  dkim_selector: string
  bh_sha256: string
}): { signing_input: string; dkim_signature_hex: string } {
  const env = getValidatedEnv()
  const signingInput = canonicalJson({
    v: '1',
    a: 'hmac-sha256',
    d: params.from_domain,
    s: params.dkim_selector,
    to: params.to_address,
    subject: params.subject,
    bh: params.bh_sha256,
  })
  const dkimSignatureHex = hmacSha256Hex(signingInput, env.TERA_RJ_AUTH_SIGNING_SECRET)
  return { signing_input: signingInput, dkim_signature_hex: dkimSignatureHex }
}

export function verifyDkimSignature(signingInput: string, sigHex: string): boolean {
  if (!sigHex || !/^[0-9a-f]+$/i.test(sigHex) || sigHex.length % 2 !== 0) return false
  const env = getValidatedEnv()
  const expected = Buffer.from(hmacSha256Hex(signingInput, env.TERA_RJ_AUTH_SIGNING_SECRET), 'hex')
  const provided = Buffer.from(sigHex, 'hex')
  if (expected.length !== provided.length) return false
  return timingSafeEqual(expected, provided)
}

export class BrandedEmailEdgeService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
  private readonly limiter = new TenantTokenBucketLimiter(100, 20)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F26_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F26ServiceResult {
    const started = performance.now()
    const cleanKey = (idempotencyKey ?? '').trim()
    if (!cleanKey) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({ code: 'MISSING_IDEMPOTENCY_KEY', message: 'Idempotency-Key header is required', retryable: false, correlation_id: correlationId }),
      }
    }
    const rl = this.limiter.consume(principal.tenantId)
    if (!rl.allowed) {
      return {
        ok: false,
        statusCode: 429,
        error: createErrorEnvelope({ code: 'RATE_LIMITED', message: 'Tenant rate limit exceeded', retryable: true, correlation_id: correlationId }),
      }
    }
    const parsed = F26CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid branded email edge payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }),
      }
    }
    const input = parsed.data
    const requestHash = sha256Hex(canonicalJson(input))
    const existing = this.repo.findByIdempotencyKey(principal.tenantId, cleanKey)
    if (existing) {
      if (existing.request_hash !== requestHash) {
        return {
          ok: false,
          statusCode: 409,
          error: createErrorEnvelope({ code: 'IDEMPOTENCY_CONFLICT', message: 'Idempotency-Key reused with different payload', retryable: false, correlation_id: correlationId }),
        }
      }
      return {
        ok: true,
        statusCode: 200,
        replayed: true,
        record: existing,
        payload: JSON.parse(existing.payload_json) as Record<string, unknown>,
        event: createCloudEvent({ type: F26_EVENT_TYPE, subject: existing.id, tenantId: principal.tenantId, correlationId, data: { id: existing.id, replayed: true } }),
      }
    }

    const degraded = input.simulate_relay_degraded || this.breaker.getState(principal.tenantId) === 'OPEN'
    if (input.simulate_relay_degraded) this.breaker.recordFailure(principal.tenantId)
    else if (!degraded) this.breaker.recordSuccess(principal.tenantId)

    const bhSha256 = sha256Hex(input.body_text)
    const dkim = signDkimHeader({
      from_domain: input.from_domain,
      to_address: input.to_address,
      subject: input.subject,
      dkim_selector: input.dkim_selector,
      bh_sha256: bhSha256,
    })
    const enqueueMs = Number((performance.now() - started).toFixed(3))

    const payload: Record<string, unknown> = {
      schema_version: SCHEMA_VERSION,
      contract: F26_CONTRACT,
      from_domain: input.from_domain,
      to_address: input.to_address,
      subject: input.subject,
      body_text: input.body_text,
      dkim_selector: input.dkim_selector,
      mta_sts_mode: input.mta_sts_mode,
      reply_to_thread_id: input.reply_to_thread_id ?? null,
      delivery_state: 'QUEUED',
      inbound_reply_text: null,
      bh_sha256: bhSha256,
      dkim_signing_input: dkim.signing_input,
      dkim_signature_hex: dkim.dkim_signature_hex,
      enqueue_latency_ms: enqueueMs,
      sla_p95_target_ms: 120,
      degraded_fallback_used: degraded,
      fallback_code: degraded ? 'RELAY_DEGRADED_FALLBACK' : null,
    }

    const id = randomUUID()
    const now = new Date().toISOString()
    const status = degraded ? 'DEGRADED_FALLBACK' : 'PROCESSED'
    const c1 = computeAuditChecksum(GENESIS, 'null->RECEIVED', canonicalJson({ id, status: 'RECEIVED' }))
    const c2 = computeAuditChecksum(c1, `RECEIVED->${status}`, canonicalJson({ id, status, bhSha256, dkimSig: dkim.dkim_signature_hex }))
    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: now, previous_checksum: GENESIS, checksum: c1 },
      { from: 'RECEIVED', to: status, timestamp: now, previous_checksum: c1, checksum: c2, reason: degraded ? 'RELAY_DEGRADED_FALLBACK' : 'EMAIL_ENQUEUED' },
    ]
    const record: PersistedStateRecord = {
      id,
      tenant_id: principal.tenantId,
      idempotency_key: cleanKey,
      request_hash: requestHash,
      status,
      version: 1,
      payload_json: JSON.stringify(payload),
      audit_checksum: c2,
      transitions,
      deleted_at: null,
      created_at: now,
      updated_at: now,
    }
    this.repo.insert(record)
    this.spans.emit({ name: 'f26.comms.email_enqueue', tenantId: principal.tenantId, durationMs: enqueueMs, status: degraded ? 'DEGRADED' : 'OK', from_domain: input.from_domain })

    return {
      ok: true,
      statusCode: 201,
      replayed: false,
      record,
      payload,
      event: createCloudEvent({ type: F26_EVENT_TYPE, subject: id, tenantId: principal.tenantId, correlationId, data: { id, from_domain: input.from_domain, bh_sha256: bhSha256, delivery_state: 'QUEUED' } }),
    }
  }

  getOrList(principal: VerifiedPrincipal, id?: string, correlationId: string = randomUUID()): F26ServiceResult {
    const started = performance.now()
    if (!id) {
      const records = this.repo.listByTenant(principal.tenantId, 50)
      this.spans.emit({ name: 'f26.comms.email_list', tenantId: principal.tenantId, durationMs: Number((performance.now() - started).toFixed(3)), status: 'OK', count: records.length })
      return { ok: true, statusCode: 200, records }
    }
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const rec = this.repo.findById(principal.tenantId, id)
    if (!rec || rec.deleted_at) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Branded email delivery record not found', retryable: false, correlation_id: correlationId }) }
    }
    this.spans.emit({ name: 'f26.comms.email_get', tenantId: principal.tenantId, durationMs: Number((performance.now() - started).toFixed(3)), status: 'OK', id })
    return { ok: true, statusCode: 200, record: rec, payload: JSON.parse(rec.payload_json) as Record<string, unknown> }
  }

  updateDelivery(principal: VerifiedPrincipal, id: string, rawBody: unknown, correlationId: string = randomUUID()): F26ServiceResult {
    const started = performance.now()
    const parsed = F26UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid delivery update payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }) }
    }
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const current = this.repo.findById(principal.tenantId, id)
    if (!current || current.deleted_at) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Branded email delivery record not found or deleted', retryable: false, correlation_id: correlationId }) }
    }
    const prev = JSON.parse(current.payload_json) as Record<string, unknown>
    const nextDeliveryState = parsed.data.delivery_state ?? prev.delivery_state
    const nextInboundReply = parsed.data.inbound_reply_text !== undefined ? parsed.data.inbound_reply_text : prev.inbound_reply_text

    const nextPayload: Record<string, unknown> = {
      ...prev,
      delivery_state: nextDeliveryState,
      inbound_reply_text: nextInboundReply,
    }
    const nextStatus = parsed.data.status ?? current.status
    const now = new Date().toISOString()
    const nextChecksum = computeAuditChecksum(
      current.audit_checksum,
      `${current.status}->${nextStatus}`,
      JSON.stringify(nextPayload),
    )
    const transitions: StateTransition[] = [
      ...current.transitions,
      { from: current.status, to: nextStatus, timestamp: now, previous_checksum: current.audit_checksum, checksum: nextChecksum, reason: parsed.data.inbound_reply_text !== undefined ? 'INBOUND_REPLY_INGESTED' : 'DELIVERY_UPDATED' },
    ]
    const updated = this.repo.updateOptimistic(principal.tenantId, id, parsed.data.expected_version, {
      status: nextStatus,
      payload_json: JSON.stringify(nextPayload),
      audit_checksum: nextChecksum,
      transitions,
      updated_at: now,
    })
    if (!updated.ok) {
      const code = updated.reason === 'VERSION_CONFLICT' ? 409 : 404
      return { ok: false, statusCode: code, error: createErrorEnvelope({ code: updated.reason, message: `Update failed: ${updated.reason}`, retryable: false, correlation_id: correlationId }) }
    }
    this.spans.emit({ name: 'f26.comms.email_update', tenantId: principal.tenantId, durationMs: Number((performance.now() - started).toFixed(3)), status: 'OK', id, delivery_state: nextDeliveryState })
    return {
      ok: true,
      statusCode: 200,
      record: updated.record,
      payload: nextPayload,
      event: createCloudEvent({ type: F26_EVENT_TYPE, subject: id, tenantId: principal.tenantId, correlationId, data: { id, version: updated.record.version, delivery_state: nextDeliveryState } }),
    }
  }

  softDelete(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F26ServiceResult {
    const started = performance.now()
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Branded email delivery record not found or already deleted', retryable: false, correlation_id: correlationId }) }
    }
    this.spans.emit({ name: 'f26.comms.email_delete', tenantId: principal.tenantId, durationMs: Number((performance.now() - started).toFixed(3)), status: 'OK', id })
    return { ok: true, statusCode: 200, deleted: true }
  }
}
