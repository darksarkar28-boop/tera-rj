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
} from '../../core/shared/r31_prod_kernel.ts'
import {
  F49CreateRequestSchema,
  F49UpdateRequestSchema,
  F49_CONTRACT,
  F49_EVENT_TYPE,
  F49_STATE_TABLE,
} from './cloud_burst_conversion_fallback_schema.ts'

export interface F49ServiceResult {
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
const TWO_GB_BYTES = 2 * 1024 * 1024 * 1024
const COGS_PER_MINUTE_USD = 0.003

function signBurstAttestation(digest: string): string {
  return hmacSha256Hex(digest, getValidatedEnv().TERA_RJ_AUTH_SIGNING_SECRET)
}

export function verifyBurstAttestation(digest: string, sigHex: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(digest) || !/^[a-f0-9]{64}$/i.test(sigHex)) return false
  const expected = signBurstAttestation(digest)
  const a = Buffer.from(expected, 'hex')
  const b = Buffer.from(sigHex.toLowerCase(), 'hex')
  return a.length === b.length && timingSafeEqual(a, b)
}

export class CloudBurstConversionService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000)
  private readonly bucket = new TenantTokenBucketLimiter(60, 120)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F49_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F49ServiceResult {
    const started = performance.now()
    const cleanKey = (idempotencyKey ?? '').trim()
    if (!cleanKey) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'MISSING_IDEMPOTENCY_KEY', message: 'Idempotency-Key header is required', correlation_id: correlationId, retryable: false }) }
    }
    if (!this.bucket.consume(principal.tenantId).allowed) {
      return { ok: false, statusCode: 429, error: createErrorEnvelope({ code: 'RATE_LIMITED', message: 'Tenant rate limit exceeded', correlation_id: correlationId, retryable: true }) }
    }
    const parsed = F49CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: parsed.error.issues.map((i) => i.message).join('; '), correlation_id: correlationId, retryable: false }) }
    }
    const input = parsed.data
    const reqHash = sha256Hex(canonicalJson(input))
    const existing = this.repo.findByIdempotencyKey(principal.tenantId, cleanKey)
    if (existing) {
      if (existing.request_hash !== reqHash) {
        return { ok: false, statusCode: 409, error: createErrorEnvelope({ code: 'IDEMPOTENCY_CONFLICT', message: 'Idempotency-Key reused with different request payload', correlation_id: correlationId, retryable: false }) }
      }
      const existingPayload = JSON.parse(existing.payload_json) as Record<string, unknown>
      return {
        ok: true,
        statusCode: 200,
        record: existing,
        payload: existingPayload,
        replayed: true,
        event: createCloudEvent({ type: F49_EVENT_TYPE, source: '/tera-rj/r31/f49', tenantId: principal.tenantId, correlationId, subject: existing.id, data: existingPayload }),
      }
    }

    const id = `f49_${randomUUID()}`
    const now = new Date().toISOString()
    const autoDeleteAt = new Date(Date.now() + input.auto_delete_minutes * 60_000).toISOString()
    const requiresCloudBurst = input.source_size_bytes > TWO_GB_BYTES || input.source_codec === 'prores' || input.source_codec === 'dnxhd'
    const sandboxEnforced = requiresCloudBurst ? 'firecracker' : input.sandbox_runtime
    const estimatedCogsUsd = requiresCloudBurst ? Number((input.duration_minutes * COGS_PER_MINUTE_USD).toFixed(4)) : 0
    const degradedFallback = this.breaker.getState(principal.tenantId) === 'OPEN'
    const status = (degradedFallback ? 'DEGRADED_FALLBACK' : 'PROCESSED') as 'DEGRADED_FALLBACK' | 'PROCESSED'
    const digest = sha256Hex(canonicalJson({ id, source_filename: input.source_filename, source_size_bytes: input.source_size_bytes, sandbox_runtime: sandboxEnforced, auto_delete_at: autoDeleteAt }))
    const payload: Record<string, unknown> = {
      contract: F49_CONTRACT,
      id,
      source_filename: input.source_filename,
      source_size_bytes: input.source_size_bytes,
      source_codec: input.source_codec,
      output_codec: input.output_codec,
      duration_minutes: input.duration_minutes,
      requires_cloud_burst: requiresCloudBurst,
      sandbox_runtime: sandboxEnforced,
      auto_delete_minutes: input.auto_delete_minutes,
      auto_delete_at: autoDeleteAt,
      estimated_cogs_usd: estimatedCogsUsd,
      progress_pct: 0,
      degraded_fallback_used: degradedFallback,
      attestation_digest_sha256: digest,
      attestation_signature_hex: signBurstAttestation(digest),
      metadata: input.metadata ?? {},
    }
    const payloadJson = canonicalJson(payload)
    const auditChecksum = computeAuditChecksum(GENESIS, 'CREATE', payloadJson)
    const transitions = [{ from: null, to: status, timestamp: now, previous_checksum: GENESIS, checksum: auditChecksum }]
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
    this.spans.emit({ trace_id: correlationId, span_id: randomUUID(), tenant_id: principal.tenantId, operation: 'f49.create', duration_ms: Number((performance.now() - started).toFixed(2)), status: 'OK', timestamp: now })
    return {
      ok: true,
      statusCode: 201,
      record,
      payload,
      replayed: false,
      event: createCloudEvent({ type: F49_EVENT_TYPE, source: '/tera-rj/r31/f49', tenantId: principal.tenantId, correlationId, subject: id, data: payload }),
    }
  }

  listRecords(principal: VerifiedPrincipal): F49ServiceResult {
    return { ok: true, statusCode: 200, records: this.repo.listByTenant(principal.tenantId) }
  }

  getRecord(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F49ServiceResult {
    const rec = this.repo.findById(principal.tenantId, id)
    if (!rec) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Cloud-burst conversion job not found', correlation_id: correlationId, retryable: false }) }
    }
    return { ok: true, statusCode: 200, record: rec, payload: JSON.parse(rec.payload_json) as Record<string, unknown> }
  }

  updateRecord(principal: VerifiedPrincipal, id: string, rawBody: unknown, correlationId: string = randomUUID()): F49ServiceResult {
    const parsed = F49UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: parsed.error.issues.map((i) => i.message).join('; '), correlation_id: correlationId, retryable: false }) }
    }
    const existing = this.repo.findById(principal.tenantId, id)
    if (!existing) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Cloud-burst conversion job not found', correlation_id: correlationId, retryable: false }) }
    }
    if (existing.version !== parsed.data.expected_version) {
      return { ok: false, statusCode: 409, error: createErrorEnvelope({ code: 'VERSION_CONFLICT', message: 'Optimistic lock version mismatch', correlation_id: correlationId, retryable: false }) }
    }
    const current = JSON.parse(existing.payload_json) as Record<string, unknown>
    const now = new Date().toISOString()
    const nextProgress = parsed.data.progress_pct ?? Number(current.progress_pct ?? 0)
    const nextStatus = parsed.data.status ?? (nextProgress >= 100 ? 'COMPLETED' : existing.status)
    const nextPayload: Record<string, unknown> = {
      ...current,
      progress_pct: nextProgress,
      metadata: parsed.data.metadata ?? current.metadata ?? {},
    }
    const nextJson = canonicalJson(nextPayload)
    const nextChecksum = computeAuditChecksum(existing.audit_checksum, 'UPDATE', nextJson)
    const transitions = [...existing.transitions]
    transitions.push({ from: existing.status, to: nextStatus, timestamp: now, previous_checksum: existing.audit_checksum, checksum: nextChecksum })
    const updated = this.repo.updateOptimistic(principal.tenantId, id, parsed.data.expected_version, {
      status: nextStatus,
      payload_json: nextJson,
      audit_checksum: nextChecksum,
      transitions,
      updated_at: now,
    })
    if (!updated.ok) {
      return { ok: false, statusCode: updated.reason === 'VERSION_CONFLICT' ? 409 : 404, error: createErrorEnvelope({ code: updated.reason, message: 'Failed to update cloud-burst job', correlation_id: correlationId, retryable: false }) }
    }
    return {
      ok: true,
      statusCode: 200,
      record: updated.record,
      payload: nextPayload,
      event: createCloudEvent({ type: F49_EVENT_TYPE, source: '/tera-rj/r31/f49', tenantId: principal.tenantId, correlationId, subject: id, data: nextPayload }),
    }
  }

  deleteRecord(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F49ServiceResult {
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Cloud-burst conversion job not found', correlation_id: correlationId, retryable: false }) }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
