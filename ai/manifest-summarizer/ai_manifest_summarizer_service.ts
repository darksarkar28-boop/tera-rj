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
  F73CreateRequestSchema,
  F73UpdateRequestSchema,
  F73_CONTRACT,
  F73_EVENT_TYPE,
  F73_STATE_TABLE,
} from './ai_manifest_summarizer_schema.ts'

export interface F73ServiceResult {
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

function signManifestSummary(digest: string): string {
  return hmacSha256Hex(digest, getValidatedEnv().TERA_RJ_AUTH_SIGNING_SECRET)
}

export function verifyManifestSummarySig(digest: string, sigHex: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(digest) || !/^[a-f0-9]{64}$/i.test(sigHex)) return false
  const expected = signManifestSummary(digest)
  const a = Buffer.from(expected, 'hex')
  const b = Buffer.from(sigHex.toLowerCase(), 'hex')
  return a.length === b.length && timingSafeEqual(a, b)
}

function buildManifestBrief(packageId: string, filenames: string[]): string {
  const sorted = [...filenames].sort((a, b) => a.localeCompare(b))
  const preview = sorted.slice(0, 5).join(', ')
  const more = sorted.length > 5 ? ` (+${sorted.length - 5} more)` : ''
  return `Package ${packageId}: ${sorted.length} file(s) [${preview}${more}]`
}

export class AiManifestSummarizerService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000)
  private readonly bucket = new TenantTokenBucketLimiter(60, 120)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F73_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F73ServiceResult {
    const started = performance.now()
    const cleanKey = (idempotencyKey ?? '').trim()
    if (!cleanKey) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'MISSING_IDEMPOTENCY_KEY', message: 'Idempotency-Key header is required', retryable: false, correlation_id: correlationId }) }
    }
    if (!this.bucket.consume(principal.tenantId).allowed) {
      return { ok: false, statusCode: 429, error: createErrorEnvelope({ code: 'RATE_LIMITED', message: 'Tenant rate limit exceeded', retryable: true, correlation_id: correlationId }) }
    }
    const parsed = F73CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: parsed.error.issues.map((i) => i.message).join('; '), retryable: false, correlation_id: correlationId }) }
    }
    const input = parsed.data
    if (input.e2ee_enabled === true) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'E2EE_SUMMARIZER_DISABLED', message: 'AI manifest summarization is disabled when E2EE is enabled', retryable: false, correlation_id: correlationId }) }
    }
    if (input.opt_in_ai_summary !== true) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'OPT_IN_REQUIRED', message: 'Explicit opt-in is required for AI manifest summarization', retryable: false, correlation_id: correlationId }) }
    }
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
        event: createCloudEvent({ type: F73_EVENT_TYPE, source: '/tera-rj/r31/f73', tenantId: principal.tenantId, correlationId, subject: existing.id, data: existingPayload }),
      }
    }

    const id = `f73_${randomUUID()}`
    const now = new Date().toISOString()
    const degradedFallback = this.breaker.getState(principal.tenantId) === 'OPEN'
    const status = (degradedFallback ? 'DEGRADED_FALLBACK' : 'PROCESSED') as 'DEGRADED_FALLBACK' | 'PROCESSED'
    const fileCount = input.filenames.length
    const manifestBrief = buildManifestBrief(input.package_id, input.filenames)
    const manifestDigest = sha256Hex(canonicalJson({
      id,
      package_id: input.package_id,
      filenames: [...input.filenames].sort((a, b) => a.localeCompare(b)),
      file_count: fileCount,
      manifest_brief: manifestBrief,
      tenant_id: principal.tenantId,
    }))
    const payload: Record<string, unknown> = {
      contract: F73_CONTRACT,
      id,
      package_id: input.package_id,
      filenames: input.filenames,
      file_count: fileCount,
      manifest_brief: manifestBrief,
      e2ee_enabled: input.e2ee_enabled,
      opt_in_ai_summary: input.opt_in_ai_summary,
      summary_latency_ms: input.summary_latency_ms,
      sla_summary_under_3000ms: input.summary_latency_ms < 3000,
      degraded_fallback_used: degradedFallback,
      manifest_digest_sha256: manifestDigest,
      manifest_signature_hex: signManifestSummary(manifestDigest),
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
    this.spans.emit({ trace_id: correlationId, span_id: randomUUID(), tenant_id: principal.tenantId, operation: 'f73.create', duration_ms: Number((performance.now() - started).toFixed(2)), status: 'OK', timestamp: now })
    return {
      ok: true,
      statusCode: 201,
      record,
      payload,
      replayed: false,
      event: createCloudEvent({ type: F73_EVENT_TYPE, source: '/tera-rj/r31/f73', tenantId: principal.tenantId, correlationId, subject: id, data: payload }),
    }
  }

  listRecords(principal: VerifiedPrincipal): F73ServiceResult {
    return { ok: true, statusCode: 200, records: this.repo.listByTenant(principal.tenantId) }
  }

  getRecord(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F73ServiceResult {
    const rec = this.repo.findById(principal.tenantId, id)
    if (!rec) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Manifest summary record not found', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, record: rec, payload: JSON.parse(rec.payload_json) as Record<string, unknown> }
  }

  updateRecord(principal: VerifiedPrincipal, id: string, rawBody: unknown, correlationId: string = randomUUID()): F73ServiceResult {
    const parsed = F73UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: parsed.error.issues.map((i) => i.message).join('; '), retryable: false, correlation_id: correlationId }) }
    }
    const existing = this.repo.findById(principal.tenantId, id)
    if (!existing) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Manifest summary record not found', retryable: false, correlation_id: correlationId }) }
    }
    if (existing.version !== parsed.data.expected_version) {
      return { ok: false, statusCode: 409, error: createErrorEnvelope({ code: 'VERSION_CONFLICT', message: 'Optimistic lock version mismatch', retryable: false, correlation_id: correlationId }) }
    }
    const current = JSON.parse(existing.payload_json) as Record<string, unknown>
    const now = new Date().toISOString()
    const nextStatus = parsed.data.status ?? existing.status
    const nextPayload: Record<string, unknown> = {
      ...current,
      summary_note: parsed.data.summary_note ?? current.summary_note,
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
      return { ok: false, statusCode: updated.reason === 'VERSION_CONFLICT' ? 409 : 404, error: createErrorEnvelope({ code: updated.reason, message: 'Failed to update manifest summary record', retryable: false, correlation_id: correlationId }) }
    }
    return {
      ok: true,
      statusCode: 200,
      record: updated.record,
      payload: nextPayload,
      event: createCloudEvent({ type: F73_EVENT_TYPE, source: '/tera-rj/r31/f73', tenantId: principal.tenantId, correlationId, subject: id, data: nextPayload }),
    }
  }

  deleteRecord(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F73ServiceResult {
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Manifest summary record not found', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
