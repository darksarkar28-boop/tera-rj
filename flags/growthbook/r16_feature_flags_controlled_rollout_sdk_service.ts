import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { VerifiedPrincipal } from '../../server/utils/authGuard.ts'
import {
  canonicalJson,
  computeAuditChecksum,
  createCloudEvent,
  createErrorEnvelope,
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
  F25_CONTRACT,
  F25_EVENT_TYPE,
  F25_STATE_TABLE,
  F25CreateRequestSchema,
  F25UpdateRequestSchema,
} from './r16_feature_flags_controlled_rollout_sdk_schema.ts'

export interface F25ServiceResult {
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
const SLA_TARGET_MS = 2

interface FlagEvaluation {
  bucket: number
  enabled: boolean
  variant: string
  reason: string
}

function evaluateFlag(
  tenantId: string,
  flagKey: string,
  subjectKey: string,
  rolloutPct: number,
  variants: string[],
  killSwitch: boolean,
): FlagEvaluation {
  const bucket = parseInt(sha256Hex(`${tenantId}:${flagKey}:${subjectKey}`).slice(0, 8), 16) % 100
  if (killSwitch) {
    return { bucket, enabled: false, variant: 'control', reason: 'KILL_SWITCH' }
  }
  if (bucket < rolloutPct) {
    const treatments = variants.slice(1)
    const variant = treatments[bucket % treatments.length] ?? 'treatment'
    return { bucket, enabled: true, variant, reason: 'ROLLOUT_BUCKET' }
  }
  return { bucket, enabled: false, variant: variants[0] ?? 'control', reason: 'OUT_OF_ROLLOUT' }
}

export class FeatureFlagsRolloutService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
  private readonly limiter = new TenantTokenBucketLimiter(100, 20)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F25_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F25ServiceResult {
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
    const parsed = F25CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid feature flag payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }),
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
        event: createCloudEvent({ type: F25_EVENT_TYPE, subject: existing.id, tenantId: principal.tenantId, correlationId, data: { id: existing.id, replayed: true } }),
      }
    }

    const degraded = input.simulate_pool_degraded || this.breaker.getState(principal.tenantId) === 'OPEN'
    if (input.simulate_pool_degraded) this.breaker.recordFailure(principal.tenantId)
    else if (!degraded) this.breaker.recordSuccess(principal.tenantId)

    const evalStart = performance.now()
    const evalResult = evaluateFlag(
      principal.tenantId,
      input.flag_key,
      input.subject_key,
      input.rollout_pct,
      input.variants,
      input.kill_switch,
    )
    const evaluationLatencyMs = Number((performance.now() - evalStart).toFixed(3))
    const totalLatencyMs = Number((performance.now() - started).toFixed(3))

    const payload: Record<string, unknown> = {
      schema_version: SCHEMA_VERSION,
      contract: F25_CONTRACT,
      flag_key: input.flag_key,
      subject_key: input.subject_key,
      rollout_pct: input.rollout_pct,
      variants: input.variants,
      kill_switch: input.kill_switch,
      bucket: evalResult.bucket,
      enabled: evalResult.enabled,
      variant: evalResult.variant,
      evaluation_reason: evalResult.reason,
      evaluation_latency_ms: evaluationLatencyMs,
      sla_target_ms: SLA_TARGET_MS,
      sla_met: evaluationLatencyMs < SLA_TARGET_MS,
      degraded_fallback_used: degraded,
      fallback_code: degraded ? 'OWN18_PROVIDER_UNAVAILABLE' : null,
    }

    const id = randomUUID()
    const now = new Date().toISOString()
    const status = degraded ? 'DEGRADED_FALLBACK' : 'PROCESSED'
    const c1 = computeAuditChecksum(GENESIS, 'null->RECEIVED', canonicalJson({ id, status: 'RECEIVED' }))
    const c2 = computeAuditChecksum(c1, `RECEIVED->${status}`, canonicalJson({ id, status, flag_key: input.flag_key, bucket: evalResult.bucket, variant: evalResult.variant }))
    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: now, previous_checksum: GENESIS, checksum: c1 },
      { from: 'RECEIVED', to: status, timestamp: now, previous_checksum: c1, checksum: c2, reason: degraded ? 'OWN18_PROVIDER_UNAVAILABLE' : 'FLAG_EVALUATED' },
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
    this.spans.emit({
      name: 'f25.flags.evaluate',
      tenantId: principal.tenantId,
      durationMs: totalLatencyMs,
      status: degraded ? 'DEGRADED' : 'OK',
      attributes: { flag_key: input.flag_key, bucket: evalResult.bucket, variant: evalResult.variant, eval_ms: evaluationLatencyMs },
    })

    return {
      ok: true,
      statusCode: 201,
      replayed: false,
      record,
      payload,
      event: createCloudEvent({
        type: F25_EVENT_TYPE,
        subject: id,
        tenantId: principal.tenantId,
        correlationId,
        data: { id, flag_key: input.flag_key, bucket: evalResult.bucket, variant: evalResult.variant, enabled: evalResult.enabled },
      }),
    }
  }

  getOrList(principal: VerifiedPrincipal, id?: string, correlationId: string = randomUUID()): F25ServiceResult {
    if (!id) {
      return { ok: true, statusCode: 200, records: this.repo.listByTenant(principal.tenantId, 50) }
    }
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const rec = this.repo.findById(principal.tenantId, id)
    if (!rec || rec.deleted_at) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Feature flag assignment not found', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, record: rec, payload: JSON.parse(rec.payload_json) as Record<string, unknown> }
  }

  updateFlag(principal: VerifiedPrincipal, id: string, rawBody: unknown, correlationId: string = randomUUID()): F25ServiceResult {
    const parsed = F25UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid feature flag update payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }) }
    }
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const current = this.repo.findById(principal.tenantId, id)
    if (!current || current.deleted_at) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Feature flag assignment not found or deleted', retryable: false, correlation_id: correlationId }) }
    }
    const prev = JSON.parse(current.payload_json) as Record<string, unknown>
    const flagKey = String(prev.flag_key ?? '')
    const subjectKey = String(prev.subject_key ?? '')
    const variants = Array.isArray(prev.variants) ? prev.variants.map((v) => String(v)) : ['control', 'treatment']
    const nextRolloutPct = parsed.data.rollout_pct ?? Number(prev.rollout_pct ?? 0)
    const nextKillSwitch = parsed.data.kill_switch ?? Boolean(prev.kill_switch ?? false)

    const evalStart = performance.now()
    const evalResult = evaluateFlag(principal.tenantId, flagKey, subjectKey, nextRolloutPct, variants, nextKillSwitch)
    const evaluationLatencyMs = Number((performance.now() - evalStart).toFixed(3))

    const nextPayload: Record<string, unknown> = {
      ...prev,
      rollout_pct: nextRolloutPct,
      kill_switch: nextKillSwitch,
      bucket: evalResult.bucket,
      enabled: evalResult.enabled,
      variant: evalResult.variant,
      evaluation_reason: evalResult.reason,
      evaluation_latency_ms: evaluationLatencyMs,
      sla_target_ms: SLA_TARGET_MS,
      sla_met: evaluationLatencyMs < SLA_TARGET_MS,
    }
    const nextStatus = parsed.data.status ?? current.status
    const now = new Date().toISOString()
    const nextChecksum = computeAuditChecksum(
      current.audit_checksum,
      `${current.status}->${nextStatus}`,
      canonicalJson({ id, version: current.version + 1, rollout_pct: nextRolloutPct, kill_switch: nextKillSwitch, variant: evalResult.variant }),
    )
    const transitions: StateTransition[] = [
      ...current.transitions,
      { from: current.status, to: nextStatus, timestamp: now, previous_checksum: current.audit_checksum, checksum: nextChecksum, reason: 'FLAG_UPDATED' },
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
    this.spans.emit({
      name: 'f25.flags.update',
      tenantId: principal.tenantId,
      durationMs: evaluationLatencyMs,
      status: 'OK',
      attributes: { flag_key: flagKey, rollout_pct: nextRolloutPct, kill_switch: nextKillSwitch, variant: evalResult.variant },
    })
    return {
      ok: true,
      statusCode: 200,
      record: updated.record,
      payload: nextPayload,
      event: createCloudEvent({
        type: F25_EVENT_TYPE,
        subject: id,
        tenantId: principal.tenantId,
        correlationId,
        data: { id, version: updated.record.version, rollout_pct: nextRolloutPct, kill_switch: nextKillSwitch, variant: evalResult.variant, enabled: evalResult.enabled },
      }),
    }
  }

  softDelete(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F25ServiceResult {
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Feature flag assignment not found or already deleted', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
