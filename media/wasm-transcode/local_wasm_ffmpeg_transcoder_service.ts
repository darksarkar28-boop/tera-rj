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
  F46_CONTRACT,
  F46_EVENT_TYPE,
  F46_STATE_TABLE,
  F46CreateRequestSchema,
  F46UpdateRequestSchema,
} from './local_wasm_ffmpeg_transcoder_schema.ts'

export interface F46ServiceResult {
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

function signTranscodeReceipt(digest: string): string {
  return hmacSha256Hex(digest, getValidatedEnv().TERA_RJ_AUTH_SIGNING_SECRET)
}

export function verifyTranscodeReceipt(digest: string, sigHex: string): boolean {
  const expected = Buffer.from(signTranscodeReceipt(digest), 'hex')
  const provided = Buffer.from(sigHex, 'hex')
  if (expected.length === 0 || expected.length !== provided.length) return false
  return timingSafeEqual(expected, provided)
}

export class WasmTranscodeService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
  private readonly limiter = new TenantTokenBucketLimiter(100, 20)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F46_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F46ServiceResult {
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
    const parsed = F46CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid WASM transcode payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }),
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
          error: createErrorEnvelope({ code: 'IDEMPOTENCY_CONFLICT', message: 'Idempotency-Key already used with different payload', retryable: false, correlation_id: correlationId }),
        }
      }
      return { ok: true, statusCode: 200, record: existing, payload: JSON.parse(existing.payload_json) as Record<string, unknown>, replayed: true }
    }

    const threadMode = input.coop_coep_isolated ? 'multi-thread-wasm' : 'single-thread-fallback'
    const degradedFallback = !input.coop_coep_isolated || this.breaker.getState(principal.tenantId) === 'OPEN'
    const speedupFactor = input.webcodecs_gpu ? 3.0 : 1.0
    const estimatedOutputBytes = Math.round((input.duration_seconds * input.target_bitrate_kbps * 1000) / 8)
    const status = degradedFallback ? 'DEGRADED_FALLBACK' : 'PROCESSED'

    const specDigest = sha256Hex(canonicalJson({
      input_filename: input.input_filename,
      input_codec: input.input_codec,
      output_codec: input.output_codec,
      duration_seconds: input.duration_seconds,
      target_bitrate_kbps: input.target_bitrate_kbps,
      webcodecs_gpu: input.webcodecs_gpu,
      coop_coep_isolated: input.coop_coep_isolated,
      thread_mode: threadMode,
    }))
    const receiptSig = signTranscodeReceipt(specDigest)

    const payload: Record<string, unknown> = {
      contract: F46_CONTRACT,
      input_filename: input.input_filename,
      input_codec: input.input_codec,
      output_codec: input.output_codec,
      duration_seconds: input.duration_seconds,
      target_bitrate_kbps: input.target_bitrate_kbps,
      estimated_output_bytes: estimatedOutputBytes,
      webcodecs_gpu: input.webcodecs_gpu,
      coop_coep_isolated: input.coop_coep_isolated,
      thread_mode: threadMode,
      speedup_factor: speedupFactor,
      progress_pct: 0,
      degraded_fallback_used: degradedFallback,
      spec_digest_sha256: specDigest,
      transcode_receipt_signature_hex: receiptSig,
      metadata: input.metadata ?? {},
    }

    const nowIso = new Date().toISOString()
    const id = `f46_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const payloadJson = canonicalJson(payload)
    const c1 = computeAuditChecksum(GENESIS, 'RECEIVED', payloadJson)
    const c2 = computeAuditChecksum(c1, status, payloadJson)
    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: nowIso, previous_checksum: GENESIS, checksum: c1 },
      { from: 'RECEIVED', to: status, timestamp: nowIso, previous_checksum: c1, checksum: c2, reason: degradedFallback ? 'coop_coep_or_breaker_fallback' : 'transcode_job_initialized' },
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
      source: '/tera-rj/media/wasm-transcode',
      type: F46_EVENT_TYPE,
      subject: id,
      tenantId: principal.tenantId,
      correlationId,
      data: {
        id,
        input_codec: input.input_codec,
        output_codec: input.output_codec,
        thread_mode: threadMode,
        speedup_factor: speedupFactor,
        status,
      },
    })
    this.spans.emit({ name: 'f46.createOrReplay', tenant_id: principal.tenantId, duration_ms: performance.now() - started, status: 'ok' })
    return { ok: true, statusCode: 201, record, payload, event, replayed: false }
  }

  listRecords(principal: VerifiedPrincipal): F46ServiceResult {
    return { ok: true, statusCode: 200, records: this.repo.listByTenant(principal.tenantId, 50) }
  }

  getRecord(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F46ServiceResult {
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Forbidden', retryable: false, correlation_id: correlationId }) }
    }
    const record = this.repo.findById(principal.tenantId, id)
    if (!record || record.deleted_at) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Transcode job not found', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, record, payload: JSON.parse(record.payload_json) as Record<string, unknown> }
  }

  updateRecord(principal: VerifiedPrincipal, id: string, rawBody: unknown, correlationId: string = randomUUID()): F46ServiceResult {
    const started = performance.now()
    const parsed = F46UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid WASM transcode patch payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }) }
    }
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Forbidden', retryable: false, correlation_id: correlationId }) }
    }
    const existing = this.repo.findById(principal.tenantId, id)
    if (!existing || existing.deleted_at) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Transcode job not found', retryable: false, correlation_id: correlationId }) }
    }
    const prev = JSON.parse(existing.payload_json) as Record<string, unknown>
    const input = parsed.data
    const nextProgress = input.progress_pct ?? Number(prev.progress_pct ?? 0)
    const nextStatus = input.status ?? (nextProgress >= 100 ? 'COMPLETED' : (existing.status === 'DEGRADED_FALLBACK' ? 'DEGRADED_FALLBACK' : 'PROCESSED'))
    const nextDigest = sha256Hex(`${String(prev.spec_digest_sha256)}:${nextProgress}:${nextStatus}`)
    const nextSig = signTranscodeReceipt(nextDigest)
    const nextPayload: Record<string, unknown> = {
      ...prev,
      progress_pct: nextProgress,
      degraded_fallback_used: nextStatus === 'DEGRADED_FALLBACK' || prev.degraded_fallback_used === true,
      spec_digest_sha256: nextDigest,
      transcode_receipt_signature_hex: nextSig,
      metadata: input.metadata ?? prev.metadata ?? {},
    }
    const nowIso = new Date().toISOString()
    const nextJson = canonicalJson(nextPayload)
    const checksum = computeAuditChecksum(existing.audit_checksum, nextStatus, nextJson)
    const nextTransitions: StateTransition[] = [
      ...existing.transitions,
      { from: existing.status, to: nextStatus, timestamp: nowIso, previous_checksum: existing.audit_checksum, checksum, reason: 'transcode_job_updated' },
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
          message: updated.reason === 'VERSION_CONFLICT' ? 'Version mismatch' : 'Transcode job not found',
          retryable: updated.reason === 'VERSION_CONFLICT',
          correlation_id: correlationId,
        }),
      }
    }
    this.spans.emit({ name: 'f46.updateRecord', tenant_id: principal.tenantId, duration_ms: performance.now() - started, status: 'ok' })
    return { ok: true, statusCode: 200, record: updated.record, payload: nextPayload }
  }

  deleteRecord(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F46ServiceResult {
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Forbidden', retryable: false, correlation_id: correlationId }) }
    }
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Transcode job not found', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
