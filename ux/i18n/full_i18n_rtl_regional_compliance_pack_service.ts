import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { gzipSync } from 'node:zlib'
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
  F33_CONTRACT,
  F33_EVENT_TYPE,
  F33_STATE_TABLE,
  F33CreateRequestSchema,
  F33UpdateRequestSchema,
} from './full_i18n_rtl_regional_compliance_pack_schema.ts'

export interface F33ServiceResult {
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
const GZIP_BUDGET_BYTES = 15360
const RTL_PREFIXES = ['ar', 'he', 'fa', 'ur', 'ps', 'yi'] as const

export function isRtlLocale(locale: string): boolean {
  const normalized = locale.trim().toLowerCase()
  const primary = normalized.split(/[-_]/)[0]
  return RTL_PREFIXES.includes(primary as (typeof RTL_PREFIXES)[number])
}

function measureBundle(messages: Record<string, string>): {
  bundle_gzip_bytes: number
  sla_gzip_budget_met: boolean
  bundle_sha256: string
  message_count: number
} {
  const canonical = canonicalJson(messages)
  const gzipped = gzipSync(Buffer.from(canonical, 'utf8'))
  const bundle_gzip_bytes = gzipped.byteLength
  return {
    bundle_gzip_bytes,
    sla_gzip_budget_met: bundle_gzip_bytes <= GZIP_BUDGET_BYTES,
    bundle_sha256: sha256Hex(canonical),
    message_count: Object.keys(messages).length,
  }
}

export class I18nCompliancePackService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
  private readonly limiter = new TenantTokenBucketLimiter(100, 20)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F33_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F33ServiceResult {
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
    const parsed = F33CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid i18n compliance pack payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }),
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
        event: createCloudEvent({ type: F33_EVENT_TYPE, subject: existing.id, tenantId: principal.tenantId, correlationId, data: { id: existing.id, replayed: true } }),
      }
    }

    const degraded = input.simulate_i18n_degraded || this.breaker.getState(principal.tenantId) === 'OPEN'
    if (input.simulate_i18n_degraded) this.breaker.recordFailure(principal.tenantId)
    else if (!degraded) this.breaker.recordSuccess(principal.tenantId)

    const metrics = measureBundle(input.messages)
    const textDirection = isRtlLocale(input.locale) ? 'rtl' : 'ltr'
    const frameworks = Array.from(new Set(input.compliance_frameworks)).sort((a, b) => a.localeCompare(b))
    const durationMs = Number((performance.now() - started).toFixed(3))

    const payload: Record<string, unknown> = {
      schema_version: SCHEMA_VERSION,
      contract: F33_CONTRACT,
      locale: input.locale,
      text_direction: textDirection,
      messages: input.messages,
      message_count: metrics.message_count,
      bundle_gzip_bytes: metrics.bundle_gzip_bytes,
      gzip_budget_bytes: GZIP_BUDGET_BYTES,
      sla_gzip_budget_met: metrics.sla_gzip_budget_met,
      bundle_sha256: metrics.bundle_sha256,
      compliance_frameworks: frameworks,
      data_residency_region: input.data_residency_region,
      degraded_fallback_used: degraded,
      fallback_code: degraded ? 'I18N_BUNDLE_DEGRADED' : null,
    }

    const id = randomUUID()
    const now = new Date().toISOString()
    const status = degraded ? 'DEGRADED_FALLBACK' : 'PROCESSED'
    const c1 = computeAuditChecksum(GENESIS, 'null->RECEIVED', canonicalJson({ id, status: 'RECEIVED' }))
    const c2 = computeAuditChecksum(c1, `RECEIVED->${status}`, canonicalJson({ id, status, digest: metrics.bundle_sha256, gzipBytes: metrics.bundle_gzip_bytes }))
    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: now, previous_checksum: GENESIS, checksum: c1 },
      { from: 'RECEIVED', to: status, timestamp: now, previous_checksum: c1, checksum: c2, reason: degraded ? 'I18N_BUNDLE_DEGRADED' : 'I18N_BUNDLE_COMPILED' },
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
    this.spans.emit({ name: 'f33.i18n.compliance_pack', tenantId: principal.tenantId, durationMs, status: degraded ? 'DEGRADED' : 'OK', bundle_gzip_bytes: metrics.bundle_gzip_bytes })

    return {
      ok: true,
      statusCode: 201,
      replayed: false,
      record,
      payload,
      event: createCloudEvent({ type: F33_EVENT_TYPE, subject: id, tenantId: principal.tenantId, correlationId, data: { id, locale: input.locale, text_direction: textDirection, bundle_gzip_bytes: metrics.bundle_gzip_bytes } }),
    }
  }

  getOrList(principal: VerifiedPrincipal, id?: string, correlationId: string = randomUUID()): F33ServiceResult {
    if (!id) {
      return { ok: true, statusCode: 200, records: this.repo.listByTenant(principal.tenantId, 50) }
    }
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const rec = this.repo.findById(principal.tenantId, id)
    if (!rec || rec.deleted_at) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'i18n compliance pack record not found', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, record: rec, payload: JSON.parse(rec.payload_json) as Record<string, unknown> }
  }

  updateBundle(principal: VerifiedPrincipal, id: string, rawBody: unknown, correlationId: string = randomUUID()): F33ServiceResult {
    const parsed = F33UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid i18n compliance pack update payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }) }
    }
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const current = this.repo.findById(principal.tenantId, id)
    if (!current || current.deleted_at) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'i18n compliance pack record not found or deleted', retryable: false, correlation_id: correlationId }) }
    }
    const prev = JSON.parse(current.payload_json) as Record<string, unknown>
    const prevMessages = (prev.messages as Record<string, string>) ?? {}
    const nextMessages: Record<string, string> = {
      ...prevMessages,
      ...(parsed.data.merge_messages ?? {}),
    }
    const metrics = measureBundle(nextMessages)
    const nextFrameworks = parsed.data.compliance_frameworks
      ? Array.from(new Set(parsed.data.compliance_frameworks)).sort((a, b) => a.localeCompare(b))
      : prev.compliance_frameworks

    const nextPayload: Record<string, unknown> = {
      ...prev,
      messages: nextMessages,
      message_count: metrics.message_count,
      bundle_gzip_bytes: metrics.bundle_gzip_bytes,
      sla_gzip_budget_met: metrics.sla_gzip_budget_met,
      bundle_sha256: metrics.bundle_sha256,
      compliance_frameworks: nextFrameworks,
    }
    const nextStatus = parsed.data.status ?? current.status
    const now = new Date().toISOString()
    const nextChecksum = computeAuditChecksum(
      current.audit_checksum,
      `${current.status}->${nextStatus}`,
      canonicalJson({ id, version: current.version + 1, digest: metrics.bundle_sha256, gzipBytes: metrics.bundle_gzip_bytes }),
    )
    const nextTransitions: StateTransition[] = [
      ...current.transitions,
      { from: current.status, to: nextStatus, timestamp: now, previous_checksum: current.audit_checksum, checksum: nextChecksum, reason: 'I18N_BUNDLE_UPDATED' },
    ]
    const updated = this.repo.updateOptimistic(principal.tenantId, id, parsed.data.expected_version, {
      status: nextStatus,
      payload_json: JSON.stringify(nextPayload),
      audit_checksum: nextChecksum,
      transitions: nextTransitions,
      updated_at: now,
    })
    if (!updated.ok) {
      return { ok: false, statusCode: 409, error: createErrorEnvelope({ code: 'VERSION_CONFLICT', message: 'Optimistic lock version mismatch', retryable: true, correlation_id: correlationId }) }
    }
        return {
      ok: true,
      statusCode: 200,
      record: updated.record,
      payload: nextPayload,
      event: createCloudEvent({ type: F33_EVENT_TYPE, subject: id, tenantId: principal.tenantId, correlationId, data: { id, version: updated.record.version, bundle_gzip_bytes: metrics.bundle_gzip_bytes } }),
    }
  }

  softDelete(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F33ServiceResult {
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'i18n compliance pack record not found or already deleted', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
