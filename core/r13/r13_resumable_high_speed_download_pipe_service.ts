import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  SCHEMA_VERSION,
  OTelSpanRingBuffer,
  SqliteStateRepository,
  TenantCircuitBreaker,
  TenantTokenBucketLimiter,
  canonicalJson,
  computeAuditChecksum,
  createCloudEvent,
  createErrorEnvelope,
  sha256Hex,
  type CloudEventEnvelope,
  type ErrorEnvelope,
  type PersistedStateRecord,
  type PipelineStatus,
  type StateTransition,
} from '../shared/r31_prod_kernel.ts'
import type { VerifiedPrincipal } from '../../server/utils/authGuard.ts'
import { validateSafeUrl } from '../../server/utils/security.ts'
import {
  F02CreateRequestSchema,
  F02UpdateRequestSchema,
  type F02BackpressureWindow,
  type F02ChunkRange,
  type F02PayloadState,
} from './r13_resumable_high_speed_download_pipe_schema.ts'

export const F02_STATE_TABLE = 'tera_rj_core_f02_state_f02' as const
export const F02_EVENT_TYPE = 'com.aether.r31.r13_resumable_high_speed_download_pipe.v1' as const
export const F02_DEGRADED_CODE = 'OWN18_PROVIDER_UNAVAILABLE' as const

const GENESIS_CHECKSUM = '0'.repeat(64)
const MAX_WINDOW_RANGES = 32
const MAX_HIGH_WATER_BYTES = 134_217_728

export interface F02ServiceResponse<T = Record<string, unknown>> {
  statusCode: number
  body: T | ErrorEnvelope
  event?: CloudEventEnvelope<Record<string, unknown>>
}

function buildChunkWindow(
  totalBytes: number,
  chunkSizeBytes: number,
  resumeOffsetBytes: number,
  effectiveConcurrency: number,
): { chunkCount: number; completedChunks: number; ranges: F02ChunkRange[] } {
  const chunkCount = Math.ceil(totalBytes / chunkSizeBytes)
  const completedChunks = Math.min(chunkCount, Math.floor(resumeOffsetBytes / chunkSizeBytes))
  const windowLimit = Math.min(MAX_WINDOW_RANGES, Math.max(effectiveConcurrency * 4, 8))
  const ranges: F02ChunkRange[] = []

  let cursor = resumeOffsetBytes
  let index = completedChunks
  while (cursor < totalBytes && ranges.length < windowLimit) {
    const endByte = Math.min(totalBytes - 1, cursor + chunkSizeBytes - 1)
    const lengthBytes = endByte - cursor + 1
    ranges.push({
      index,
      start_byte: cursor,
      end_byte: endByte,
      length_bytes: lengthBytes,
      range_header: `bytes=${cursor}-${endByte}`,
    })
    cursor = endByte + 1
    index += 1
  }

  return { chunkCount, completedChunks, ranges }
}

function buildBackpressure(
  chunkSizeBytes: number,
  maxConcurrency: number,
  degraded: boolean,
): F02BackpressureWindow {
  const effectiveConcurrency = degraded ? 1 : maxConcurrency
  const highWater = Math.min(chunkSizeBytes * effectiveConcurrency * 2, MAX_HIGH_WATER_BYTES)
  return {
    effective_concurrency: effectiveConcurrency,
    high_water_mark_bytes: highWater,
    low_water_mark_bytes: Math.floor(highWater / 2),
    strategy: degraded ? 'SERIAL_FALLBACK' : 'ADAPTIVE_AIMD',
  }
}

function appendTransition(
  transitions: StateTransition[],
  from: PipelineStatus | null,
  to: PipelineStatus,
  payloadJson: string,
  timestamp: string,
  reason?: string,
): StateTransition {
  const prevChecksum = transitions.length > 0 ? transitions[transitions.length - 1].checksum : GENESIS_CHECKSUM
  const label = `${from ?? 'INIT'}->${to}`
  const checksum = computeAuditChecksum(prevChecksum, label, payloadJson)
  const entry: StateTransition = {
    from,
    to,
    timestamp,
    previous_checksum: prevChecksum,
    checksum,
    ...(reason ? { reason } : {}),
  }
  transitions.push(entry)
  return entry
}

export class R13DownloadPipeService {
  private readonly repo: SqliteStateRepository
  private readonly breaker: TenantCircuitBreaker
  private readonly limiter: TenantTokenBucketLimiter
  private readonly spans: OTelSpanRingBuffer

