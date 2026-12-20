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
  type PipelineStatus,
  type StateTransition,
} from '../../core/shared/r31_prod_kernel.ts'
import {
  F57CreateRequestSchema,
  F57UpdateRequestSchema,
  F57_CONTRACT,
  F57_EVENT_TYPE,
  F57_STATE_TABLE,
} from './embedded_upload_widget_schema.ts'

export interface F57ServiceResult {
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

function signWidgetUploadKeyDigest(digest: string): string {
  return hmacSha256Hex(digest, getValidatedEnv().TERA_RJ_AUTH_SIGNING_SECRET)
}

export function verifyWidgetUploadKey(digest: string, sigHex: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(digest) || !/^[a-f0-9]{64}$/i.test(sigHex)) return false
  const expected = signWidgetUploadKeyDigest(digest)
  const a = Buffer.from(expected, 'hex')
  const b = Buffer.from(sigHex.toLowerCase(), 'hex')
  return a.length === b.length && timingSafeEqual(a, b)
}

export class EmbeddedUploadWidgetService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000)
  private readonly bucket = new TenantTokenBucketLimiter(60, 120)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F57_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F57ServiceResult {
    const started = performance.now()
    const cleanKey = (idempotencyKey ?? '').trim()
    if (!cleanKey) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'MISSING_IDEMPOTENCY_KEY',
          message: 'Idempotency-Key header is required',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    if (!this.bucket.consume(principal.tenantId).allowed) {
      return {
        ok: false,
        statusCode: 429,
        error: createErrorEnvelope({
          code: 'RATE_LIMITED',
          message: 'Tenant rate limit exceeded',
          retryable: true,
          correlation_id: correlationId,
        }),
      }
    }
    const parsed = F57CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: parsed.error.issues.map((i) => i.message).join('; '),
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    const input = parsed.data
    if (input.upload_size_bytes > input.max_file_bytes || !input.allowed_mimes.includes(input.mime_type)) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'QUOTA_OR_MIME_REJECTED',
          message: 'Upload rejected: exceeds max_file_bytes quota or mime_type not in allowed_mimes',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    const reqHash = sha256Hex(canonicalJson(input))
    const existing = this.repo.findByIdempotencyKey(principal.tenantId, cleanKey)
    if (existing) {
      if (existing.request_hash !== reqHash) {
        return {
          ok: false,
          statusCode: 409,
          error: createErrorEnvelope({
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'Idempotency-Key reused with different request payload',
            retryable: false,
            correlation_id: correlationId,
          }),
        }
      }
      const existingPayload = JSON.parse(existing.payload_json) as Record<string, unknown>
      return {
        ok: true,
        statusCode: 200,
        record: existing,
        payload: existingPayload,
        replayed: true,
        event: createCloudEvent({
          type: F57_EVENT_TYPE,
          source: '/tera-rj/r31/f57',
          tenantId: principal.tenantId,
          correlationId,
          subject: existing.id,
          data: existingPayload,
        }),
      }
    }

    const id = `f57_${randomUUID()}`
    const now = new Date().toISOString()
    const degradedFallback = this.breaker.getState(principal.tenantId) === 'OPEN'
    const status: PipelineStatus = degradedFallback ? 'DEGRADED_FALLBACK' : 'PROCESSED'
    const uploadKeyDigest = sha256Hex(
      canonicalJson({
        id,
        tenant_id: principal.tenantId,
        ticket_id: input.ticket_id,
        ticket_system: input.ticket_system,
        max_file_bytes: input.max_file_bytes,
        mime_type: input.mime_type,
      }),
    )
    const uploadKeySignature = signWidgetUploadKeyDigest(uploadKeyDigest)
    const payload: Record<string, unknown> = {
      contract: F57_CONTRACT,
      id,
      ticket_id: input.ticket_id,
      ticket_system: input.ticket_system,
      max_file_bytes: input.max_file_bytes,
      upload_size_bytes: input.upload_size_bytes,
      mime_type: input.mime_type,
      allowed_mimes: input.allowed_mimes,
      embed_bundle_kb: input.embed_bundle_kb,
      sla_embed_under_50kb: input.embed_bundle_kb < 50,
      attached: false,
      upload_key_digest_sha256: uploadKeyDigest,
      upload_key_signature_hex: uploadKeySignature,
      degraded_fallback_used: degradedFallback,
      metadata: input.metadata ?? {},
    }
    const payloadJson = canonicalJson(payload)
    const auditChecksum = computeAuditChecksum(GENESIS, 'CREATE', payloadJson)
    const transitions: StateTransition[] = [
      { from: null, to: status, timestamp: now, previous_checksum: GENESIS, checksum: auditChecksum },
    ]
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
    this.spans.emit({
      trace_id: correlationId,
      span_id: randomUUID(),
      tenant_id: principal.tenantId,
      operation: 'f57.create',
      duration_ms: Number((performance.now() - started).toFixed(2)),
      status: 'OK',
      timestamp: now,
    })
    return {
      ok: true,
      statusCode: 201,
      record,
      payload,
      replayed: false,
      event: createCloudEvent({
        type: F57_EVENT_TYPE,
        source: '/tera-rj/r31/f57',
        tenantId: principal.tenantId,
        correlationId,
        subject: id,
        data: payload,
      }),
    }
  }

  listRecords(principal: VerifiedPrincipal): F57ServiceResult {
    return { ok: true, statusCode: 200, records: this.repo.listByTenant(principal.tenantId) }
  }

  getRecord(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F57ServiceResult {
    const rec = this.repo.findById(principal.tenantId, id)
    if (!rec) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'Embedded upload widget record not found',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    return { ok: true, statusCode: 200, record: rec, payload: JSON.parse(rec.payload_json) as Record<string, unknown> }
  }

  updateRecord(
    principal: VerifiedPrincipal,
    id: string,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F57ServiceResult {
    const parsed = F57UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: parsed.error.issues.map((i) => i.message).join('; '),
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    const existing = this.repo.findById(principal.tenantId, id)
    if (!existing) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'Embedded upload widget record not found',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    if (existing.version !== parsed.data.expected_version) {
      return {
        ok: false,
        statusCode: 409,
        error: createErrorEnvelope({
          code: 'VERSION_CONFLICT',
          message: 'Optimistic lock version mismatch',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    const current = JSON.parse(existing.payload_json) as Record<string, unknown>
    const now = new Date().toISOString()
    const nextAttached = parsed.data.attached ?? Boolean(current.attached)
    const nextStatus: PipelineStatus = parsed.data.status ?? (nextAttached ? 'COMPLETED' : existing.status)
    const nextPayload: Record<string, unknown> = {
      ...current,
      attached: nextAttached,
      attached_at: nextAttached ? (current.attached_at ?? now) : null,
      metadata: parsed.data.metadata ?? current.metadata ?? {},
    }
    const nextJson = canonicalJson(nextPayload)
    const nextChecksum = computeAuditChecksum(existing.audit_checksum, 'UPDATE', nextJson)
    const transitions: StateTransition[] = [
      ...existing.transitions,
      {
        from: existing.status,
        to: nextStatus,
        timestamp: now,
        previous_checksum: existing.audit_checksum,
        checksum: nextChecksum,
      },
    ]
    const updated = this.repo.updateOptimistic(principal.tenantId, id, parsed.data.expected_version, {
      status: nextStatus,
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
          code: updated.reason,
          message: 'Failed to update embedded upload widget record',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    return {
      ok: true,
      statusCode: 200,
      record: updated.record,
      payload: nextPayload,
      event: createCloudEvent({
        type: F57_EVENT_TYPE,
        source: '/tera-rj/r31/f57',
        tenantId: principal.tenantId,
        correlationId,
        subject: id,
        data: nextPayload,
      }),
    }
  }

  deleteRecord(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F57ServiceResult {
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'Embedded upload widget record not found',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
