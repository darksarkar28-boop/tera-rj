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
  F61CreateRequestSchema,
  F61UpdateRequestSchema,
  F61_CONTRACT,
  F61_EVENT_TYPE,
  F61_STATE_TABLE,
} from './adaptive_hls_cmaf_proxy_schema.ts'

export interface F61ServiceResult {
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

function signHlsSegmentToken(digest: string): string {
  return hmacSha256Hex(digest, getValidatedEnv().TERA_RJ_AUTH_SIGNING_SECRET)
}

export function verifyHlsSegmentToken(digest: string, sigHex: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(digest) || !/^[a-f0-9]{64}$/i.test(sigHex)) return false
  const expected = signHlsSegmentToken(digest)
  const a = Buffer.from(expected, 'hex')
  const b = Buffer.from(sigHex.toLowerCase(), 'hex')
  return a.length === b.length && timingSafeEqual(a, b)
}

export class AdaptiveHlsCmafProxyService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000)
  private readonly bucket = new TenantTokenBucketLimiter(60, 120)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F61_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F61ServiceResult {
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
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    const parsed = F61CreateRequestSchema.safeParse(rawBody)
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
          type: F61_EVENT_TYPE,
          source: '/tera-rj/r31/f61',
          tenantId: principal.tenantId,
          correlationId,
          subject: existing.id,
          data: existingPayload,
        }),
      }
    }

    const id = `f61_${randomUUID()}`
    const now = new Date().toISOString()
    const moovRelocated = input.faststart_moov === false
    const degradedFallback = moovRelocated || this.breaker.getState(principal.tenantId) === 'OPEN'
    const status: PipelineStatus = degradedFallback ? 'DEGRADED_FALLBACK' : 'PROCESSED'
    const slaTtffUnder1200ms = input.ttff_ms < 1200
    const segmentDigest = sha256Hex(
      canonicalJson({
        id,
        tenant_id: principal.tenantId,
        object_key: input.object_key,
        size_bytes: input.size_bytes,
        faststart_moov: input.faststart_moov,
        segment_duration_sec: input.segment_duration_sec,
        ttff_ms: input.ttff_ms,
        timestamp: now,
      }),
    )
    const segmentSignature = signHlsSegmentToken(segmentDigest)

    const payload: Record<string, unknown> = {
      contract: F61_CONTRACT,
      id,
      object_key: input.object_key,
      size_bytes: input.size_bytes,
      faststart_moov: input.faststart_moov,
      moov_relocated: moovRelocated,
      segment_duration_sec: input.segment_duration_sec,
      ttff_ms: input.ttff_ms,
      sla_ttff_under_1200ms: slaTtffUnder1200ms,
      segment_digest_sha256: segmentDigest,
      segment_signature_hex: segmentSignature,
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
      operation: 'f61.create',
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
        type: F61_EVENT_TYPE,
        source: '/tera-rj/r31/f61',
        tenantId: principal.tenantId,
        correlationId,
        subject: id,
        data: payload,
      }),
    }
  }

  listRecords(principal: VerifiedPrincipal): F61ServiceResult {
    return { ok: true, statusCode: 200, records: this.repo.listByTenant(principal.tenantId) }
  }

  getRecord(
    principal: VerifiedPrincipal,
    id: string,
    correlationId: string = randomUUID(),
  ): F61ServiceResult {
    const rec = this.repo.findById(principal.tenantId, id)
    if (!rec) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'HLS/CMAF proxy record not found',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    return {
      ok: true,
      statusCode: 200,
      record: rec,
      payload: JSON.parse(rec.payload_json) as Record<string, unknown>,
    }
  }

  updateRecord(
    principal: VerifiedPrincipal,
    id: string,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F61ServiceResult {
    const parsed = F61UpdateRequestSchema.safeParse(rawBody)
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
          message: 'HLS/CMAF proxy record not found',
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
    const nextStatus: PipelineStatus = parsed.data.status ?? existing.status
    const nextPayload: Record<string, unknown> = {
      ...current,
      segment_duration_sec: parsed.data.segment_duration_sec ?? current.segment_duration_sec,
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
      return {
        ok: false,
        statusCode: updated.reason === 'VERSION_CONFLICT' ? 409 : 404,
        error: createErrorEnvelope({
          code: updated.reason,
          message: 'Failed to update HLS/CMAF proxy record',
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
        type: F61_EVENT_TYPE,
        source: '/tera-rj/r31/f61',
        tenantId: principal.tenantId,
        correlationId,
        subject: id,
        data: nextPayload,
      }),
    }
  }

  deleteRecord(
    principal: VerifiedPrincipal,
    id: string,
    correlationId: string = randomUUID(),
  ): F61ServiceResult {
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'HLS/CMAF proxy record not found',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
