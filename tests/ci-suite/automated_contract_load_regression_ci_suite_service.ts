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
  F15_EVENT_TYPE,
  F15_STATE_TABLE,
  F15CreateRequestSchema,
  F15UpdateRequestSchema,
} from './automated_contract_load_regression_ci_suite_schema.ts'

export interface F15ServiceResult {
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
const MAX_CI_RUNTIME_MS = 480_000

export class AutomatedCiSuiteService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
  private readonly limiter = new TenantTokenBucketLimiter(80, 15)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F15_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F15ServiceResult {
    const cleanKey = (idempotencyKey ?? '').trim()
    if (!cleanKey) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'MISSING_IDEMPOTENCY_KEY', message: 'Idempotency-Key header is required', retryable: false, correlation_id: correlationId }) }
    }
    const rl = this.limiter.consume(principal.tenantId)
    if (!rl.allowed) {
      return { ok: false, statusCode: 429, error: createErrorEnvelope({ code: 'RATE_LIMITED', message: 'Tenant rate limit exceeded', retryable: true, correlation_id: correlationId }) }
    }
    const parsed = F15CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid CI quality snapshot payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }) }
    }
    const input = parsed.data
    if (input.idor_blocked_count > input.idor_probe_count) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'INVALID_PROBE_RATIO', message: 'idor_blocked_count cannot exceed idor_probe_count', retryable: false, correlation_id: correlationId }) }
    }
    const requestHash = sha256Hex(canonicalJson(input))
    const existing = this.repo.findByIdempotencyKey(principal.tenantId, cleanKey)
    if (existing) {
      if (existing.request_hash !== requestHash) {
        return { ok: false, statusCode: 409, error: createErrorEnvelope({ code: 'IDEMPOTENCY_CONFLICT', message: 'Idempotency-Key reused with different payload', retryable: false, correlation_id: correlationId }) }
      }
      return {
        ok: true,
        statusCode: 200,
        replayed: true,
        record: existing,
        payload: JSON.parse(existing.payload_json) as Record<string, unknown>,
        event: createCloudEvent({ type: F15_EVENT_TYPE, subject: existing.id, tenantId: principal.tenantId, correlationId, data: { id: existing.id, replayed: true } }),
      }
    }

    const degraded = input.simulate_pool_degraded || this.breaker.getState(principal.tenantId) === 'OPEN'
    if (input.simulate_pool_degraded) this.breaker.recordFailure(principal.tenantId)
    else if (!degraded) this.breaker.recordSuccess(principal.tenantId)

    const schemaDriftDetected = input.openapi_spec_sha256 !== input.baseline_spec_sha256
    const idorFuzzPassed = input.idor_blocked_count === input.idor_probe_count
    const slaRuntimePassed = input.runtime_ms <= MAX_CI_RUNTIME_MS
    const gatePassed = !degraded && !schemaDriftDetected && idorFuzzPassed && slaRuntimePassed

    const payload: Record<string, unknown> = {
      schema_version: SCHEMA_VERSION,
      suite_name: input.suite_name,
      git_sha: input.git_sha,
      openapi_spec_sha256: input.openapi_spec_sha256,
      baseline_spec_sha256: input.baseline_spec_sha256,
      schema_drift_detected: schemaDriftDetected,
      idor_probe_count: input.idor_probe_count,
      idor_blocked_count: input.idor_blocked_count,
      idor_fuzz_passed: idorFuzzPassed,
      runtime_ms: input.runtime_ms,
      sla_runtime_passed: slaRuntimePassed,
      gate_passed: gatePassed,
      degraded_fallback_used: degraded,
      ...(degraded ? { fallback_code: 'OWN18_PROVIDER_UNAVAILABLE' } : {}),
    }

    const payloadJson = canonicalJson(payload)
    const status = degraded ? 'DEGRADED_FALLBACK' : gatePassed ? 'PROCESSED' : 'FAILED'
    const c1 = computeAuditChecksum(GENESIS, 'INIT->RECEIVED', payloadJson)
    const c2 = computeAuditChecksum(c1, `RECEIVED->${status}`, payloadJson)
    const ts = new Date().toISOString()
    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: ts, previous_checksum: GENESIS, checksum: c1 },
      { from: 'RECEIVED', to: status, timestamp: ts, previous_checksum: c1, checksum: c2, ...(degraded ? { reason: 'OWN18_PROVIDER_UNAVAILABLE' } : {}) },
    ]
    const record: PersistedStateRecord = {
      id: randomUUID(),
      tenant_id: principal.tenantId,
      idempotency_key: cleanKey,
      request_hash: requestHash,
      status,
      version: 1,
      payload_json: payloadJson,
      audit_checksum: c2,
      transitions,
      deleted_at: null,
      created_at: ts,
      updated_at: ts,
    }
    this.repo.insert(record)
    this.spans.emit({ op: 'f15.ci.snapshot', tenant_id: principal.tenantId, gate_passed: gatePassed, drift: schemaDriftDetected })
    return {
      ok: true,
      statusCode: 201,
      replayed: false,
      record,
      payload,
      event: createCloudEvent({ type: F15_EVENT_TYPE, subject: record.id, tenantId: principal.tenantId, correlationId, data: { id: record.id, gate_passed: gatePassed, schema_drift_detected: schemaDriftDetected } }),
    }
  }

  getOrList(principal: VerifiedPrincipal, id?: string): F15ServiceResult {
    if (id) {
      const found = this.repo.findById(principal.tenantId, id, false)
      if (!found) {
        const owner = this.repo.findOwnerTenant(id)
        if (owner && owner !== principal.tenantId) {
          return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Cross-tenant access denied', retryable: false, correlation_id: randomUUID() }) }
        }
        return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'CI snapshot not found', retryable: false, correlation_id: randomUUID() }) }
      }
      return { ok: true, statusCode: 200, record: found, payload: JSON.parse(found.payload_json) as Record<string, unknown> }
    }
    return { ok: true, statusCode: 200, records: this.repo.listByTenant(principal.tenantId, 50) }
  }

  updateOptimistic(principal: VerifiedPrincipal, id: string, rawBody: unknown, correlationId: string = randomUUID()): F15ServiceResult {
    const parsed = F15UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid CI snapshot update payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }) }
    }
    const existing = this.repo.findById(principal.tenantId, id, false)
    if (!existing) {
      const owner = this.repo.findOwnerTenant(id)
      if (owner && owner !== principal.tenantId) {
        return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Cross-tenant access denied', retryable: false, correlation_id: correlationId }) }
      }
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'CI snapshot not found', retryable: false, correlation_id: correlationId }) }
    }
    const input = parsed.data
    if (existing.version !== input.expected_version) {
      return { ok: false, statusCode: 409, error: createErrorEnvelope({ code: 'VERSION_CONFLICT', message: `Expected version ${input.expected_version} but current is ${existing.version}`, retryable: true, correlation_id: correlationId }) }
    }
    const current = JSON.parse(existing.payload_json) as Record<string, unknown>
    const nextBaseline = input.baseline_spec_sha256 ?? String(current.baseline_spec_sha256 ?? '')
    const drift = String(current.openapi_spec_sha256 ?? '') !== nextBaseline
    const nextPayload: Record<string, unknown> = {
      ...current,
      baseline_spec_sha256: nextBaseline,
      schema_drift_detected: drift,
    }
    const payloadJson = canonicalJson(nextPayload)
    const now = new Date().toISOString()
    const nextStatus = input.status ?? existing.status
    const nextChecksum = computeAuditChecksum(existing.audit_checksum, `${existing.status}->${nextStatus}`, payloadJson)
    const updated = this.repo.updateOptimistic(principal.tenantId, id, input.expected_version, {
      status: nextStatus,
      payload_json: payloadJson,
      audit_checksum: nextChecksum,
      transitions: [...existing.transitions, { from: existing.status, to: nextStatus, timestamp: now, previous_checksum: existing.audit_checksum, checksum: nextChecksum }],
      updated_at: now,
    })
    if (!updated.ok) {
      return { ok: false, statusCode: updated.reason === 'NOT_FOUND' ? 404 : 409, error: createErrorEnvelope({ code: updated.reason, message: 'Concurrent modification detected', retryable: true, correlation_id: correlationId }) }
    }
    return {
      ok: true,
      statusCode: 200,
      record: updated.record,
      payload: nextPayload,
      event: createCloudEvent({ type: F15_EVENT_TYPE, subject: id, tenantId: principal.tenantId, correlationId, data: { id, version: updated.record.version, schema_drift_detected: drift } }),
    }
  }

  softDelete(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F15ServiceResult {
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Cross-tenant access denied', retryable: false, correlation_id: correlationId }) }
    }
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'CI snapshot not found', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
