import { generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { VerifiedPrincipal } from '../../server/utils/authGuard.ts'
import { getValidatedEnv, type ValidatedEnv } from '../../server/utils/env.ts'
import {
  canonicalJson,
  compileBoundedDag,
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
  type PipelineStatus,
  type StateTransition,
} from '../shared/r31_prod_kernel.ts'
import {
  DEFAULT_F05_POLICY_DAG,
  F05_ENTITY,
  F05_EVENT_TYPE,
  F05CreateRequestSchema,
  F05UpdateRequestSchema,
} from './quota_abuse_rate_guarded_public_api_schema.ts'

export interface F05ExecutionResult {
  ok: boolean
  statusCode: number
  replayed?: boolean
  record?: PersistedStateRecord
  payload?: Record<string, unknown>
  events?: CloudEventEnvelope<Record<string, unknown>>[]
  error?: ErrorEnvelope
}

export class QuotaAbuseRateGuardedApiService {
  private readonly db: DatabaseSync
  private readonly repo: SqliteStateRepository
  private readonly env: ValidatedEnv
  private readonly breaker: TenantCircuitBreaker
  private readonly limiter: TenantTokenBucketLimiter
  private readonly spans: OTelSpanRingBuffer
  private readonly signingKeys = generateKeyPairSync('ed25519')

  constructor(
    db: DatabaseSync,
    options: { env?: ValidatedEnv; breaker?: TenantCircuitBreaker; limiter?: TenantTokenBucketLimiter; spans?: OTelSpanRingBuffer } = {},
  ) {
    this.db = db
    this.repo = new SqliteStateRepository(db, F05_ENTITY)
    this.env = options.env ?? getValidatedEnv()
    this.breaker = options.breaker ?? new TenantCircuitBreaker(5, 30_000, 15_000)
    this.limiter = options.limiter ?? new TenantTokenBucketLimiter(60, 10)
    this.spans = options.spans ?? new OTelSpanRingBuffer(1000)
  }

  getConsumedUnits(tenantId: string): number {
    const row = this.db
      .prepare('SELECT COALESCE(SUM(units_consumed), 0) AS total FROM tera_rj_core_f05_usage_ledger WHERE tenant_id = ?')
      .get(tenantId) as { total: number } | undefined
    return Number(row?.total ?? 0)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F05ExecutionResult {
    const started = performance.now()
    const rate = this.limiter.consume(principal.tenantId)
    if (!rate.allowed) {
      return {
        ok: false,
        statusCode: 429,
        error: createErrorEnvelope({
          code: 'OWN31_RATE_LIMITED',
          message: 'Per-tenant adaptive token bucket exhausted',
          retryable: true,
          correlation_id: correlationId,
        }),
      }
    }

    if (!idempotencyKey || !idempotencyKey.trim()) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'OWN31_MISSING_IDEMPOTENCY_KEY',
          message: 'Idempotency-Key header is required',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const parsed = F05CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'OWN31_INVALID_SCHEMA',
          message: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const req = parsed.data
    const dag = req.policy_dag && req.policy_dag.length > 0 ? req.policy_dag : DEFAULT_F05_POLICY_DAG
    const compiled = compileBoundedDag(dag, 32, 8)
    if (!compiled.ok) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'OWN31_INVALID_POLICY_DAG',
          message: compiled.message,
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const requestHash = sha256Hex(canonicalJson(req))
    const existing = this.repo.findByIdempotencyKey(principal.tenantId, idempotencyKey)
    if (existing) {
      if (existing.request_hash !== requestHash) {
        return {
          ok: false,
          statusCode: 409,
          error: createErrorEnvelope({
            code: 'OWN31_IDEMPOTENCY_CONFLICT',
            message: 'Idempotency-Key reused with conflicting payload',
            retryable: false,
            correlation_id: correlationId,
          }),
        }
      }
      return {
        ok: true,
        statusCode: 200,
        replayed: true,
        record: existing,
        payload: JSON.parse(existing.payload_json) as Record<string, unknown>,
        events: [],
      }
    }

    const consumedBefore = this.getConsumedUnits(principal.tenantId)
    if (consumedBefore + req.units_requested > req.tenant_budget_limit) {
      return {
        ok: false,
        statusCode: 429,
        error: createErrorEnvelope({
          code: 'OWN31_QUOTA_EXCEEDED',
          message: `Tenant quota exceeded (${consumedBefore} + ${req.units_requested} > ${req.tenant_budget_limit})`,
          retryable: false,
          correlation_id: correlationId,
          details: { consumed_units: consumedBefore, budget_limit: req.tenant_budget_limit },
        }),
      }
    }

    const recordId = randomUUID()
    const now = new Date().toISOString()
    const degraded = req.simulate_pool_degraded || this.breaker.getState(principal.tenantId) === 'OPEN'
    if (req.simulate_pool_degraded) this.breaker.recordFailure(principal.tenantId)
    else this.breaker.recordSuccess(principal.tenantId)

    const digestInput = canonicalJson({ recordId, tenantId: principal.tenantId, action: req.action, units: req.units_requested, order: compiled.order })
    const digestSha256 = sha256Hex(digestInput)
    const hmacProof = hmacSha256Hex(digestSha256, this.env.TERA_RJ_AUTH_SIGNING_SECRET)
    const ed25519Sig = sign(null, Buffer.from(digestSha256, 'utf8'), this.signingKeys.privateKey)
    const ed25519Verified = verify(null, Buffer.from(digestSha256, 'utf8'), this.signingKeys.publicKey, ed25519Sig)

    // Append immutable usage ledger entry (DELETE never refunds this row)
    this.db.prepare(`
      INSERT INTO tera_rj_core_f05_usage_ledger (id, tenant_id, actor_id, resource_id, units_consumed, digest_sha256, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(randomUUID(), principal.tenantId, principal.actorId, recordId, req.units_requested, digestSha256, now)

    const consumedAfter = this.getConsumedUnits(principal.tenantId)
    const fallbackError = degraded
      ? createErrorEnvelope({
          code: 'OWN18_PROVIDER_UNAVAILABLE',
          message: 'Upstream quota sync degraded; local cryptographic boundary enforced',
          retryable: true,
          degraded_fallback_used: true,
          correlation_id: correlationId,
        })
      : undefined

    const payload: Record<string, unknown> = {
      schema_version: SCHEMA_VERSION,
      action: req.action,
      units_requested: req.units_requested,
      consumed_units: consumedAfter,
      remaining_budget: Math.max(0, req.tenant_budget_limit - consumedAfter),
      dag_order: compiled.order,
      digest_sha256: digestSha256,
      hmac_proof: hmacProof,
      ed25519_signature_b64: ed25519Sig.toString('base64url'),
      ed25519_verified: ed25519Verified,
      degraded_fallback_used: degraded,
      ...(fallbackError ? { error: fallbackError } : {}),
      correlation_id: correlationId,
      duration_ms: Number((performance.now() - started).toFixed(2)),
    }

    const payloadJson = canonicalJson(payload)
    const steps: PipelineStatus[] = degraded
      ? ['RECEIVED', 'VALIDATED', 'DEGRADED_FALLBACK']
      : ['RECEIVED', 'VALIDATED', 'PROCESSED', 'COMPLETED']
    let prevChecksum = 'GENESIS'
    let prevState: PipelineStatus | null = null
    const transitions: StateTransition[] = []
    const events: CloudEventEnvelope<Record<string, unknown>>[] = []

    for (const step of steps) {
      const checksum = computeAuditChecksum(prevChecksum, `${prevState ?? 'NONE'}->${step}`, payloadJson)
      transitions.push({ from: prevState, to: step, timestamp: now, previous_checksum: prevChecksum, checksum })
      events.push(
        createCloudEvent({
          type: F05_EVENT_TYPE,
          subject: recordId,
          tenantId: principal.tenantId,
          correlationId,
          data: { entity: F05_ENTITY, status: step, audit_checksum: checksum, consumed_units: consumedAfter },
        }),
      )
      prevChecksum = checksum
      prevState = step
    }

    const record: PersistedStateRecord = {
      id: recordId,
      tenant_id: principal.tenantId,
      idempotency_key: idempotencyKey,
      request_hash: requestHash,
      status: steps[steps.length - 1],
      version: 1,
      payload_json: payloadJson,
      audit_checksum: prevChecksum,
      transitions,
      deleted_at: null,
      created_at: now,
      updated_at: now,
    }

    this.repo.insert(record)
    this.spans.emit({ feature: 'R31-F05', tenantId: principal.tenantId, recordId, consumedAfter })
    return { ok: true, statusCode: 201, replayed: false, record, payload, events }
  }

  getOrList(principal: VerifiedPrincipal, id?: string): F05ExecutionResult {
    if (!id) {
      const items = this.repo.listByTenant(principal.tenantId)
      return {
        ok: true,
        statusCode: 200,
        payload: { items, count: items.length, consumed_units: this.getConsumedUnits(principal.tenantId) },
      }
    }
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Cross-tenant access denied', retryable: false }) }
    }
    const record = this.repo.findById(principal.tenantId, id)
    if (!record) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'OWN31_NOT_FOUND', message: 'Record not found', retryable: false }) }
    }
    return { ok: true, statusCode: 200, record, payload: JSON.parse(record.payload_json) as Record<string, unknown> }
  }

  updateOptimistic(principal: VerifiedPrincipal, id: string, rawBody: unknown): F05ExecutionResult {
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Cross-tenant access denied', retryable: false }) }
    }
    const parsed = F05UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({ code: 'OWN31_INVALID_SCHEMA', message: parsed.error.issues.map((i) => i.message).join('; '), retryable: false }),
      }
    }
    const current = this.repo.findById(principal.tenantId, id, true)
    if (!current || current.deleted_at) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'OWN31_NOT_FOUND', message: 'Record not found or deleted', retryable: false }) }
    }
    const nextPayload = {
      ...(JSON.parse(current.payload_json) as Record<string, unknown>),
      ...(parsed.data.action ? { action: parsed.data.action } : {}),
    }
    const nextJson = canonicalJson(nextPayload)
    const now = new Date().toISOString()
    const nextChecksum = computeAuditChecksum(current.audit_checksum, `${current.status}->COMPLETED`, nextJson)
    const transitions: StateTransition[] = [
      ...current.transitions,
      { from: current.status, to: 'COMPLETED', timestamp: now, previous_checksum: current.audit_checksum, checksum: nextChecksum },
    ]
    const updated = this.repo.updateOptimistic(principal.tenantId, id, parsed.data.expected_version, {
      status: 'COMPLETED',
      payload_json: nextJson,
      audit_checksum: nextChecksum,
      transitions,
      updated_at: now,
    })
    if (!updated.ok) {
      return {
        ok: false,
        statusCode: updated.reason === 'VERSION_CONFLICT' ? 409 : 404,
        error: createErrorEnvelope({
          code: updated.reason === 'VERSION_CONFLICT' ? 'OWN31_VERSION_CONFLICT' : 'OWN31_NOT_FOUND',
          message: updated.reason === 'VERSION_CONFLICT' ? 'Optimistic version conflict' : 'Record not found',
          retryable: false,
        }),
      }
    }
    return { ok: true, statusCode: 200, record: updated.record, payload: nextPayload }
  }

  softDelete(principal: VerifiedPrincipal, id: string): F05ExecutionResult {
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Cross-tenant access denied', retryable: false }) }
    }
    // Soft-delete trace only; immutable usage ledger is never decremented
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'OWN31_NOT_FOUND', message: 'Record not found', retryable: false }) }
    }
    return { ok: true, statusCode: 200, payload: { id, deleted: true, consumed_units: this.getConsumedUnits(principal.tenantId) } }
  }
}
