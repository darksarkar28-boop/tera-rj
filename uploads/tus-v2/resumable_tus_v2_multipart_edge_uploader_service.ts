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
  F43_CONTRACT,
  F43_EVENT_TYPE,
  F43_STATE_TABLE,
  F43CreateRequestSchema,
  F43UpdateRequestSchema,
} from './resumable_tus_v2_multipart_edge_uploader_schema.ts'

export interface F43ServiceResult {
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

function signUploadReceipt(digest: string): string {
  return hmacSha256Hex(digest, getValidatedEnv().TERA_RJ_AUTH_SIGNING_SECRET)
}

export function verifyTusUploadReceipt(digest: string, sigHex: string): boolean {
  const expected = Buffer.from(signUploadReceipt(digest), 'hex')
  const provided = Buffer.from(sigHex, 'hex')
  if (expected.length === 0 || expected.length !== provided.length) return false
  return timingSafeEqual(expected, provided)
}

export class TusV2EdgeUploaderService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
  private readonly limiter = new TenantTokenBucketLimiter(100, 20)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F43_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F43ServiceResult {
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
    const parsed = F43CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid TUS v2 upload payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }),
      }
    }
    const input = parsed.data
    if (input.upload_offset > input.upload_length) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({ code: 'OFFSET_EXCEEDS_LENGTH', message: 'upload_offset cannot exceed upload_length', retryable: false, correlation_id: correlationId }),
      }
    }

    const requestHash = sha256Hex(canonicalJson(input))
    const existing = this.repo.findByIdempotencyKey(principal.tenantId, cleanKey)
    if (existing) {
      if (existing.request_hash !== requestHash) {
        return {
          ok: false,
          statusCode: 409,
          error: createErrorEnvelope({ code: 'IDEMPOTENCY_CONFLICT', message: 'Idempotency-Key already used with different payload', retryable: false, correlation_id: correlationId }),
        }
      }
      return { ok: true, statusCode: 200, record: existing, payload: JSON.parse(existing.payload_json) as Record<string, unknown>, replayed: true }
    }

    const partsDigest = sha256Hex(canonicalJson(input.parts))
    const receiptSig = signUploadReceipt(partsDigest)
    const now = new Date()
    const purgeAt = new Date(now.getTime() + input.orphan_ttl_hours * 3_600_000).toISOString()
    const complete = input.upload_offset === input.upload_length
    const status = this.breaker.getState(principal.tenantId) === 'OPEN' ? 'DEGRADED_FALLBACK' : (complete ? 'COMPLETED' : 'PROCESSED')

    const payload: Record<string, unknown> = {
      contract: F43_CONTRACT,
      tus_version: '1.0.0-v2',
      filename: input.filename,
      content_type: input.content_type,
      upload_length: input.upload_length,
      upload_offset: input.upload_offset,
      part_count: input.parts.length,
      parts_digest_sha256: partsDigest,
      upload_receipt_signature_hex: receiptSig,
      orphan_purge_at: purgeAt,
      resume_sla_target: 0.9995,
      degraded_fallback_used: status === 'DEGRADED_FALLBACK',
      metadata: input.metadata ?? {},
    }

    const nowIso = now.toISOString()
    const id = `f43_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const payloadJson = canonicalJson(payload)
    const c1 = computeAuditChecksum(GENESIS, 'RECEIVED', payloadJson)
    const c2 = computeAuditChecksum(c1, status, payloadJson)
    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: nowIso, previous_checksum: GENESIS, checksum: c1 },
      { from: 'RECEIVED', to: status, timestamp: nowIso, previous_checksum: c1, checksum: c2, reason: complete ? 'tus_upload_complete' : 'tus_upload_initialized' },
    ]

    const record: PersistedStateRecord = {
      id,
      tenant_id: principal.tenantId,
      idempotency_key: cleanKey,
      request_hash: requestHash,
      status,
      version: 1,
      payload_json: payloadJson,
      audit_checksum: c2,
      transitions,
      deleted_at: null,
      created_at: nowIso,
      updated_at: nowIso,
    }
    this.repo.insert(record)

    const event = createCloudEvent({
      source: '/tera-rj/uploads/tus-v2',
      type: F43_EVENT_TYPE,
      subject: id,
      tenantId: principal.tenantId,
      correlationId,
      data: { id, upload_offset: input.upload_offset, upload_length: input.upload_length, status },
    })
    this.spans.emit({ name: 'f43.createOrReplay', tenant_id: principal.tenantId, duration_ms: performance.now() - started, status: 'ok' })
    return { ok: true, statusCode: 201, record, payload, event, replayed: false }
  }

  listRecords(principal: VerifiedPrincipal): F43ServiceResult {
    return { ok: true, statusCode: 200, records: this.repo.listByTenant(principal.tenantId, 50) }
  }

  getRecord(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F43ServiceResult {
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Forbidden', retryable: false, correlation_id: correlationId }) }
    }
    const record = this.repo.findById(principal.tenantId, id)
    if (!record || record.deleted_at) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Upload not found', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, record, payload: JSON.parse(record.payload_json) as Record<string, unknown> }
  }

  updateRecord(principal: VerifiedPrincipal, id: string, rawBody: unknown, correlationId: string = randomUUID()): F43ServiceResult {
    const parsed = F43UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid TUS patch payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }) }
    }
    const existing = this.repo.findById(principal.tenantId, id)
    if (!existing || existing.deleted_at) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Upload not found', retryable: false, correlation_id: correlationId }) }
    }
    const prev = JSON.parse(existing.payload_json) as Record<string, unknown>
    const prevOffset = Number(prev.upload_offset ?? 0)
    const totalLen = Number(prev.upload_length ?? 0)
    const input = parsed.data

    if (input.upload_offset < prevOffset) {
      return { ok: false, statusCode: 409, error: createErrorEnvelope({ code: 'OFFSET_REGRESSION', message: 'upload_offset must be monotonically non-decreasing', retryable: false, correlation_id: correlationId }) }
    }
    if (input.upload_offset > totalLen) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'OFFSET_EXCEEDS_LENGTH', message: 'upload_offset cannot exceed upload_length', retryable: false, correlation_id: correlationId }) }
    }

    const nextPartCount = Number(prev.part_count ?? 0) + (input.part ? 1 : 0)
    const nextDigest = input.part ? sha256Hex(`${String(prev.parts_digest_sha256)}:${input.part.sha256}`) : String(prev.parts_digest_sha256)
    const nextSig = signUploadReceipt(nextDigest)
    const complete = input.upload_offset === totalLen
    const nextStatus = complete ? 'COMPLETED' : 'PROCESSED'
    const nextPayload: Record<string, unknown> = {
      ...prev,
      upload_offset: input.upload_offset,
      part_count: nextPartCount,
      parts_digest_sha256: nextDigest,
      upload_receipt_signature_hex: nextSig,
      metadata: input.metadata ?? prev.metadata ?? {},
    }
    const nowIso = new Date().toISOString()
    const nextJson = canonicalJson(nextPayload)
    const checksum = computeAuditChecksum(existing.audit_checksum, nextStatus, nextJson)
    const nextTransitions: StateTransition[] = [
      ...existing.transitions,
      { from: existing.status, to: nextStatus, timestamp: nowIso, previous_checksum: existing.audit_checksum, checksum, reason: 'tus_offset_advanced' },
    ]
    const updated = this.repo.updateOptimistic(principal.tenantId, id, input.expected_version, {
      status: nextStatus,
      payload_json: nextJson,
      audit_checksum: checksum,
      transitions: nextTransitions,
      updated_at: nowIso,
    })
    if (!updated.ok) {
      return {
        ok: false,
        statusCode: updated.reason === 'VERSION_CONFLICT' ? 409 : 404,
        error: createErrorEnvelope({
          code: updated.reason === 'VERSION_CONFLICT' ? 'OPTIMISTIC_LOCK_CONFLICT' : 'NOT_FOUND',
          message: updated.reason === 'VERSION_CONFLICT' ? 'Version mismatch' : 'Upload not found',
          retryable: updated.reason === 'VERSION_CONFLICT',
          correlation_id: correlationId,
        }),
      }
    }
    return { ok: true, statusCode: 200, record: updated.record, payload: nextPayload }
  }

  deleteRecord(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F43ServiceResult {
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Upload not found', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
