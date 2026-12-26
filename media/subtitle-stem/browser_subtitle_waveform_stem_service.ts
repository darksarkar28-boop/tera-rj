import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  canonicalJson,
  computeAuditChecksum,
  createCloudEvent,
  createErrorEnvelope,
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
import { getValidatedEnv } from '../../server/utils/env.ts'
import {
  F50_CONTRACT_VERSION,
  F50_EVENT_TYPE,
  F50_TABLE_NAME,
  F50CreateRequestSchema,
  F50UpdateRequestSchema,
  type F50StoredPayload,
  type F50SubtitleFormat,
} from './browser_subtitle_waveform_stem_schema.ts'

export interface F50RequestContext {
  tenantId: string
  actorId: string
  correlationId?: string
  idempotencyKey?: string
}

export interface F50RecordView {
  id: string
  tenant_id: string
  status: PipelineStatus
  version: number
  audit_checksum: string
  transitions: StateTransition[]
  payload: F50StoredPayload
  created_at: string
  updated_at: string
}

export type F50ServiceResult<T = Record<string, unknown>> =
  | {
    ok: true
    statusCode: 200 | 201
    data: T
    event?: CloudEventEnvelope<Record<string, unknown>>
    correlationId: string
  }
  | {
    ok: false
    statusCode: 400 | 401 | 403 | 404 | 409 | 429
    error: ErrorEnvelope
    correlationId: string
  }

function signSubtitleDigest(digest: string): string {
  const secret = getValidatedEnv().TERA_RJ_AUTH_SIGNING_SECRET
  return createHmac('sha256', secret).update(digest, 'utf8').digest('hex')
}

export function verifySubtitleDigest(digest: string, sigHex: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(sigHex)) {
    return false
  }
  const expectedHex = signSubtitleDigest(digest)
  const expectedBuf = Buffer.from(expectedHex, 'hex')
  const actualBuf = Buffer.from(sigHex, 'hex')
  if (expectedBuf.length !== actualBuf.length) {
    return false
  }
  return timingSafeEqual(expectedBuf, actualBuf)
}

function buildCueDigest(input: {
  mediaTitle: string
  subtitleFormat: F50SubtitleFormat
  language: string
  cueCount: number
  trimStartSeconds: number
  trimEndSeconds?: number
  timeOffsetMs: number
}): string {
  return sha256Hex(canonicalJson(input))
}

function generateWaveformPeaks(seed: string, sampleCount = 16): number[] {
  const digest = sha256Hex(seed)
  const peaks: number[] = []
  for (let i = 0; i < sampleCount; i++) {
    const hexByte = digest.slice((i * 2) % digest.length, ((i * 2) % digest.length) + 2)
    const raw = parseInt(hexByte, 16)
    peaks.push(Math.round(((raw / 255) * 0.9 + 0.05) * 1000) / 1000)
  }
  return peaks
}

