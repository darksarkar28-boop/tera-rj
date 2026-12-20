import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  SCHEMA_VERSION,
  canonicalJson,
  sha256Hex,
  computeAuditChecksum,
  createErrorEnvelope,
  createCloudEvent,
  SqliteStateRepository,
  TenantCircuitBreaker,
  TenantTokenBucketLimiter,
  OTelSpanRingBuffer,
  type PersistedStateRecord,
  type StateTransition,
  type CloudEventEnvelope,
  type ErrorEnvelope,
  type PipelineStatus,
} from '../shared/r31_prod_kernel.ts'
import { validateSafeUrl } from '../../server/utils/security.ts'
import {
  F03_EVENT_TYPE,
  F03_STATE_TABLE,
  F03CreateRequestSchema,
  F03DeltaUpdateSchema,
  type F03SubtitleTrack,
} from './edge_media_transcoding_subtitle_mux_schema.ts'

export interface F03RequestContext {
  tenantId: string
  actorId: string
  idempotencyKey?: string
  correlationId?: string
}

export interface F03MuxDeltaEntry {
  lamport_clock: number
  vector_clock: Record<string, number>
  subtitle_count: number
  delta_hash: string
  applied_at: string
}

export interface F03MuxStatePayload {
  schema_version: typeof SCHEMA_VERSION
  media_url: string
  target_codec: 'h264' | 'hevc' | 'av1' | 'vp9'
  mux_profile: string
  subtitles: F03SubtitleTrack[]
  lamport_clock: number
  vector_clock: Record<string, number>
  delta_log: F03MuxDeltaEntry[]
  snapshot_checksum: string | null
  compacted_at: string | null
  compaction_count: number
  degraded_fallback_used: boolean
  fallback_code: string | null
}

export interface F03RecordView {
  id: string
  tenant_id: string
  idempotency_key: string
  status: PipelineStatus
  version: number
  audit_checksum: string
  transitions: StateTransition[]
  payload: F03MuxStatePayload
  created_at: string
  updated_at: string
}

export interface F03ServiceSuccess<T = Record<string, unknown>> {
  ok: true
  statusCode: 200 | 201
  data: T
  event?: CloudEventEnvelope<Record<string, unknown>>
  correlationId: string
}

export interface F03ServiceFailure {
  ok: false
  statusCode: 400 | 403 | 404 | 409 | 429
  error: ErrorEnvelope
  correlationId: string
}

export type F03ServiceResult<T = Record<string, unknown>> = F03ServiceSuccess<T> | F03ServiceFailure

export interface EdgeTranscodingMuxOptions {
  rateLimitCapacity?: number
  rateLimitRefillPerSec?: number
  circuitThreshold?: number
  circuitWindowMs?: number
  circuitCooldownMs?: number
  maxDeltaBeforeCompaction?: number
}

const FALLBACK_CODE = 'OWN18_PROVIDER_UNAVAILABLE'

function normalizeVectorClock(clock: Record<string, number>): Record<string, number> {
  const sorted: Record<string, number> = {}
  for (const key of Object.keys(clock).sort((a, b) => a.localeCompare(b))) {
    sorted[key] = Math.max(0, Math.floor(clock[key] ?? 0))
  }
  return sorted
}

function mergeVectorClocks(
  base: Record<string, number>,
  incoming: Record<string, number>,
  tenantId: string,
  nextLamport: number,
): Record<string, number> {
  const merged: Record<string, number> = { ...base }
  for (const [replica, tick] of Object.entries(incoming)) {
    merged[replica] = Math.max(merged[replica] ?? 0, tick)
  }
  merged[tenantId] = Math.max(merged[tenantId] ?? 0, nextLamport)
  return normalizeVectorClock(merged)
}

