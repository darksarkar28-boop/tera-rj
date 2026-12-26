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
  type PipelineStatus,
  type StateTransition,
} from '../../core/shared/r31_prod_kernel.ts'
import {
  F58_CONTRACT,
  F58_EVENT_TYPE,
  F58_STATE_TABLE,
  F58CreateRequestSchema,
  F58UpdateRequestSchema,
} from './frame_accurate_review_schema.ts'

export interface F58ServiceResult {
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

function signReviewCommentDigest(digest: string): string {
  return hmacSha256Hex(digest, getValidatedEnv().TERA_RJ_AUTH_SIGNING_SECRET)
}

export function verifyReviewCommentSig(digest: string, sigHex: string): boolean {
  const expected = Buffer.from(signReviewCommentDigest(digest), 'hex')
  const provided = Buffer.from(sigHex, 'hex')
  if (expected.length === 0 || expected.length !== provided.length) return false
  return timingSafeEqual(expected, provided)
}

export class FrameAccurateReviewService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
  private readonly limiter = new TenantTokenBucketLimiter(100, 20)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F58_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F58ServiceResult {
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

    const rl = this.limiter.consume(principal.tenantId)
    if (!rl.allowed) {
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

    const parsed = F58CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid frame-accurate review comment payload',
          retryable: false,
          correlation_id: correlationId,
          details: { issues: parsed.error.issues },
        }),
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
          error: createErrorEnvelope({
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'Idempotency-Key already used with different payload',
            retryable: false,
            correlation_id: correlationId,
          }),
        }
      }
      return {
        ok: true,
        statusCode: 200,
        record: existing,
        payload: JSON.parse(existing.payload_json) as Record<string, unknown>,
        replayed: true,
      }
    }

    const nowIso = new Date().toISOString()
    const id = `f58_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const frameNumber = Math.round(input.timestamp_seconds * input.fps)
    const watermarkSha256 = sha256Hex(`${input.asset_id}:${input.viewer_id}:${principal.tenantId}`)
    const fallbackToEdgeProxy = input.codec_supported === false
    const playbackMode = fallbackToEdgeProxy ? 'edge-proxy-mp4' : 'native-stream'
    const degradedFallbackUsed = fallbackToEdgeProxy || this.breaker.getState(principal.tenantId) === 'OPEN'
    const status: PipelineStatus = fallbackToEdgeProxy ? 'DEGRADED_FALLBACK' : 'VALIDATED'
    const commentDigest = sha256Hex(
      `${id}:${principal.tenantId}:${input.asset_id}:${frameNumber}:${input.comment_text}:${watermarkSha256}`,
    )
    const signatureHex = signReviewCommentDigest(commentDigest)

    const payload: Record<string, unknown> = {
      contract: F58_CONTRACT,
      asset_id: input.asset_id,
      fps: input.fps,
      timestamp_seconds: input.timestamp_seconds,
      frame_number: frameNumber,
      comment_text: input.comment_text,
      viewer_id: input.viewer_id,
      codec_supported: input.codec_supported,
      resolved: false,
      playback_mode: playbackMode,
      degraded_fallback_used: degradedFallbackUsed,
      watermark_sha256: watermarkSha256,
      comment_digest_sha256: commentDigest,
      signature_hex: signatureHex,
      metadata: input.metadata ?? {},
    }

    const payloadJson = canonicalJson(payload)
    const c1 = computeAuditChecksum(GENESIS, 'RECEIVED', payloadJson)
    const c2 = computeAuditChecksum(c1, status, payloadJson)
    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: nowIso, previous_checksum: GENESIS, checksum: c1 },
      {
        from: 'RECEIVED',
        to: status,
        timestamp: nowIso,
        previous_checksum: c1,
        checksum: c2,
        reason: fallbackToEdgeProxy ? 'codec_unsupported_edge_proxy_mp4_fallback' : 'frame_comment_signed',
      },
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
      source: '/tera-rj/review/frame-comments',
      type: F58_EVENT_TYPE,
      subject: id,
      tenantId: principal.tenantId,
      correlationId,
      data: {
        id,
        asset_id: input.asset_id,
        frame_number: frameNumber,
        timestamp_seconds: input.timestamp_seconds,
        fps: input.fps,
        viewer_id: input.viewer_id,
        playback_mode: playbackMode,
        degraded_fallback_used: degradedFallbackUsed,
        watermark_sha256: watermarkSha256,
      },
    })

    this.spans.emit({
      name: 'f58.createOrReplay',
      tenant_id: principal.tenantId,
      duration_ms: performance.now() - started,
      status: 'ok',
    })

    return { ok: true, statusCode: 201, record, payload, event, replayed: false }
  }

  listRecords(principal: VerifiedPrincipal): F58ServiceResult {
    return { ok: true, statusCode: 200, records: this.repo.listByTenant(principal.tenantId, 50) }
  }

  getRecord(
    principal: VerifiedPrincipal,
    id: string,
    correlationId: string = randomUUID(),
  ): F58ServiceResult {
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return {
        ok: false,
        statusCode: 403,
        error: createErrorEnvelope({
          code: 'TENANT_MISMATCH',
          message: 'Forbidden',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    const record = this.repo.findById(principal.tenantId, id)
    if (!record || record.deleted_at) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'Frame review comment not found',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    return { ok: true, statusCode: 200, record, payload: JSON.parse(record.payload_json) as Record<string, unknown> }
  }

  updateRecord(
    principal: VerifiedPrincipal,
    id: string,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F58ServiceResult {
    const parsed = F58UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid frame-accurate review comment update',
          retryable: false,
          correlation_id: correlationId,
          details: { issues: parsed.error.issues },
        }),
      }
    }

    const existing = this.repo.findById(principal.tenantId, id)
    if (!existing || existing.deleted_at) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'Frame review comment not found',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const input = parsed.data
    const prev = JSON.parse(existing.payload_json) as Record<string, unknown>
    const nextCommentText = input.comment_text ?? String(prev.comment_text ?? '')
    const nextResolved = input.resolved ?? Boolean(prev.resolved ?? false)
    const fallbackToEdgeProxy = prev.codec_supported === false
    const nextStatus: PipelineStatus = input.status ?? (fallbackToEdgeProxy ? 'DEGRADED_FALLBACK' : 'PROCESSED')
    const degradedFallbackUsed = fallbackToEdgeProxy || nextStatus === 'DEGRADED_FALLBACK'
    const watermarkSha256 = String(prev.watermark_sha256 ?? '')
    const frameNumber = Number(prev.frame_number ?? 0)
    const assetId = String(prev.asset_id ?? '')
    const commentDigest = sha256Hex(
      `${id}:${principal.tenantId}:${assetId}:${frameNumber}:${nextCommentText}:${watermarkSha256}`,
    )
    const signatureHex = signReviewCommentDigest(commentDigest)

    const nextPayload: Record<string, unknown> = {
      ...prev,
      comment_text: nextCommentText,
      resolved: nextResolved,
      degraded_fallback_used: degradedFallbackUsed,
      comment_digest_sha256: commentDigest,
      signature_hex: signatureHex,
      metadata: input.metadata ?? prev.metadata ?? {},
    }

    const nowIso = new Date().toISOString()
    const nextJson = canonicalJson(nextPayload)
    const checksum = computeAuditChecksum(existing.audit_checksum, nextStatus, nextJson)
    const nextTransitions: StateTransition[] = [
      ...existing.transitions,
      {
        from: existing.status,
        to: nextStatus,
        timestamp: nowIso,
        previous_checksum: existing.audit_checksum,
        checksum,
        reason: nextResolved ? 'frame_comment_resolved' : 'frame_comment_updated',
      },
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
          message: updated.reason === 'VERSION_CONFLICT' ? 'Version mismatch' : 'Frame review comment not found',
          retryable: updated.reason === 'VERSION_CONFLICT',
          correlation_id: correlationId,
        }),
      }
    }

    return { ok: true, statusCode: 200, record: updated.record, payload: nextPayload }
  }

  deleteRecord(
    principal: VerifiedPrincipal,
    id: string,
    correlationId: string = randomUUID(),
  ): F58ServiceResult {
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'Frame review comment not found',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
