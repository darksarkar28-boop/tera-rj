import { randomUUID, timingSafeEqual } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { VerifiedPrincipal } from '../../server/utils/authGuard.ts'
import { getValidatedEnv } from '../../server/utils/env.ts'
import {
  OTelSpanRingBuffer,
  SqliteStateRepository,
  TenantCircuitBreaker,
  TenantTokenBucketLimiter,
  canonicalJson,
  computeAuditChecksum,
  createCloudEvent,
  createErrorEnvelope,
  hmacSha256Hex,
  sha256Hex,
  type CloudEventEnvelope,
  type ErrorEnvelope,
  type PersistedStateRecord,
  type StateTransition,
} from '../../core/shared/r31_prod_kernel.ts'
import {
  F59CreateRequestSchema,
  F59UpdateRequestSchema,
  F59_CONTRACT,
  F59_EVENT_TYPE,
  F59_STATE_TABLE,
} from './pay_to_download_gate_schema.ts'

export interface F59ServiceResult {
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

function signUnlockReceipt(digest: string): string {
  return hmacSha256Hex(digest, getValidatedEnv().TERA_RJ_AUTH_SIGNING_SECRET)
}

export function verifyPayUnlockSignature(digest: string, sigHex: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(digest) || !/^[a-f0-9]{64}$/i.test(sigHex)) return false
  const expected = signUnlockReceipt(digest)
  const a = Buffer.from(expected, 'hex')
  const b = Buffer.from(sigHex.toLowerCase(), 'hex')
  return a.length === b.length && timingSafeEqual(a, b)
}