function mergeSubtitles(
  current: F03SubtitleTrack[],
  patch: F03SubtitleTrack[],
): F03SubtitleTrack[] {
  const byLang = new Map<string, F03SubtitleTrack>()
  for (const track of current) {
    byLang.set(track.lang.toLowerCase(), track)
  }
  for (const track of patch) {
    byLang.set(track.lang.toLowerCase(), track)
  }
  return [...byLang.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(0, 16)
    .map(([, track]) => track)
}

function validateTrackUrls(
  tracks: F03SubtitleTrack[],
): { valid: true } | { valid: false; error: string } {
  for (const track of tracks) {
    const check = validateSafeUrl(track.track_url)
    if (!check.valid) {
      return { valid: false, error: `Invalid subtitle track_url (${track.lang}): ${check.error ?? 'blocked'}` }
    }
  }
  return { valid: true }
}

function toRecordView(record: PersistedStateRecord): F03RecordView {
  return {
    id: record.id,
    tenant_id: record.tenant_id,
    idempotency_key: record.idempotency_key,
    status: record.status,
    version: record.version,
    audit_checksum: record.audit_checksum,
    transitions: record.transitions,
    payload: JSON.parse(record.payload_json) as F03MuxStatePayload,
    created_at: record.created_at,
    updated_at: record.updated_at,
  }
}

export class EdgeTranscodingMuxService {
  private readonly repo: SqliteStateRepository
  private readonly circuitBreaker: TenantCircuitBreaker
  private readonly rateLimiter: TenantTokenBucketLimiter
  private readonly spans: OTelSpanRingBuffer
  private readonly maxDeltaBeforeCompaction: number

  constructor(db: DatabaseSync, options: EdgeTranscodingMuxOptions = {}) {
    this.repo = new SqliteStateRepository(db, F03_STATE_TABLE)
    this.circuitBreaker = new TenantCircuitBreaker(
      options.circuitThreshold ?? 5,
      options.circuitWindowMs ?? 30_000,
      options.circuitCooldownMs ?? 15_000,
    )
    this.rateLimiter = new TenantTokenBucketLimiter(
      options.rateLimitCapacity ?? 60,
      options.rateLimitRefillPerSec ?? 10,
    )
    this.spans = new OTelSpanRingBuffer(1000)
    this.maxDeltaBeforeCompaction = options.maxDeltaBeforeCompaction ?? 16
  }

  private checkRateLimit(tenantId: string, correlationId: string, op: string): F03ServiceFailure | null {
    const rl = this.rateLimiter.consume(tenantId)
    if (!rl.allowed) {
      this.spans.emit({ op, tenant_id: tenantId, correlation_id: correlationId, outcome: 'rate_limited' })
      return {
        ok: false,
        statusCode: 429,
        correlationId,
        error: createErrorEnvelope({
          code: 'RATE_LIMIT_EXCEEDED',
          message: 'Per-tenant rate limit exceeded',
          retryable: true,
          correlation_id: correlationId,
          details: { remaining: rl.remaining },
        }),
      }
    }
    return null
  }

  createOrReplay(
    ctx: F03RequestContext,
    rawBody: unknown,
  ): F03ServiceResult<{ record: F03RecordView; replayed: boolean; degraded_fallback_used: boolean; fallback_code: string | null }> {
    const correlationId = ctx.correlationId || randomUUID()
    const startedAt = Date.now()
    const rlErr = this.checkRateLimit(ctx.tenantId, correlationId, 'f03.create')
    if (rlErr) return rlErr

    const parsed = F03CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        correlationId,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid edge transcoding request payload',
          retryable: false,
          correlation_id: correlationId,
          details: { issues: parsed.error.issues },
        }),
      }
    }

    const input = parsed.data
    const mediaCheck = validateSafeUrl(input.media_url)
    if (!mediaCheck.valid) {
      return {
        ok: false,
        statusCode: 400,
        correlationId,
        error: createErrorEnvelope({
          code: 'SSRF_URL_REJECTED',
          message: mediaCheck.error ?? 'Unsafe media_url rejected',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const trackCheck = validateTrackUrls(input.subtitles)
    if (!trackCheck.valid) {
      return {
        ok: false,
        statusCode: 400,
        correlationId,
        error: createErrorEnvelope({
          code: 'SSRF_URL_REJECTED',
          message: trackCheck.error,
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const requestHash = sha256Hex(canonicalJson(input))
    const idempotencyKey = ctx.idempotencyKey?.trim() || sha256Hex(`${ctx.tenantId}|${requestHash}`)
    const existing = this.repo.findByIdempotencyKey(ctx.tenantId, idempotencyKey)

    if (existing) {
      if (existing.request_hash !== requestHash) {
        return {
          ok: false,
          statusCode: 409,
          correlationId,
          error: createErrorEnvelope({
            code: 'IDEMPOTENCY_KEY_CONFLICT',
            message: 'Idempotency key reused with different payload',
            retryable: false,
            correlation_id: correlationId,
          }),
        }
      }
      if (existing.deleted_at !== null) {
        return {
          ok: false,
          statusCode: 409,
          correlationId,
          error: createErrorEnvelope({
            code: 'RECORD_DELETED',
            message: 'Deleted record cannot be resurrected',
            retryable: false,
            correlation_id: correlationId,
          }),
        }
      }
      const view = toRecordView(existing)
      this.spans.emit({
        op: 'f03.create',
        tenant_id: ctx.tenantId,
        correlation_id: correlationId,
        record_id: view.id,
        replayed: true,
        duration_ms: Date.now() - startedAt,
      })
      return {
        ok: true,
        statusCode: 200,
        correlationId,
        data: {
          record: view,
          replayed: true,
          degraded_fallback_used: view.payload.degraded_fallback_used,
          fallback_code: view.payload.fallback_code,
        },
        event: createCloudEvent({
          type: F03_EVENT_TYPE,
          subject: view.id,
          tenantId: ctx.tenantId,
          correlationId,
          data: { action: 'replayed', id: view.id, version: view.version, status: view.status },
        }),
      }
    }

    // Circuit breaker and deterministic fallback
    const circuitState = this.circuitBreaker.getState(ctx.tenantId)
    let degraded = circuitState === 'OPEN'
    if (input.simulate_pool_degraded) {
      this.circuitBreaker.recordFailure(ctx.tenantId)
      degraded = true
    } else if (!degraded) {
      this.circuitBreaker.recordSuccess(ctx.tenantId)
    }

    const now = new Date().toISOString()
    const id = randomUUID()
    const initialLamport = Math.max(1, input.lamport_clock)
    const initialVector = mergeVectorClocks({}, input.vector_clock, ctx.tenantId, initialLamport)
    const normalizedSubtitles = mergeSubtitles([], input.subtitles)

    const payload: F03MuxStatePayload = {
      schema_version: SCHEMA_VERSION,
      media_url: input.media_url,
      target_codec: degraded ? 'h264' : input.target_codec,
      mux_profile: degraded ? 'deterministic-passthrough-h264-fallback' : `edge-mux-${input.target_codec}`,
      subtitles: normalizedSubtitles,
      lamport_clock: initialLamport,
      vector_clock: initialVector,
      delta_log: [],
      snapshot_checksum: null,
      compacted_at: null,
      compaction_count: 0,
      degraded_fallback_used: degraded,
      fallback_code: degraded ? FALLBACK_CODE : null,
    }

    const payloadJson = canonicalJson(payload)
    const transitions: StateTransition[] = []
    let prevChecksum = 'GENESIS'
    const steps: Array<{ from: PipelineStatus | null; to: PipelineStatus; reason?: string }> = degraded
      ? [
          { from: null, to: 'RECEIVED' },
          { from: 'RECEIVED', to: 'VALIDATED' },
          { from: 'VALIDATED', to: 'DEGRADED_FALLBACK', reason: FALLBACK_CODE },
        ]
      : [
          { from: null, to: 'RECEIVED' },
          { from: 'RECEIVED', to: 'VALIDATED' },
          { from: 'VALIDATED', to: 'PROCESSED' },
          { from: 'PROCESSED', to: 'COMPLETED' },
        ]

    for (const step of steps) {
      const nextChecksum = computeAuditChecksum(prevChecksum, `${step.from ?? 'NONE'}->${step.to}`, payloadJson)
      transitions.push({
        from: step.from,
        to: step.to,
        timestamp: now,
        previous_checksum: prevChecksum,
        checksum: nextChecksum,
        ...(step.reason ? { reason: step.reason } : {}),
      })
      prevChecksum = nextChecksum
    }

    const finalStatus: PipelineStatus = degraded ? 'DEGRADED_FALLBACK' : 'COMPLETED'
    const record: PersistedStateRecord = {
      id,
      tenant_id: ctx.tenantId,
      idempotency_key: idempotencyKey,
      request_hash: requestHash,
      status: finalStatus,
      version: 1,
      payload_json: payloadJson,
      audit_checksum: prevChecksum,
      transitions,
      deleted_at: null,
      created_at: now,
      updated_at: now,
    }

    this.repo.insert(record)
    const view = toRecordView(record)
    this.spans.emit({
      op: 'f03.create',
      tenant_id: ctx.tenantId,
      correlation_id: correlationId,
      record_id: id,
      degraded,
      duration_ms: Date.now() - startedAt,
    })

    return {
      ok: true,
      statusCode: 201,
      correlationId,
      data: {
        record: view,
        replayed: false,
        degraded_fallback_used: degraded,
        fallback_code: payload.fallback_code,
      },
      event: createCloudEvent({
        type: F03_EVENT_TYPE,
        subject: id,
        tenantId: ctx.tenantId,
        correlationId,
        data: {
          action: 'created',
          id,
          version: 1,
          status: finalStatus,
          degraded_fallback_used: degraded,
          fallback_code: payload.fallback_code,
        },
      }),
    }
  }

  getOrList(
    ctx: F03RequestContext,
    options: { id?: string; limit?: number } = {},
  ): F03ServiceResult<{ record?: F03RecordView; items?: F03RecordView[]; count?: number }> {
    const correlationId = ctx.correlationId || randomUUID()
    const rlErr = this.checkRateLimit(ctx.tenantId, correlationId, 'f03.read')
    if (rlErr) return rlErr

    if (options.id) {
      const found = this.repo.findById(ctx.tenantId, options.id, false)
      if (!found) {
        const owner = this.repo.findOwnerTenant(options.id)
        if (owner && owner !== ctx.tenantId) {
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
        return {
          ok: false,
          statusCode: 404,
          correlationId,
          error: createErrorEnvelope({
            code: 'NOT_FOUND',
            message: 'Transcoding mux record not found',
            retryable: false,
            correlation_id: correlationId,
          }),
        }
      }
      this.spans.emit({ op: 'f03.get', tenant_id: ctx.tenantId, correlation_id: correlationId, record_id: found.id })
      return {
        ok: true,
        statusCode: 200,
        correlationId,
        data: { record: toRecordView(found) },
      }
    }

    const limit = Math.max(1, Math.min(100, options.limit ?? 50))
    const items = this.repo.listByTenant(ctx.tenantId, limit).map(toRecordView)
    this.spans.emit({ op: 'f03.list', tenant_id: ctx.tenantId, correlation_id: correlationId, count: items.length })
    return {
      ok: true,
      statusCode: 200,
      correlationId,
      data: { items, count: items.length },
    }
  }

  applyDeltaUpdate(
    ctx: F03RequestContext,
    id: string,
    rawBody: unknown,
  ): F03ServiceResult<{ record: F03RecordView; compacted: boolean }> {
    const correlationId = ctx.correlationId || randomUUID()
    const rlErr = this.checkRateLimit(ctx.tenantId, correlationId, 'f03.patch')
    if (rlErr) return rlErr

    const parsed = F03DeltaUpdateSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        correlationId,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid delta update payload',
          retryable: false,
          correlation_id: correlationId,
          details: { issues: parsed.error.issues },
        }),
      }
    }

    const delta = parsed.data
    if (delta.subtitle_patch) {
      const trackCheck = validateTrackUrls(delta.subtitle_patch)
      if (!trackCheck.valid) {
        return {
          ok: false,
          statusCode: 400,
          correlationId,
          error: createErrorEnvelope({
            code: 'SSRF_URL_REJECTED',
            message: trackCheck.error,
            retryable: false,
            correlation_id: correlationId,
          }),
        }
      }
    }

    const existing = this.repo.findById(ctx.tenantId, id, true)
    if (!existing) {
      const owner = this.repo.findOwnerTenant(id)
      if (owner && owner !== ctx.tenantId) {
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
      return {
        ok: false,
        statusCode: 404,
        correlationId,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'Transcoding mux record not found',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    if (existing.deleted_at !== null) {
      return {
        ok: false,
        statusCode: 409,
        correlationId,
        error: createErrorEnvelope({
          code: 'RECORD_DELETED',
          message: 'Deleted record cannot be updated or resurrected',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    if (existing.version !== delta.expected_version) {
      return {
        ok: false,
        statusCode: 409,
        correlationId,
        error: createErrorEnvelope({
          code: 'VERSION_CONFLICT',
          message: 'Optimistic concurrency version mismatch',
          retryable: true,
          correlation_id: correlationId,
          details: { expected_version: delta.expected_version, actual_version: existing.version },
        }),
      }
    }

    // Conflict-free Lamport and vector-clock reconciliation
    const current = JSON.parse(existing.payload_json) as F03MuxStatePayload
    const now = new Date().toISOString()
    const nextLamport = Math.max(current.lamport_clock, delta.lamport_clock) + 1
    const nextVector = mergeVectorClocks(current.vector_clock, delta.vector_clock, ctx.tenantId, nextLamport)
    const nextSubtitles = delta.subtitle_patch
      ? mergeSubtitles(current.subtitles, delta.subtitle_patch)
      : current.subtitles

    const deltaEntry: F03MuxDeltaEntry = {
      lamport_clock: nextLamport,
      vector_clock: nextVector,
      subtitle_count: nextSubtitles.length,
      delta_hash: sha256Hex(canonicalJson(delta)),
      applied_at: now,
    }

    let nextDeltaLog = [...current.delta_log, deltaEntry]
    let snapshotChecksum = current.snapshot_checksum
    let compactedAt = current.compacted_at
    let compactionCount = current.compaction_count
    const shouldCompact = delta.compact_snapshot || nextDeltaLog.length >= this.maxDeltaBeforeCompaction

    if (shouldCompact) {
      snapshotChecksum = sha256Hex(
        canonicalJson({
          media_url: current.media_url,
          target_codec: current.target_codec,
          subtitles: nextSubtitles,
          lamport_clock: nextLamport,
          vector_clock: nextVector,
        }),
      )
      nextDeltaLog = []
      compactedAt = now
      compactionCount += 1
    }

    const nextPayload: F03MuxStatePayload = {
      ...current,
      subtitles: nextSubtitles,
      lamport_clock: nextLamport,
      vector_clock: nextVector,
      delta_log: nextDeltaLog,
      snapshot_checksum: snapshotChecksum,
      compacted_at: compactedAt,
      compaction_count: compactionCount,
    }

    const payloadJson = canonicalJson(nextPayload)
    const nextStatus: PipelineStatus = existing.status === 'DEGRADED_FALLBACK' ? 'DEGRADED_FALLBACK' : 'COMPLETED'
    const transitionChecksum = computeAuditChecksum(
      existing.audit_checksum,
      `${existing.status}->${nextStatus}:delta_v${existing.version + 1}`,
      payloadJson,
    )
    const nextTransitions: StateTransition[] = [
      ...existing.transitions,
      {
        from: existing.status,
        to: nextStatus,
        timestamp: now,
        previous_checksum: existing.audit_checksum,
        checksum: transitionChecksum,
        reason: shouldCompact ? 'DELTA_RECONCILED_COMPACTED' : 'DELTA_RECONCILED',
      },
    ]

    const updated = this.repo.updateOptimistic(ctx.tenantId, id, delta.expected_version, {
      status: nextStatus,
      payload_json: payloadJson,
      audit_checksum: transitionChecksum,
      transitions: nextTransitions,
      updated_at: now,
    })

    if (!updated.ok) {
      const code = updated.reason === 'NOT_FOUND' ? 'NOT_FOUND' : updated.reason === 'DELETED' ? 'RECORD_DELETED' : 'VERSION_CONFLICT'
      return {
        ok: false,
        statusCode: updated.reason === 'NOT_FOUND' ? 404 : 409,
        correlationId,
        error: createErrorEnvelope({
          code,
          message: `Delta update failed: ${updated.reason}`,
          retryable: updated.reason === 'VERSION_CONFLICT',
          correlation_id: correlationId,
        }),
      }
    }

    const view = toRecordView(updated.record)
    this.spans.emit({
      op: 'f03.patch',
      tenant_id: ctx.tenantId,
      correlation_id: correlationId,
      record_id: id,
      version: view.version,
      compacted: shouldCompact,
    })

    return {
      ok: true,
      statusCode: 200,
      correlationId,
      data: { record: view, compacted: shouldCompact },
      event: createCloudEvent({
        type: F03_EVENT_TYPE,
        subject: id,
        tenantId: ctx.tenantId,
        correlationId,
        data: {
          action: 'delta_reconciled',
          id,
          version: view.version,
          lamport_clock: nextLamport,
          compacted: shouldCompact,
        },
      }),
    }
  }

  softDelete(
    ctx: F03RequestContext,
    id: string,
  ): F03ServiceResult<{ id: string; deleted: true }> {
    const correlationId = ctx.correlationId || randomUUID()
    const rlErr = this.checkRateLimit(ctx.tenantId, correlationId, 'f03.delete')
    if (rlErr) return rlErr

    const existing = this.repo.findById(ctx.tenantId, id, true)
    if (!existing) {
      const owner = this.repo.findOwnerTenant(id)
      if (owner && owner !== ctx.tenantId) {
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
      return {
        ok: false,
        statusCode: 404,
        correlationId,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'Transcoding mux record not found',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    if (existing.deleted_at !== null) {
      return {
        ok: false,
        statusCode: 409,
        correlationId,
        error: createErrorEnvelope({
          code: 'ALREADY_DELETED',
          message: 'Record already soft-deleted',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const deleted = this.repo.softDelete(ctx.tenantId, id)
    if (!deleted) {
      return {
        ok: false,
        statusCode: 409,
        correlationId,
        error: createErrorEnvelope({
          code: 'ALREADY_DELETED',
          message: 'Record already soft-deleted',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    this.spans.emit({ op: 'f03.delete', tenant_id: ctx.tenantId, correlation_id: correlationId, record_id: id })
    return {
      ok: true,
      statusCode: 200,
      correlationId,
      data: { id, deleted: true },
      event: createCloudEvent({
        type: F03_EVENT_TYPE,
        subject: id,
        tenantId: ctx.tenantId,
        correlationId,
        data: { action: 'soft_deleted', id },
      }),
    }
  }

  getSpans(): Array<Record<string, unknown>> {
    return this.spans.list()
  }

  getCircuitState(tenantId: string): 'CLOSED' | 'OPEN' | 'HALF_OPEN' {
    return this.circuitBreaker.getState(tenantId)
  }
}
