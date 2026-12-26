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
  F19_CONTRACT,
  F19_EVENT_TYPE,
  F19_STATE_TABLE,
  F19CreateRequestSchema,
  F19UpdateRequestSchema,
  type F19ImportItem,
  type F19OnboardingStage,
} from './zero_friction_importer_interactive_templates_schema.ts'

export interface F19ServiceResult {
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
const LCP_BUDGET_MS = 1200
const FALLBACK_BUDGET_MS = 500

const STAGE_ORDER: Record<F19OnboardingStage, number> = {
  INIT: 0,
  IMPORT_VALIDATED: 1,
  TEMPLATE_BOUND: 2,
  ACTIVATED: 3,
}

function deduplicateItems(items: F19ImportItem[]): F19ImportItem[] {
  const seen = new Set<string>()
  const unique: F19ImportItem[] = []
  for (const item of items) {
    const key = `${item.label}\0${item.value}`
    if (!seen.has(key)) {
      seen.add(key)
      unique.push({ label: item.label, value: item.value })
    }
  }
  return unique
}

function isStageTransitionAllowed(fromStage: F19OnboardingStage, toStage: F19OnboardingStage): boolean {
  return STAGE_ORDER[toStage] >= STAGE_ORDER[fromStage]
}

function parseStage(value: unknown): F19OnboardingStage {
  if (value === 'INIT' || value === 'IMPORT_VALIDATED' || value === 'TEMPLATE_BOUND' || value === 'ACTIVATED') {
    return value
  }
  return 'INIT'
}

export class OnboardingImporterService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
  private readonly limiter = new TenantTokenBucketLimiter(100, 20)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F19_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F19ServiceResult {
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
    const parsed = F19CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid onboarding import payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }),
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
        event: createCloudEvent({ type: F19_EVENT_TYPE, subject: existing.id, tenantId: principal.tenantId, correlationId, data: { id: existing.id, replayed: true } }),
      }
    }

    const dedupedItems = deduplicateItems(input.items)
    const batchDigest = sha256Hex(canonicalJson(dedupedItems))
    const degraded = input.simulate_pool_degraded || this.breaker.getState(principal.tenantId) === 'OPEN'
    if (input.simulate_pool_degraded) this.breaker.recordFailure(principal.tenantId)
    else if (!degraded) this.breaker.recordSuccess(principal.tenantId)

    const elapsedMs = Number((performance.now() - started).toFixed(3))
    const withinLcpBudget = elapsedMs < LCP_BUDGET_MS
    const withinFallbackBudget = !degraded || elapsedMs < FALLBACK_BUDGET_MS
    const effectiveStage: F19OnboardingStage = degraded ? 'INIT' : input.onboarding_stage
    const status = degraded ? 'DEGRADED_FALLBACK' : effectiveStage === 'ACTIVATED' ? 'COMPLETED' : 'PROCESSED'

    const payload: Record<string, unknown> = {
      schema_version: SCHEMA_VERSION,
      contract: F19_CONTRACT,
      source_format: input.source_format,
      template_id: input.template_id,
      onboarding_stage: effectiveStage,
      raw_item_count: input.items.length,
      deduplicated_item_count: dedupedItems.length,
      batch_digest_sha256: batchDigest,
      lcp_budget_ms: LCP_BUDGET_MS,
      elapsed_ms: elapsedMs,
      within_lcp_budget: withinLcpBudget,
      fallback_budget_ms: FALLBACK_BUDGET_MS,
      within_fallback_budget: withinFallbackBudget,
      degraded_fallback_used: degraded,
      ...(degraded ? { fallback_code: 'OWN18_PROVIDER_UNAVAILABLE' } : {}),
    }

    const payloadJson = canonicalJson(payload)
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
    this.spans.emit({ op: 'f19.onboarding.import', tenant_id: principal.tenantId, format: input.source_format, stage: effectiveStage })
    return {
      ok: true,
      statusCode: 201,
      replayed: false,
      record,
      payload,
      event: createCloudEvent({ type: F19_EVENT_TYPE, subject: record.id, tenantId: principal.tenantId, correlationId, data: { id: record.id, onboarding_stage: effectiveStage, deduplicated_item_count: dedupedItems.length } }),
    }
  }

  getOrList(principal: VerifiedPrincipal, id?: string): F19ServiceResult {
    if (id) {
      const found = this.repo.findById(principal.tenantId, id, false)
      if (!found) {
        const owner = this.repo.findOwnerTenant(id)
        if (owner && owner !== principal.tenantId) {
          return {
            ok: false,
            statusCode: 403,
            error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Cross-tenant access denied', retryable: false, correlation_id: randomUUID() }),
          }
        }
        return {
          ok: false,
          statusCode: 404,
          error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Onboarding import record not found', retryable: false, correlation_id: randomUUID() }),
        }
      }
      return { ok: true, statusCode: 200, record: found, payload: JSON.parse(found.payload_json) as Record<string, unknown> }
    }
    return { ok: true, statusCode: 200, records: this.repo.listByTenant(principal.tenantId, 50) }
  }

  advanceOnboarding(
    principal: VerifiedPrincipal,
    id: string,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F19ServiceResult {
    const started = performance.now()
    const parsed = F19UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid onboarding update payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }),
      }
    }
    const existing = this.repo.findById(principal.tenantId, id, false)
    if (!existing) {
      const owner = this.repo.findOwnerTenant(id)
      if (owner && owner !== principal.tenantId) {
        return {
          ok: false,
          statusCode: 403,
          error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Cross-tenant access denied', retryable: false, correlation_id: correlationId }),
        }
      }
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Onboarding import record not found', retryable: false, correlation_id: correlationId }),
      }
    }
    const input = parsed.data
    if (existing.version !== input.expected_version) {
      return {
        ok: false,
        statusCode: 409,
        error: createErrorEnvelope({ code: 'VERSION_CONFLICT', message: `Expected version ${input.expected_version} but current is ${existing.version}`, retryable: true, correlation_id: correlationId }),
      }
    }

    const current = JSON.parse(existing.payload_json) as Record<string, unknown>
    const currentStage = parseStage(current.onboarding_stage)
    const nextStage: F19OnboardingStage = input.onboarding_stage ?? currentStage
    if (!isStageTransitionAllowed(currentStage, nextStage)) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({ code: 'INVALID_STAGE_TRANSITION', message: `Cannot regress onboarding stage from ${currentStage} to ${nextStage}`, retryable: false, correlation_id: correlationId }),
      }
    }

    const elapsedMs = Number((performance.now() - started).toFixed(3))
    const nextStatus = input.status ?? (nextStage === 'ACTIVATED' ? 'COMPLETED' : 'PROCESSED')
    const nextPayload: Record<string, unknown> = {
      ...current,
      onboarding_stage: nextStage,
      template_id: input.template_id ?? current.template_id,
      elapsed_ms: elapsedMs,
      within_lcp_budget: elapsedMs < LCP_BUDGET_MS,
      updated_by: principal.actorId,
    }
    const payloadJson = canonicalJson(nextPayload)
    const now = new Date().toISOString()
    const nextChecksum = computeAuditChecksum(existing.audit_checksum, `${existing.status}->${nextStatus}`, payloadJson)
    const updated = this.repo.updateOptimistic(principal.tenantId, id, input.expected_version, {
      status: nextStatus,
      payload_json: payloadJson,
      audit_checksum: nextChecksum,
      transitions: [...existing.transitions, { from: existing.status, to: nextStatus, timestamp: now, previous_checksum: existing.audit_checksum, checksum: nextChecksum, reason: nextStage }],
      updated_at: now,
    })
    if (!updated.ok) {
      return {
        ok: false,
        statusCode: updated.reason === 'NOT_FOUND' ? 404 : 409,
        error: createErrorEnvelope({ code: updated.reason, message: 'Concurrent modification detected', retryable: true, correlation_id: correlationId }),
      }
    }
    this.spans.emit({ op: 'f19.onboarding.advance', tenant_id: principal.tenantId, from: currentStage, to: nextStage })
    return {
      ok: true,
      statusCode: 200,
      record: updated.record,
      payload: nextPayload,
      event: createCloudEvent({ type: F19_EVENT_TYPE, subject: id, tenantId: principal.tenantId, correlationId, data: { id, onboarding_stage: nextStage, version: updated.record.version } }),
    }
  }

  softDelete(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F19ServiceResult {
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return {
        ok: false,
        statusCode: 403,
        error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Cross-tenant access denied', retryable: false, correlation_id: correlationId }),
      }
    }
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Onboarding import record not found', retryable: false, correlation_id: correlationId }),
      }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