export class SubtitleStemUtilityService {
  private readonly repo: SqliteStateRepository
  private readonly breaker: TenantCircuitBreaker
  private readonly rateLimiter: TenantTokenBucketLimiter
  private readonly spans: OTelSpanRingBuffer

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F50_TABLE_NAME)
    this.breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
    this.rateLimiter = new TenantTokenBucketLimiter(60, 10)
    this.spans = new OTelSpanRingBuffer(1000)
  }

  private toView(record: PersistedStateRecord): F50RecordView {
    const payload = JSON.parse(record.payload_json) as F50StoredPayload
    return {
      id: record.id,
      tenant_id: record.tenant_id,
      status: record.status,
      version: record.version,
      audit_checksum: record.audit_checksum,
      transitions: record.transitions,
      payload,
      created_at: record.created_at,
      updated_at: record.updated_at,
    }
  }

  getTelemetrySpans(): Array<Record<string, unknown>> {
    return this.spans.list()
  }

  create(
    ctx: F50RequestContext,
    rawInput: unknown,
  ): F50ServiceResult<{
    record: F50RecordView
    idempotent_replay: boolean
    degraded_fallback_used: boolean
    editor_mode: F50StoredPayload['editor_mode']
  }> {
    const startedMs = performance.now()
    const correlationId: string = ctx.correlationId?.trim() || randomUUID()

    const rate = this.rateLimiter.consume(ctx.tenantId)
    if (!rate.allowed) {
      return {
        ok: false,
        statusCode: 429,
        correlationId,
        error: createErrorEnvelope({
          code: 'RATE_LIMITED',
          message: 'Tenant request rate limit exceeded',
          retryable: true,
          correlation_id: correlationId,
        }),
      }
    }

    const parsed = F50CreateRequestSchema.safeParse(rawInput)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        correlationId,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid F50 subtitle and audio-stem request payload',
          retryable: false,
          correlation_id: correlationId,
          details: {
            issues: parsed.error.issues.map((issue) => ({
              path: issue.path.join('.'),
              message: issue.message,
            })),
          },
        }),
      }
    }

    const input = parsed.data
    if (
      input.trim_end_seconds !== undefined &&
      input.trim_end_seconds <= input.trim_start_seconds
    ) {
      return {
        ok: false,
        statusCode: 400,
        correlationId,
        error: createErrorEnvelope({
          code: 'INVALID_TRIM_RANGE',
          message: 'trim_end_seconds must be greater than trim_start_seconds',
          retryable: false,
          correlation_id: correlationId,
          details: {
            trim_start_seconds: input.trim_start_seconds,
            trim_end_seconds: input.trim_end_seconds,
          },
        }),
      }
    }

    const idempotencyKey = ctx.idempotencyKey?.trim() || randomUUID()
    const requestHash = sha256Hex(canonicalJson(input))
    const existing = this.repo.findByIdempotencyKey(ctx.tenantId, idempotencyKey)

    if (existing) {
      if (existing.request_hash !== requestHash) {
        return {
          ok: false,
          statusCode: 409,
          correlationId,
          error: createErrorEnvelope({
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'Idempotency key already used with a different payload',
            retryable: false,
            correlation_id: correlationId,
          }),
        }
      }
      const view = this.toView(existing)
      const replayEvent = createCloudEvent({
        type: F50_EVENT_TYPE,
        subject: existing.id,
        tenantId: ctx.tenantId,
        correlationId,
        data: {
          record_id: existing.id,
          media_title: view.payload.media_title,
          subtitle_format: view.payload.subtitle_format,
          status: existing.status,
          version: existing.version,
          idempotent_replay: true,
        },
      })
      return {
        ok: true,
        statusCode: 200,
        correlationId,
        event: replayEvent,
        data: {
          record: view,
          idempotent_replay: true,
          degraded_fallback_used: view.payload.degraded_fallback_used,
          editor_mode: view.payload.editor_mode,
        },
      }
    }

    const breakerState = this.breaker.getState(ctx.tenantId)
    const shouldDegrade = input.r10_online === false || breakerState === 'OPEN'
    if (input.r10_online === false) {
      this.breaker.recordFailure(ctx.tenantId)
    } else if (breakerState !== 'OPEN') {
      this.breaker.recordSuccess(ctx.tenantId)
    }

    const effectiveSubtitleFormat: F50SubtitleFormat = shouldDegrade
      ? 'vtt'
      : input.subtitle_format
    const effectiveEnd = input.trim_end_seconds ?? input.duration_seconds
    const effectiveDuration = Math.max(0, Math.round((effectiveEnd - input.trim_start_seconds) * 1000) / 1000)
    const cueDigest = buildCueDigest({
      mediaTitle: input.media_title,
      subtitleFormat: effectiveSubtitleFormat,
      language: input.language,
      cueCount: input.cue_count,
      trimStartSeconds: input.trim_start_seconds,
      trimEndSeconds: input.trim_end_seconds,
      timeOffsetMs: 0,
    })
    const cueSignature = signSubtitleDigest(cueDigest)

    const payload: F50StoredPayload = {
      schema_version: F50_CONTRACT_VERSION,
      media_title: input.media_title,
      subtitle_format: effectiveSubtitleFormat,
      language: input.language,
      duration_seconds: input.duration_seconds,
      trim_start_seconds: input.trim_start_seconds,
      ...(input.trim_end_seconds !== undefined ? { trim_end_seconds: input.trim_end_seconds } : {}),
      effective_duration_seconds: effectiveDuration,
      stem_mode: input.stem_mode,
      r10_online: input.r10_online,
      editor_mode: shouldDegrade ? 'manual-vtt-fallback' : 'ai-assisted-stem-editor',
      degraded_fallback_used: shouldDegrade,
      cue_count: input.cue_count,
      time_offset_ms: 0,
      cue_digest: cueDigest,
      cue_signature: cueSignature,
      waveform_peaks: generateWaveformPeaks(`${input.media_title}:${input.stem_mode}:${input.duration_seconds}`),
      ...(input.metadata ? { metadata: input.metadata } : {}),
    }

    const now = new Date().toISOString()
    const payloadJson = canonicalJson(payload)
    const id = randomUUID()
    const genesis = 'GENESIS'
    const c1 = computeAuditChecksum(genesis, 'RECEIVED', payloadJson)
    const c2 = computeAuditChecksum(c1, 'VALIDATED', payloadJson)
    const finalStatus: PipelineStatus = shouldDegrade ? 'DEGRADED_FALLBACK' : 'PROCESSED'
    const c3 = computeAuditChecksum(c2, finalStatus, payloadJson)

    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: now, previous_checksum: genesis, checksum: c1 },
      { from: 'RECEIVED', to: 'VALIDATED', timestamp: now, previous_checksum: c1, checksum: c2 },
      {
        from: 'VALIDATED',
        to: finalStatus,
        timestamp: now,
        previous_checksum: c2,
        checksum: c3,
        ...(shouldDegrade ? { reason: 'R10_OFFLINE_MANUAL_VTT_FALLBACK' } : {}),
      },
    ]

    const record: PersistedStateRecord = {
      id,
      tenant_id: ctx.tenantId,
      idempotency_key: idempotencyKey,
      request_hash: requestHash,
      status: finalStatus,
      version: 1,
      payload_json: payloadJson,
      audit_checksum: c3,
      transitions,
      deleted_at: null,
      created_at: now,
      updated_at: now,
    }

    this.repo.insert(record)

    const event = createCloudEvent({
      type: F50_EVENT_TYPE,
      subject: id,
      tenantId: ctx.tenantId,
      correlationId,
      data: {
        record_id: id,
        media_title: payload.media_title,
        subtitle_format: payload.subtitle_format,
        stem_mode: payload.stem_mode,
        editor_mode: payload.editor_mode,
        degraded_fallback_used: payload.degraded_fallback_used,
        status: finalStatus,
        version: 1,
      },
    })

    this.spans.emit({
      name: 'f50.create',
      tenant_id: ctx.tenantId,
      actor_id: ctx.actorId,
      correlation_id: correlationId,
      record_id: id,
      editor_mode: payload.editor_mode,
      status: finalStatus,
      duration_ms: Math.round((performance.now() - startedMs) * 100) / 100,
    })

    return {
      ok: true,
      statusCode: 201,
      correlationId,
      event,
      data: {
        record: this.toView(record),
        idempotent_replay: false,
        degraded_fallback_used: payload.degraded_fallback_used,
        editor_mode: payload.editor_mode,
      },
    }
  }

  getOrList(
    ctx: F50RequestContext,
    id?: string,
    limit = 50,
  ): F50ServiceResult<{ record: F50RecordView } | { items: F50RecordView[]; count: number }> {
    const correlationId: string = ctx.correlationId?.trim() || randomUUID()
    const rate = this.rateLimiter.consume(ctx.tenantId)
    if (!rate.allowed) {
      return {
        ok: false,
        statusCode: 429,
        correlationId,
        error: createErrorEnvelope({
          code: 'RATE_LIMITED',
          message: 'Tenant request rate limit exceeded',
          retryable: true,
          correlation_id: correlationId,
        }),
      }
    }

    if (id && id.trim()) {
      const targetId = id.trim()
      const ownerTenant = this.repo.findOwnerTenant(targetId)
      if (ownerTenant && ownerTenant !== ctx.tenantId) {
        return {
          ok: false,
          statusCode: 403,
          correlationId,
          error: createErrorEnvelope({
            code: 'TENANT_MISMATCH',
            message: 'Cross-tenant resource access denied',
            retryable: false,
            correlation_id: correlationId,
          }),
        }
      }
      const record = this.repo.findById(ctx.tenantId, targetId)
      if (!record) {
        return {
          ok: false,
          statusCode: 404,
          correlationId,
          error: createErrorEnvelope({
            code: 'NOT_FOUND',
            message: 'Subtitle/stem job not found',
            retryable: false,
            correlation_id: correlationId,
          }),
        }
      }
      this.spans.emit({
        name: 'f50.get',
        tenant_id: ctx.tenantId,
        correlation_id: correlationId,
        record_id: targetId,
      })
      return {
        ok: true,
        statusCode: 200,
        correlationId,
        data: { record: this.toView(record) },
      }
    }

    const boundedLimit = Math.max(1, Math.min(100, Math.floor(limit)))
    const records = this.repo.listByTenant(ctx.tenantId, boundedLimit)
    this.spans.emit({
      name: 'f50.list',
      tenant_id: ctx.tenantId,
      correlation_id: correlationId,
      count: records.length,
    })
    return {
      ok: true,
      statusCode: 200,
      correlationId,
      data: {
        items: records.map((record) => this.toView(record)),
        count: records.length,
      },
    }
  }

  update(
    ctx: F50RequestContext,
    id: string,
    rawInput: unknown,
  ): F50ServiceResult<{ record: F50RecordView }> {
    const correlationId: string = ctx.correlationId?.trim() || randomUUID()
    const rate = this.rateLimiter.consume(ctx.tenantId)
    if (!rate.allowed) {
      return {
        ok: false,
        statusCode: 429,
        correlationId,
        error: createErrorEnvelope({
          code: 'RATE_LIMITED',
          message: 'Tenant request rate limit exceeded',
          retryable: true,
          correlation_id: correlationId,
        }),
      }
    }

    const targetId = id.trim()
    if (!targetId) {
      return {
        ok: false,
        statusCode: 400,
        correlationId,
        error: createErrorEnvelope({
          code: 'MISSING_ID',
          message: 'Record id is required for update',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const parsed = F50UpdateRequestSchema.safeParse(rawInput)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        correlationId,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid F50 update request payload',
          retryable: false,
          correlation_id: correlationId,
          details: {
            issues: parsed.error.issues.map((issue) => ({
              path: issue.path.join('.'),
              message: issue.message,
            })),
          },
        }),
      }
    }

    const ownerTenant = this.repo.findOwnerTenant(targetId)
    if (ownerTenant && ownerTenant !== ctx.tenantId) {
      return {
        ok: false,
        statusCode: 403,
        correlationId,
        error: createErrorEnvelope({
          code: 'TENANT_MISMATCH',
          message: 'Cross-tenant resource update denied',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const existing = this.repo.findById(ctx.tenantId, targetId, true)
    if (!existing || existing.deleted_at) {
      return {
        ok: false,
        statusCode: 404,
        correlationId,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'Subtitle/stem job not found',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    if (existing.version !== parsed.data.expected_version) {
      return {
        ok: false,
        statusCode: 409,
        correlationId,
        error: createErrorEnvelope({
          code: 'VERSION_CONFLICT',
          message: 'Optimistic lock version mismatch',
          retryable: true,
          correlation_id: correlationId,
          details: {
            expected_version: parsed.data.expected_version,
            current_version: existing.version,
          },
        }),
      }
    }

    const prevPayload = JSON.parse(existing.payload_json) as F50StoredPayload
    const nextFormat = parsed.data.subtitle_format ?? prevPayload.subtitle_format
    const nextOffsetMs = parsed.data.time_offset_ms ?? prevPayload.time_offset_ms
    const nextCueCount = parsed.data.cue_count ?? prevPayload.cue_count
    const nextStatus: PipelineStatus = parsed.data.status ?? existing.status
    const nextMetadata = parsed.data.metadata !== undefined
      ? { ...(prevPayload.metadata ?? {}), ...parsed.data.metadata }
      : prevPayload.metadata

    const cueDigest = buildCueDigest({
      mediaTitle: prevPayload.media_title,
      subtitleFormat: nextFormat,
      language: prevPayload.language,
      cueCount: nextCueCount,
      trimStartSeconds: prevPayload.trim_start_seconds,
      trimEndSeconds: prevPayload.trim_end_seconds,
      timeOffsetMs: nextOffsetMs,
    })
    const cueSignature = signSubtitleDigest(cueDigest)

    const nextPayload: F50StoredPayload = {
      ...prevPayload,
      subtitle_format: nextFormat,
      time_offset_ms: nextOffsetMs,
      cue_count: nextCueCount,
      cue_digest: cueDigest,
      cue_signature: cueSignature,
      ...(nextMetadata !== undefined ? { metadata: nextMetadata } : {}),
    }

    const now = new Date().toISOString()
    const payloadJson = canonicalJson(nextPayload)
    const nextChecksum = computeAuditChecksum(existing.audit_checksum, nextStatus, payloadJson)
    const nextTransitions: StateTransition[] = [
      ...existing.transitions,
      {
        from: existing.status,
        to: nextStatus,
        timestamp: now,
        previous_checksum: existing.audit_checksum,
        checksum: nextChecksum,
        reason: 'PATCH_UPDATE',
      },
    ]

    const updated = this.repo.updateOptimistic(ctx.tenantId, targetId, parsed.data.expected_version, {
      status: nextStatus,
      payload_json: payloadJson,
      audit_checksum: nextChecksum,
      transitions: nextTransitions,
      updated_at: now,
    })

    if (!updated.ok) {
      const isConflict = updated.reason === 'VERSION_CONFLICT'
      return {
        ok: false,
        statusCode: isConflict ? 409 : 404,
        correlationId,
        error: createErrorEnvelope({
          code: isConflict ? 'VERSION_CONFLICT' : 'NOT_FOUND',
          message: isConflict ? 'Optimistic lock version mismatch' : 'Subtitle/stem job not found',
          retryable: isConflict,
          correlation_id: correlationId,
        }),
      }
    }

    const event = createCloudEvent({
      type: F50_EVENT_TYPE,
      subject: updated.record.id,
      tenantId: ctx.tenantId,
      correlationId,
      data: {
        record_id: updated.record.id,
        subtitle_format: nextFormat,
        time_offset_ms: nextOffsetMs,
        cue_count: nextCueCount,
        status: updated.record.status,
        version: updated.record.version,
      },
    })

    this.spans.emit({
      name: 'f50.update',
      tenant_id: ctx.tenantId,
      correlation_id: correlationId,
      record_id: updated.record.id,
      version: updated.record.version,
    })

    return {
      ok: true,
      statusCode: 200,
      correlationId,
      event,
      data: { record: this.toView(updated.record) },
    }
  }

  softDelete(
    ctx: F50RequestContext,
    id: string,
  ): F50ServiceResult<{
    deleted: true
    id: string
    tenant_id: string
    correlation_id: string
  }> {
    const correlationId: string = ctx.correlationId?.trim() || randomUUID()
    const rate = this.rateLimiter.consume(ctx.tenantId)
    if (!rate.allowed) {
      return {
        ok: false,
        statusCode: 429,
        correlationId,
        error: createErrorEnvelope({
          code: 'RATE_LIMITED',
          message: 'Tenant request rate limit exceeded',
          retryable: true,
          correlation_id: correlationId,
        }),
      }
    }

    const targetId = id.trim()
    if (!targetId) {
      return {
        ok: false,
        statusCode: 400,
        correlationId,
        error: createErrorEnvelope({
          code: 'MISSING_ID',
          message: 'Record id is required for deletion',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const ownerTenant = this.repo.findOwnerTenant(targetId)
    if (ownerTenant && ownerTenant !== ctx.tenantId) {
      return {
        ok: false,
        statusCode: 403,
        correlationId,
        error: createErrorEnvelope({
          code: 'TENANT_MISMATCH',
          message: 'Cross-tenant resource deletion denied',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const deleted = this.repo.softDelete(ctx.tenantId, targetId)
    if (!deleted) {
      return {
        ok: false,
        statusCode: 404,
        correlationId,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'Subtitle/stem job not found',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const event = createCloudEvent({
      type: F50_EVENT_TYPE,
      subject: targetId,
      tenantId: ctx.tenantId,
      correlationId,
      data: {
        record_id: targetId,
        deleted: true,
      },
    })

    this.spans.emit({
      name: 'f50.delete',
      tenant_id: ctx.tenantId,
      correlation_id: correlationId,
      record_id: targetId,
    })

    return {
      ok: true,
      statusCode: 200,
      correlationId,
      event,
      data: {
        deleted: true,
        id: targetId,
        tenant_id: ctx.tenantId,
        correlation_id: correlationId,
      },
    }
  }
}