export class PayToDownloadGateService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000)
  private readonly bucket = new TenantTokenBucketLimiter(60, 120)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F59_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F59ServiceResult {
    const started = performance.now()
    const cleanKey = (idempotencyKey ?? '').trim()
    if (!cleanKey) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'MISSING_IDEMPOTENCY_KEY', message: 'Idempotency-Key header is required', retryable: false, correlation_id: correlationId }) }
    }
    if (!this.bucket.consume(principal.tenantId).allowed) {
      return { ok: false, statusCode: 429, error: createErrorEnvelope({ code: 'RATE_LIMITED', message: 'Tenant rate limit exceeded', retryable: true, correlation_id: correlationId }) }
    }
    const parsed = F59CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: parsed.error.issues.map((i) => i.message).join('; '), retryable: false, correlation_id: correlationId }) }
    }
    const input = parsed.data
    const reqHash = sha256Hex(canonicalJson(input))
    const existing = this.repo.findByIdempotencyKey(principal.tenantId, cleanKey)
    if (existing) {
      if (existing.request_hash !== reqHash) {
        return { ok: false, statusCode: 409, error: createErrorEnvelope({ code: 'IDEMPOTENCY_CONFLICT', message: 'Idempotency-Key reused with different request payload', retryable: false, correlation_id: correlationId }) }
      }
      const existingPayload = JSON.parse(existing.payload_json) as Record<string, unknown>
      return {
        ok: true,
        statusCode: 200,
        record: existing,
        payload: existingPayload,
        replayed: true,
        event: createCloudEvent({ type: F59_EVENT_TYPE, source: '/tera-rj/r31/f59', tenantId: principal.tenantId, correlationId, subject: existing.id, data: existingPayload }),
      }
    }

    const id = `f59_${randomUUID()}`
    const now = new Date().toISOString()
    const degradedFallback = this.breaker.getState(principal.tenantId) === 'OPEN'
    const status = (degradedFallback ? 'DEGRADED_FALLBACK' : 'PROCESSED') as 'DEGRADED_FALLBACK' | 'PROCESSED'
    const platformFeeCents = Math.round((input.price_cents * input.platform_fee_bps) / 10_000)
    const creatorPayoutCents = input.price_cents - platformFeeCents
    const previewWatermarkProof = sha256Hex(canonicalJson({ id, asset_key: input.asset_key, preview_watermark_id: input.preview_watermark_id }))
    const payload: Record<string, unknown> = {
      contract: F59_CONTRACT,
      id,
      asset_key: input.asset_key,
      creator_stripe_account: input.creator_stripe_account,
      price_cents: input.price_cents,
      currency: input.currency,
      platform_fee_cents: platformFeeCents,
      creator_payout_cents: creatorPayoutCents,
      paid: false,
      stripe_payment_intent_id: null,
      unlock_url: null,
      unlock_digest_sha256: null,
      unlock_signature_hex: null,
      preview_watermark_id: input.preview_watermark_id,
      preview_watermark_proof_sha256: previewWatermarkProof,
      unlock_latency_ms: input.unlock_latency_ms,
      sla_unlock_under_3s: input.unlock_latency_ms < 3000,
      degraded_fallback_used: degradedFallback,
      metadata: input.metadata ?? {},
    }
    const payloadJson = canonicalJson(payload)
    const auditChecksum = computeAuditChecksum(GENESIS, 'CREATE', payloadJson)
    const transitions: StateTransition[] = [{ from: null, to: status, timestamp: now, previous_checksum: GENESIS, checksum: auditChecksum }]
    const record: PersistedStateRecord = {
      id,
      tenant_id: principal.tenantId,
      idempotency_key: cleanKey,
      request_hash: reqHash,
      status,
      version: 1,
      payload_json: payloadJson,
      audit_checksum: auditChecksum,
      transitions,
      deleted_at: null,
      created_at: now,
      updated_at: now,
    }
    this.repo.insert(record)
    this.spans.emit({ trace_id: correlationId, span_id: randomUUID(), tenant_id: principal.tenantId, operation: 'f59.create', duration_ms: Number((performance.now() - started).toFixed(2)), status: 'OK', timestamp: now })
    return {
      ok: true,
      statusCode: 201,
      record,
      payload,
      replayed: false,
      event: createCloudEvent({ type: F59_EVENT_TYPE, source: '/tera-rj/r31/f59', tenantId: principal.tenantId, correlationId, subject: id, data: payload }),
    }
  }

  listRecords(principal: VerifiedPrincipal): F59ServiceResult {
    return { ok: true, statusCode: 200, records: this.repo.listByTenant(principal.tenantId) }
  }

  getRecord(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F59ServiceResult {
    const rec = this.repo.findById(principal.tenantId, id)
    if (!rec) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Pay-to-download gate not found', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, record: rec, payload: JSON.parse(rec.payload_json) as Record<string, unknown> }
  }

  updateRecord(principal: VerifiedPrincipal, id: string, rawBody: unknown, correlationId: string = randomUUID()): F59ServiceResult {
    const parsed = F59UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: parsed.error.issues.map((i) => i.message).join('; '), retryable: false, correlation_id: correlationId }) }
    }
    const existing = this.repo.findById(principal.tenantId, id)
    if (!existing) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Pay-to-download gate not found', retryable: false, correlation_id: correlationId }) }
    }
    if (existing.version !== parsed.data.expected_version) {
      return { ok: false, statusCode: 409, error: createErrorEnvelope({ code: 'VERSION_CONFLICT', message: 'Optimistic lock version mismatch', retryable: false, correlation_id: correlationId }) }
    }
    const current = JSON.parse(existing.payload_json) as Record<string, unknown>
    if (parsed.data.action === 'request_unlock' && current.paid !== true) {
      return { ok: false, statusCode: 402, error: createErrorEnvelope({ code: 'PAYMENT_REQUIRED', message: 'Stripe Checkout payment is required before unlocking master download', retryable: false, correlation_id: correlationId }) }
    }
    const now = new Date().toISOString()
    const isPaid = parsed.data.action === 'mark_paid' || current.paid === true
    const piId = parsed.data.stripe_payment_intent_id ?? (current.stripe_payment_intent_id as string | null) ?? `pi_${randomUUID().slice(0, 12)}`
    const unlockDigest = sha256Hex(canonicalJson({ id, asset_key: current.asset_key, stripe_payment_intent_id: piId, tenant_id: principal.tenantId }))
    const unlockSig = signUnlockReceipt(unlockDigest)
    const nextStatus = (isPaid ? 'COMPLETED' : existing.status) as 'COMPLETED' | 'PROCESSED' | 'DEGRADED_FALLBACK'
    const nextPayload: Record<string, unknown> = {
      ...current,
      paid: isPaid,
      stripe_payment_intent_id: piId,
      unlock_url: `https://r2.tera-rj.local/unlock/${encodeURIComponent(id)}?sig=${unlockSig}`,
      unlock_digest_sha256: unlockDigest,
      unlock_signature_hex: unlockSig,
      metadata: parsed.data.metadata ?? current.metadata ?? {},
    }
    const nextJson = canonicalJson(nextPayload)
    const nextChecksum = computeAuditChecksum(existing.audit_checksum, 'UPDATE', nextJson)
    const transitions: StateTransition[] = [
      ...existing.transitions,
      { from: existing.status, to: nextStatus, timestamp: now, previous_checksum: existing.audit_checksum, checksum: nextChecksum },
    ]
    const updated = this.repo.updateOptimistic(principal.tenantId, id, parsed.data.expected_version, {
      status: nextStatus,
      payload_json: nextJson,
      audit_checksum: nextChecksum,
      transitions,
      updated_at: now,
    })
    if (!updated.ok) {
      return { ok: false, statusCode: updated.reason === 'VERSION_CONFLICT' ? 409 : 404, error: createErrorEnvelope({ code: updated.reason, message: 'Failed to update pay-to-download gate', retryable: false, correlation_id: correlationId }) }
    }
    return {
      ok: true,
      statusCode: 200,
      record: updated.record,
      payload: nextPayload,
      event: createCloudEvent({ type: F59_EVENT_TYPE, source: '/tera-rj/r31/f59', tenantId: principal.tenantId, correlationId, subject: id, data: nextPayload }),
    }
  }

  deleteRecord(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F59ServiceResult {
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Pay-to-download gate not found', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
