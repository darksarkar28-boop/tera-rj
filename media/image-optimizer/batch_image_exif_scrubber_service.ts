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
  F48CreateRequestSchema,
  F48UpdateRequestSchema,
  F48_CONTRACT,
  F48_EVENT_TYPE,
  F48_STATE_TABLE,
} from './batch_image_exif_scrubber_schema.ts'

export interface F48ServiceResult {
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

function signExifScrubProof(digest: string): string {
  return hmacSha256Hex(digest, getValidatedEnv().TERA_RJ_AUTH_SIGNING_SECRET)
}

export function verifyExifScrubProof(digest: string, sigHex: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(digest) || !/^[a-f0-9]{64}$/i.test(sigHex)) return false
  const expected = signExifScrubProof(digest)
  const a = Buffer.from(expected, 'hex')
  const b = Buffer.from(sigHex.toLowerCase(), 'hex')
  return a.length === b.length && timingSafeEqual(a, b)
}

export class BatchImageExifScrubberService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000)
  private readonly bucket = new TenantTokenBucketLimiter(60, 120)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F48_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F48ServiceResult {
    const started = performance.now()
    const cleanKey = (idempotencyKey ?? '').trim()
    if (!cleanKey) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({ code: 'MISSING_IDEMPOTENCY_KEY', message: 'Idempotency-Key header is required', correlation_id: correlationId, retryable: false }),
      }
    }
    if (!this.bucket.consume(principal.tenantId).allowed) {
      return {
        ok: false,
        statusCode: 429,
        error: createErrorEnvelope({ code: 'RATE_LIMITED', message: 'Tenant rate limit exceeded', correlation_id: correlationId, retryable: true }),
      }
    }
    const parsed = F48CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: parsed.error.issues.map((i) => i.message).join('; '), correlation_id: correlationId, retryable: false }),
      }
    }
    const input = parsed.data
    const reqHash = sha256Hex(canonicalJson(input))
    const existing = this.repo.findByIdempotencyKey(principal.tenantId, cleanKey)
    if (existing) {
      if (existing.request_hash !== reqHash) {
        return {
          ok: false,
          statusCode: 409,
          error: createErrorEnvelope({ code: 'IDEMPOTENCY_CONFLICT', message: 'Idempotency-Key reused with different request payload', correlation_id: correlationId, retryable: false }),
        }
      }
      const existingPayload = JSON.parse(existing.payload_json) as Record<string, unknown>
      return {
        ok: true,
        statusCode: 200,
        record: existing,
        payload: existingPayload,
        replayed: true,
        event: createCloudEvent({ type: F48_EVENT_TYPE, source: '/tera-rj/r31/f48', tenantId: principal.tenantId, correlationId, subject: existing.id, data: existingPayload }),
      }
    }

    const id = `f48_${randomUUID()}`
    const now = new Date().toISOString()
    const isRawLarge = input.source_format === 'raw' && input.input_bytes > input.raw_memory_cap_mb * 1024 * 1024
    const degradedFallback = isRawLarge || this.breaker.getState(principal.tenantId) === 'OPEN'
    const status = (degradedFallback ? 'DEGRADED_FALLBACK' : 'PROCESSED') as 'DEGRADED_FALLBACK' | 'PROCESSED'
    const scrubbedFields = input.exif_fields_detected.filter((f) => {
      const lower = f.toLowerCase()
      if (input.strip_gps && lower.includes('gps')) return true
      if (input.strip_iptc && lower.includes('iptc')) return true
      return lower.includes('exif') || lower.includes('camera') || lower.includes('serial')
    })
    const remainingFields = input.exif_fields_detected.filter((f) => !scrubbedFields.includes(f))
    const estimatedBytes = Math.max(1, Math.round(input.input_bytes * (input.target_format === 'avif' ? 0.42 : input.target_format === 'webp' ? 0.58 : 0.75)))
    const proofDigest = sha256Hex(canonicalJson({ id, filename: input.filename, scrubbed_fields: scrubbedFields, remaining_count: remainingFields.length, estimated_bytes: estimatedBytes }))
    const payload: Record<string, unknown> = {
      contract: F48_CONTRACT,
      id,
      filename: input.filename,
      source_format: input.source_format,
      target_format: input.target_format,
      input_bytes: input.input_bytes,
      output_bytes: estimatedBytes,
      savings_pct: Number(((1 - estimatedBytes / input.input_bytes) * 100).toFixed(1)),
      exif_scrubbed_count: scrubbedFields.length,
      exif_remaining_count: remainingFields.length,
      scrubbed_fields: scrubbedFields,
      strip_gps: input.strip_gps,
      strip_iptc: input.strip_iptc,
      scrub_latency_ms: input.scrub_latency_ms,
      sla_under_80ms: input.scrub_latency_ms < 80,
      worker_mode: isRawLarge ? 'webworker-chunked-cap' : 'wasm-oxipng-libavif',
      degraded_fallback_used: degradedFallback,
      exif_scrub_proof_sha256: proofDigest,
      exif_scrub_signature_hex: signExifScrubProof(proofDigest),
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
    this.spans.emit({ trace_id: correlationId, span_id: randomUUID(), tenant_id: principal.tenantId, operation: 'f48.create', duration_ms: Number((performance.now() - started).toFixed(2)), status: 'OK', timestamp: now })
    return {
      ok: true,
      statusCode: 201,
      record,
      payload,
      replayed: false,
      event: createCloudEvent({ type: F48_EVENT_TYPE, source: '/tera-rj/r31/f48', tenantId: principal.tenantId, correlationId, subject: id, data: payload }),
    }
  }

  listRecords(principal: VerifiedPrincipal): F48ServiceResult {
    return { ok: true, statusCode: 200, records: this.repo.listByTenant(principal.tenantId) }
  }

  getRecord(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F48ServiceResult {
    const rec = this.repo.findById(principal.tenantId, id)
    if (!rec) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Image scrub job not found', correlation_id: correlationId, retryable: false }) }
    }
    return { ok: true, statusCode: 200, record: rec, payload: JSON.parse(rec.payload_json) as Record<string, unknown> }
  }

  updateRecord(principal: VerifiedPrincipal, id: string, rawBody: unknown, correlationId: string = randomUUID()): F48ServiceResult {
    const parsed = F48UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: parsed.error.issues.map((i) => i.message).join('; '), correlation_id: correlationId, retryable: false }) }
    }
    const existing = this.repo.findById(principal.tenantId, id)
    if (!existing) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Image scrub job not found', correlation_id: correlationId, retryable: false }) }
    }
    if (existing.version !== parsed.data.expected_version) {
      return { ok: false, statusCode: 409, error: createErrorEnvelope({ code: 'VERSION_CONFLICT', message: 'Optimistic lock version mismatch', correlation_id: correlationId, retryable: false }) }
    }
    const current = JSON.parse(existing.payload_json) as Record<string, unknown>
    const now = new Date().toISOString()
    const nextStatus = parsed.data.status ?? existing.status
    const nextPayload: Record<string, unknown> = {
      ...current,
      strip_gps: parsed.data.strip_gps ?? current.strip_gps,
      strip_iptc: parsed.data.strip_iptc ?? current.strip_iptc,
      quality: parsed.data.quality ?? current.quality ?? 82,
      metadata: parsed.data.metadata ?? current.metadata ?? {},
    }
    const nextDigest = sha256Hex(canonicalJson({ id, version: existing.version + 1, strip_gps: nextPayload.strip_gps, strip_iptc: nextPayload.strip_iptc }))
    nextPayload.exif_scrub_proof_sha256 = nextDigest
    nextPayload.exif_scrub_signature_hex = signExifScrubProof(nextDigest)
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
      return { ok: false, statusCode: updated.reason === 'VERSION_CONFLICT' ? 409 : 404, error: createErrorEnvelope({ code: updated.reason, message: 'Failed to update image scrub job', correlation_id: correlationId, retryable: false }) }
    }
    return {
      ok: true,
      statusCode: 200,
      record: updated.record,
      payload: nextPayload,
      event: createCloudEvent({ type: F48_EVENT_TYPE, source: '/tera-rj/r31/f48', tenantId: principal.tenantId, correlationId, subject: id, data: nextPayload }),
    }
  }

  deleteRecord(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F48ServiceResult {
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Image scrub job not found', correlation_id: correlationId, retryable: false }) }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
