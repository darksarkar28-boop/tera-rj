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
  F20_CONTRACT,
  F20_EVENT_TYPE,
  F20_STATE_TABLE,
  F20CreateRequestSchema,
  F20UpdateRequestSchema,
} from './stripe_usage_metering_self_serve_billing_schema.ts'

export interface F20ServiceResult {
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

const TIER_LIMITS: Record<'free' | 'pro' | 'team' | 'enterprise', number> = {
  free: 10_000,
  pro: 250_000,
  team: 2_500_000,
  enterprise: 50_000_000,
}

function verifyStripeSignature(payloadText: string, providedHex: string): boolean {
  const env = getValidatedEnv()
  const expected = hmacSha256Hex(payloadText, env.TERA_RJ_AUTH_SIGNING_SECRET)
  const a = Buffer.from(expected, 'hex')
  const b = Buffer.from(providedHex, 'hex')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

export class StripeUsageMeteringService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
  private readonly limiter = new TenantTokenBucketLimiter(100, 20)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F20_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F20ServiceResult {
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
    const parsed = F20CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid billing metering payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }),
      }
    }
    const input = parsed.data
    if (input.stripe_signature_hex) {
      const signedInput = `${principal.tenantId}:${input.billing_window}:${input.meter_name}:${input.usage_units}`
      if (!verifyStripeSignature(signedInput, input.stripe_signature_hex)) {
        return {
          ok: false,
          statusCode: 401,
          error: createErrorEnvelope({ code: 'INVALID_STRIPE_SIGNATURE', message: 'Stripe HMAC-SHA256 signature verification failed', retryable: false, correlation_id: correlationId }),
        }
      }
    }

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
        event: createCloudEvent({ type: F20_EVENT_TYPE, subject: existing.id, tenantId: principal.tenantId, correlationId, data: { id: existing.id, replayed: true } }),
      }
    }

    const degraded = input.simulate_pool_degraded || this.breaker.getState(principal.tenantId) === 'OPEN'
    if (input.simulate_pool_degraded) this.breaker.recordFailure(principal.tenantId)
    else if (!degraded) this.breaker.recordSuccess(principal.tenantId)

    const entitlementLimit = TIER_LIMITS[input.plan_tier]
    const overageUnits = Math.max(0, input.usage_units - entitlementLimit)
    const entitlementStatus = overageUnits > 0 ? 'OVERAGE_WARNING' : 'WITHIN_QUOTA'
    const entitlementLatencyMs = Number((performance.now() - started).toFixed(3))

    const payload: Record<string, unknown> = {
      schema_version: SCHEMA_VERSION,
      contract: F20_CONTRACT,
      plan_tier: input.plan_tier,
      billing_window: input.billing_window,
      meter_name: input.meter_name,
      consumed_units: input.usage_units,
      entitlement_limit: entitlementLimit,
      overage_units: overageUnits,
      entitlement_status: entitlementStatus,
      immutable_ledger_refund_allowed: false,
      stripe_customer_ref: input.stripe_customer_ref ?? null,
      stripe_signature_verified: Boolean(input.stripe_signature_hex),
      entitlement_check_ms: entitlementLatencyMs,
      sla_target_ms: 10,
      degraded_fallback_used: degraded,
      fallback_code: degraded ? 'OWN18_PROVIDER_UNAVAILABLE' : null,
    }

    const id = randomUUID()
    const now = new Date().toISOString()
    const status = degraded ? 'DEGRADED_FALLBACK' : 'PROCESSED'
    const c1 = computeAuditChecksum(GENESIS, 'null->RECEIVED', canonicalJson({ id, status: 'RECEIVED' }))
    const c2 = computeAuditChecksum(c1, `RECEIVED->${status}`, canonicalJson({ id, status, consumed_units: input.usage_units, plan_tier: input.plan_tier }))
    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: now, previous_checksum: GENESIS, checksum: c1 },
      { from: 'RECEIVED', to: status, timestamp: now, previous_checksum: c1, checksum: c2, reason: degraded ? 'OWN18_PROVIDER_UNAVAILABLE' : 'USAGE_METERED' },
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
    this.spans.emit({ name: 'f20.billing.meter', tenantId: principal.tenantId, durationMs: entitlementLatencyMs, status: degraded ? 'DEGRADED' : 'OK', attributes: { plan_tier: input.plan_tier, meter_name: input.meter_name } })

    return {
      ok: true,
      statusCode: 201,
      replayed: false,
      record,
      payload,
      event: createCloudEvent({ type: F20_EVENT_TYPE, subject: id, tenantId: principal.tenantId, correlationId, data: { id, plan_tier: input.plan_tier, consumed_units: input.usage_units, entitlement_status: entitlementStatus } }),
    }
  }

  getOrList(principal: VerifiedPrincipal, id?: string, correlationId: string = randomUUID()): F20ServiceResult {
    if (!id) {
      return { ok: true, statusCode: 200, records: this.repo.listByTenant(principal.tenantId, 50) }
    }
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const rec = this.repo.findById(principal.tenantId, id)
    if (!rec || rec.deleted_at) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Billing entitlement record not found', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, record: rec, payload: JSON.parse(rec.payload_json) as Record<string, unknown> }
  }

  updateEntitlement(principal: VerifiedPrincipal, id: string, rawBody: unknown, correlationId: string = randomUUID()): F20ServiceResult {
    const parsed = F20UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid billing update payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }) }
    }
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const current = this.repo.findById(principal.tenantId, id)
    if (!current || current.deleted_at) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Billing entitlement record not found or deleted', retryable: false, correlation_id: correlationId }) }
    }
    const prev = JSON.parse(current.payload_json) as Record<string, unknown>
    const nextTier = parsed.data.plan_tier ?? (prev.plan_tier as 'free' | 'pro' | 'team' | 'enterprise')
    const nextUnits = Number(prev.consumed_units ?? 0) + Number(parsed.data.additional_usage_units ?? 0)
    const nextLimit = TIER_LIMITS[nextTier]
    const nextOverage = Math.max(0, nextUnits - nextLimit)
    const nextPayload: Record<string, unknown> = {
      ...prev,
      plan_tier: nextTier,
      consumed_units: nextUnits,
      entitlement_limit: nextLimit,
      overage_units: nextOverage,
      entitlement_status: nextOverage > 0 ? 'OVERAGE_WARNING' : 'WITHIN_QUOTA',
    }
    const nextStatus = parsed.data.status ?? current.status
    const now = new Date().toISOString()
    const nextChecksum = computeAuditChecksum(current.audit_checksum, `${current.status}->${nextStatus}`, canonicalJson({ id, version: current.version + 1, consumed_units: nextUnits, plan_tier: nextTier }))
    const transitions: StateTransition[] = [
      ...current.transitions,
      { from: current.status, to: nextStatus, timestamp: now, previous_checksum: current.audit_checksum, checksum: nextChecksum, reason: 'ENTITLEMENT_UPDATED' },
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
    return {
      ok: true,
      statusCode: 200,
      record: updated.record,
      payload: nextPayload,
      event: createCloudEvent({ type: F20_EVENT_TYPE, subject: id, tenantId: principal.tenantId, correlationId, data: { id, version: updated.record.version, consumed_units: nextUnits } }),
    }
  }

  softDelete(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F20ServiceResult {
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Billing entitlement record not found or already deleted', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