  constructor(
    db: DatabaseSync,
    options: {
      breaker?: TenantCircuitBreaker
      limiter?: TenantTokenBucketLimiter
      spans?: OTelSpanRingBuffer
    } = {},
  ) {
    this.repo = new SqliteStateRepository(db, F02_STATE_TABLE)
    this.breaker = options.breaker ?? new TenantCircuitBreaker()
    this.limiter = options.limiter ?? new TenantTokenBucketLimiter()
    this.spans = options.spans ?? new OTelSpanRingBuffer()
  }

  getCircuitBreaker(): TenantCircuitBreaker {
    return this.breaker
  }

  getRateLimiter(): TenantTokenBucketLimiter {
    return this.limiter
  }

  getSpans(): OTelSpanRingBuffer {
    return this.spans
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string,
    rawBody: unknown,
    correlationId?: string,
  ): F02ServiceResponse {
    const corrId = correlationId?.trim() || randomUUID()
    const cleanKey = idempotencyKey.trim()
    if (!cleanKey) {
      return {
        statusCode: 400,
        body: createErrorEnvelope({
          code: 'MISSING_IDEMPOTENCY_KEY',
          message: 'Idempotency-Key header is required',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    const rate = this.limiter.consume(principal.tenantId)
    if (!rate.allowed) {
      this.spans.emit({
        op: 'f02.createOrReplay',
        tenant_id: principal.tenantId,
        correlation_id: corrId,
        status: 429,
      })
      return {
        statusCode: 429,
        body: createErrorEnvelope({
          code: 'RATE_LIMITED',
          message: 'Per-tenant download pipe rate limit exceeded',
          retryable: true,
          correlation_id: corrId,
        }),
      }
    }

    const parsed = F02CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        statusCode: 400,
        body: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid download pipe request payload',
          retryable: false,
          correlation_id: corrId,
          details: { issues: parsed.error.issues },
        }),
      }
    }

    const input = parsed.data
    if (input.resume_offset_bytes > input.total_bytes) {
      return {
        statusCode: 400,
        body: createErrorEnvelope({
          code: 'INVALID_RESUME_OFFSET',
          message: 'resume_offset_bytes cannot exceed total_bytes',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    const urlCheck = validateSafeUrl(input.source_url)
    if (!urlCheck.valid || !urlCheck.url) {
      return {
        statusCode: 400,
        body: createErrorEnvelope({
          code: 'SSRF_BLOCKED',
          message: urlCheck.error ?? 'Unsafe source URL rejected',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    const normalizedUrl = urlCheck.url.href
    const requestHash = sha256Hex(canonicalJson({ ...input, source_url: normalizedUrl }))

    const existing = this.repo.findByIdempotencyKey(principal.tenantId, cleanKey)
    if (existing) {
      if (existing.request_hash !== requestHash) {
        return {
          statusCode: 409,
          body: createErrorEnvelope({
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'Idempotency key already bound to a different request payload',
            retryable: false,
            correlation_id: corrId,
          }),
        }
      }

      const existingPayload = JSON.parse(existing.payload_json) as F02PayloadState
      const replayEvent = createCloudEvent({
        type: F02_EVENT_TYPE,
        subject: existing.id,
        tenantId: principal.tenantId,
        correlationId: corrId,
        data: {
          id: existing.id,
          status: existing.status,
          version: existing.version,
          replayed: true,
          stream_plan_digest_sha256: existingPayload.stream_plan_digest_sha256,
          degraded_fallback_used: existingPayload.degraded_fallback_used,
          ...(existingPayload.fallback_code ? { code: existingPayload.fallback_code } : {}),
        },
      })
      this.spans.emit({
        op: 'f02.createOrReplay',
        tenant_id: principal.tenantId,
        correlation_id: corrId,
        record_id: existing.id,
        replayed: true,
        status: 200,
      })
      return {
        statusCode: 200,
        event: replayEvent,
        body: {
          schema_version: SCHEMA_VERSION,
          replayed: true,
          degraded_fallback_used: existingPayload.degraded_fallback_used,
          ...(existingPayload.fallback_code ? { code: existingPayload.fallback_code } : {}),
          record: existing,
          data: existingPayload,
          event: replayEvent,
          correlation_id: corrId,
        },
      }
    }

    const breakerState = this.breaker.getState(principal.tenantId)
    const degraded = input.simulate_pool_degraded || breakerState === 'OPEN'
    if (input.simulate_pool_degraded) {
      this.breaker.recordFailure(principal.tenantId)
    } else if (!degraded) {
      this.breaker.recordSuccess(principal.tenantId)
    }

    const backpressure = buildBackpressure(input.chunk_size_bytes, input.max_concurrency, degraded)
    const chunkPlan = buildChunkWindow(
      input.total_bytes,
      input.chunk_size_bytes,
      input.resume_offset_bytes,
      backpressure.effective_concurrency,
    )
    const remainingBytes = Math.max(0, input.total_bytes - input.resume_offset_bytes)

    const streamPlanDigest = sha256Hex(
      canonicalJson({
        source_url: normalizedUrl,
        total_bytes: input.total_bytes,
        chunk_size_bytes: input.chunk_size_bytes,
        max_concurrency: input.max_concurrency,
        resume_offset_bytes: input.resume_offset_bytes,
        chunk_count: chunkPlan.chunkCount,
      }),
    )

    const payloadState: F02PayloadState = {
      schema_version: SCHEMA_VERSION,
      source_url: normalizedUrl,
      total_bytes: input.total_bytes,
      chunk_size_bytes: input.chunk_size_bytes,
      max_concurrency: input.max_concurrency,
      resume_offset_bytes: input.resume_offset_bytes,
      remaining_bytes: remainingBytes,
      chunk_count: chunkPlan.chunkCount,
      completed_chunks: chunkPlan.completedChunks,
      active_window_ranges: chunkPlan.ranges,
      backpressure,
      stream_plan_digest_sha256: streamPlanDigest,
      verified_chunk_digests: [],
      last_checkpoint_digest_sha256: null,
      degraded_fallback_used: degraded,
      fallback_code: degraded ? F02_DEGRADED_CODE : null,
      actor_id: principal.actorId,
      correlation_id: corrId,
    }

    const payloadJson = canonicalJson(payloadState)
    const now = new Date().toISOString()
    const transitions: StateTransition[] = []
    appendTransition(transitions, null, 'RECEIVED', payloadJson, now)
    appendTransition(transitions, 'RECEIVED', 'VALIDATED', payloadJson, now)

    const finalStatus: PipelineStatus = degraded
      ? 'DEGRADED_FALLBACK'
      : remainingBytes === 0
        ? 'COMPLETED'
        : 'PROCESSED'
    const lastTransition = appendTransition(
      transitions,
      'VALIDATED',
      finalStatus,
      payloadJson,
      now,
      degraded ? F02_DEGRADED_CODE : undefined,
    )

    const record: PersistedStateRecord = {
      id: randomUUID(),
      tenant_id: principal.tenantId,
      idempotency_key: cleanKey,
      request_hash: requestHash,
      status: finalStatus,
      version: 1,
      payload_json: payloadJson,
      audit_checksum: lastTransition.checksum,
      transitions,
      deleted_at: null,
      created_at: now,
      updated_at: now,
    }

    this.repo.insert(record)

    const event = createCloudEvent({
      type: F02_EVENT_TYPE,
      subject: record.id,
      tenantId: principal.tenantId,
      correlationId: corrId,
      data: {
        id: record.id,
        status: record.status,
        version: record.version,
        replayed: false,
        stream_plan_digest_sha256: streamPlanDigest,
        resume_offset_bytes: input.resume_offset_bytes,
        total_bytes: input.total_bytes,
        degraded_fallback_used: degraded,
        ...(degraded ? { code: F02_DEGRADED_CODE } : {}),
      },
    })

    this.spans.emit({
      op: 'f02.createOrReplay',
      tenant_id: principal.tenantId,
      correlation_id: corrId,
      record_id: record.id,
      replayed: false,
      degraded_fallback_used: degraded,
      status: 201,
    })

    return {
      statusCode: 201,
      event,
      body: {
        schema_version: SCHEMA_VERSION,
        replayed: false,
        degraded_fallback_used: degraded,
        ...(degraded ? { code: F02_DEGRADED_CODE } : {}),
        record,
        data: payloadState,
        event,
        correlation_id: corrId,
      },
    }
  }

  getOrList(principal: VerifiedPrincipal, id?: string, correlationId?: string): F02ServiceResponse {
    const corrId = correlationId?.trim() || randomUUID()
    const cleanId = id?.trim()

    if (cleanId) {
      const ownerTenant = this.repo.findOwnerTenant(cleanId)
      if (!ownerTenant) {
        return {
          statusCode: 404,
          body: createErrorEnvelope({
            code: 'NOT_FOUND',
            message: 'Download pipe record not found',
            retryable: false,
            correlation_id: corrId,
          }),
        }
      }
      if (ownerTenant !== principal.tenantId) {
        return {
          statusCode: 403,
          body: createErrorEnvelope({
            code: 'TENANT_MISMATCH',
            message: 'Cross-tenant download pipe access denied',
            retryable: false,
            correlation_id: corrId,
          }),
        }
      }

      const record = this.repo.findById(principal.tenantId, cleanId, false)
      if (!record) {
        return {
          statusCode: 404,
          body: createErrorEnvelope({
            code: 'NOT_FOUND',
            message: 'Download pipe record not found',
            retryable: false,
            correlation_id: corrId,
          }),
        }
      }

      const data = JSON.parse(record.payload_json) as F02PayloadState
      return {
        statusCode: 200,
        body: {
          schema_version: SCHEMA_VERSION,
          record,
          data,
          correlation_id: corrId,
        },
      }
    }

    const records = this.repo.listByTenant(principal.tenantId, 50)
    return {
      statusCode: 200,
      body: {
        schema_version: SCHEMA_VERSION,
        items: records.map((record) => ({
          record,
          data: JSON.parse(record.payload_json) as F02PayloadState,
        })),
        count: records.length,
        correlation_id: corrId,
      },
    }
  }

  advanceCheckpoint(
    principal: VerifiedPrincipal,
    id: string,
    rawBody: unknown,
    correlationId?: string,
  ): F02ServiceResponse {
    const corrId = correlationId?.trim() || randomUUID()
    const cleanId = id?.trim()
    if (!cleanId) {
      return {
        statusCode: 400,
        body: createErrorEnvelope({
          code: 'MISSING_ID',
          message: 'Record id is required',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    const parsed = F02UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        statusCode: 400,
        body: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid checkpoint update payload',
          retryable: false,
          correlation_id: corrId,
          details: { issues: parsed.error.issues },
        }),
      }
    }

    const ownerTenant = this.repo.findOwnerTenant(cleanId)
    if (!ownerTenant) {
      return {
        statusCode: 404,
        body: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'Download pipe record not found',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }
    if (ownerTenant !== principal.tenantId) {
      return {
        statusCode: 403,
        body: createErrorEnvelope({
          code: 'TENANT_MISMATCH',
          message: 'Cross-tenant checkpoint update denied',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    const existing = this.repo.findById(principal.tenantId, cleanId, true)
    if (!existing) {
      return {
        statusCode: 404,
        body: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'Download pipe record not found',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }
    if (existing.deleted_at) {
      return {
        statusCode: 410,
        body: createErrorEnvelope({
          code: 'RESOURCE_DELETED',
          message: 'Cannot update a soft-deleted download pipe record',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    const input = parsed.data
    if (existing.version !== input.expected_version) {
      return {
        statusCode: 409,
        body: createErrorEnvelope({
          code: 'VERSION_CONFLICT',
          message: `Expected version ${input.expected_version} does not match current version ${existing.version}`,
          retryable: true,
          correlation_id: corrId,
        }),
      }
    }

    const currentPayload = JSON.parse(existing.payload_json) as F02PayloadState
    if (input.resume_offset_bytes > currentPayload.total_bytes) {
      return {
        statusCode: 400,
        body: createErrorEnvelope({
          code: 'INVALID_RESUME_OFFSET',
          message: 'resume_offset_bytes cannot exceed total_bytes',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }
    if (input.resume_offset_bytes < currentPayload.resume_offset_bytes) {
      return {
        statusCode: 400,
        body: createErrorEnvelope({
          code: 'OFFSET_REGRESSION',
          message: 'resume_offset_bytes cannot move backwards',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    const chunkPlan = buildChunkWindow(
      currentPayload.total_bytes,
      currentPayload.chunk_size_bytes,
      input.resume_offset_bytes,
      currentPayload.backpressure.effective_concurrency,
    )
    const remainingBytes = Math.max(0, currentPayload.total_bytes - input.resume_offset_bytes)
    const verifiedDigests = [...currentPayload.verified_chunk_digests]
    if (input.chunk_digest_sha256 && !verifiedDigests.includes(input.chunk_digest_sha256)) {
      verifiedDigests.push(input.chunk_digest_sha256)
    }

    const checkpointDigest = sha256Hex(
      canonicalJson({
        id: cleanId,
        resume_offset_bytes: input.resume_offset_bytes,
        chunk_digest_sha256: input.chunk_digest_sha256 ?? null,
        version: existing.version + 1,
      }),
    )

    const nextPayload: F02PayloadState = {
      ...currentPayload,
      resume_offset_bytes: input.resume_offset_bytes,
      remaining_bytes: remainingBytes,
      chunk_count: chunkPlan.chunkCount,
      completed_chunks: chunkPlan.completedChunks,
      active_window_ranges: chunkPlan.ranges,
      verified_chunk_digests: verifiedDigests,
      last_checkpoint_digest_sha256: checkpointDigest,
      actor_id: principal.actorId,
      correlation_id: corrId,
    }

    const nextStatus: PipelineStatus =
      remainingBytes === 0 ? 'COMPLETED' : input.status ?? 'PROCESSED'
    const nextPayloadJson = canonicalJson(nextPayload)
    const now = new Date().toISOString()
    const transitions = [...existing.transitions]
    const nextTransition = appendTransition(
      transitions,
      existing.status,
      nextStatus,
      nextPayloadJson,
      now,
    )

    const updated = this.repo.updateOptimistic(principal.tenantId, cleanId, input.expected_version, {
      status: nextStatus,
      payload_json: nextPayloadJson,
      audit_checksum: nextTransition.checksum,
      transitions,
      updated_at: now,
    })

    if (!updated.ok) {
      if (updated.reason === 'DELETED') {
        return {
          statusCode: 410,
          body: createErrorEnvelope({
            code: 'RESOURCE_DELETED',
            message: 'Cannot update a soft-deleted download pipe record',
            retryable: false,
            correlation_id: corrId,
          }),
        }
      }
      if (updated.reason === 'VERSION_CONFLICT') {
        return {
          statusCode: 409,
          body: createErrorEnvelope({
            code: 'VERSION_CONFLICT',
            message: 'Concurrent modification detected',
            retryable: true,
            correlation_id: corrId,
          }),
        }
      }
      return {
        statusCode: 404,
        body: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'Download pipe record not found',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    const event = createCloudEvent({
      type: F02_EVENT_TYPE,
      subject: updated.record.id,
      tenantId: principal.tenantId,
      correlationId: corrId,
      data: {
        id: updated.record.id,
        status: updated.record.status,
        version: updated.record.version,
        resume_offset_bytes: input.resume_offset_bytes,
        remaining_bytes: remainingBytes,
        checkpoint_digest_sha256: checkpointDigest,
      },
    })

    this.spans.emit({
      op: 'f02.advanceCheckpoint',
      tenant_id: principal.tenantId,
      correlation_id: corrId,
      record_id: updated.record.id,
      version: updated.record.version,
      status: 200,
    })

    return {
      statusCode: 200,
      event,
      body: {
        schema_version: SCHEMA_VERSION,
        record: updated.record,
        data: nextPayload,
        event,
        correlation_id: corrId,
      },
    }
  }

  softDelete(principal: VerifiedPrincipal, id: string, correlationId?: string): F02ServiceResponse {
    const corrId = correlationId?.trim() || randomUUID()
    const cleanId = id?.trim()
    if (!cleanId) {
      return {
        statusCode: 400,
        body: createErrorEnvelope({
          code: 'MISSING_ID',
          message: 'Record id is required',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    const ownerTenant = this.repo.findOwnerTenant(cleanId)
    if (!ownerTenant) {
      return {
        statusCode: 404,
        body: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'Download pipe record not found',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }
    if (ownerTenant !== principal.tenantId) {
      return {
        statusCode: 403,
        body: createErrorEnvelope({
          code: 'TENANT_MISMATCH',
          message: 'Cross-tenant delete denied',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    const deleted = this.repo.softDelete(principal.tenantId, cleanId)
    if (!deleted) {
      return {
        statusCode: 404,
        body: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'Download pipe record not found or already deleted',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    this.spans.emit({
      op: 'f02.softDelete',
      tenant_id: principal.tenantId,
      correlation_id: corrId,
      record_id: cleanId,
      status: 200,
    })

    return {
      statusCode: 200,
      body: {
        schema_version: SCHEMA_VERSION,
        deleted: true,
        id: cleanId,
        correlation_id: corrId,
      },
    }
  }
}
