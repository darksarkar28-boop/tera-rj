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
import type { VerifiedPrincipal } from '../../server/utils/authGuard.ts'
import {
  F07CreateRequestSchema,
  F07UpdateRequestSchema,
  type F07RetrySlot,
  type F07StreamPayload,
} from './mobile_first_pwa_stream_player_schema.ts'

export const F07_STATE_TABLE = 'tera_rj_core_f07_state_f07' as const
export const F07_EVENT_TYPE = 'com.aether.r31.mobile_first_pwa_stream_player.v1' as const

export interface F07CreateResult {
  ok: boolean
  statusCode: number
  record?: PersistedStateRecord
  payload?: F07StreamPayload
  event?: CloudEventEnvelope<Record<string, unknown>>
  replayed?: boolean
  error?: ErrorEnvelope
}

export interface F07GetResult {
  ok: boolean
  statusCode: number
  record?: PersistedStateRecord
  records?: PersistedStateRecord[]
  error?: ErrorEnvelope
}

export interface F07UpdateResult {
  ok: boolean
  statusCode: number
  record?: PersistedStateRecord
  payload?: F07StreamPayload
  event?: CloudEventEnvelope<Record<string, unknown>>
  error?: ErrorEnvelope
}

export interface F07DeleteResult {
  ok: boolean
  statusCode: number
  deleted?: boolean
  error?: ErrorEnvelope
}

export interface F07ServiceOptions {
  rateLimitCapacity?: number
  rateLimitRefillPerSec?: number
  breakerThreshold?: number
  breakerWindowMs?: number
  breakerCooldownMs?: number
}

// Deterministic exponential jitter from SHA-256 seed
export function computeDeterministicBackoffSchedule(
  idempotencyKey: string,
  targetId: string,
  maxRetries: number,
): F07RetrySlot[] {
  const seed = sha256Hex(`${idempotencyKey}|${targetId}`)
  const schedule: F07RetrySlot[] = []
  for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
    const baseDelayMs = Math.min(30_000, 100 * (2 ** (attempt - 1)))
    const stepHash = sha256Hex(`${seed}|${attempt}`)
    const sample = Number.parseInt(stepHash.slice(0, 4), 16)
    const jitterRatio = (sample % 1000) / 1000
    const jitterMs = Math.floor(baseDelayMs * 0.25 * jitterRatio)
    schedule.push({
      attempt,
      base_delay_ms: baseDelayMs,
      jitter_ms: jitterMs,
      delay_ms: baseDelayMs + jitterMs,
    })
  }
  return schedule
}

export class MobileFirstPwaStreamPlayerService {
  private readonly repo: SqliteStateRepository
  private readonly limiter: TenantTokenBucketLimiter
  private readonly breaker: TenantCircuitBreaker
  private readonly spans: OTelSpanRingBuffer

  constructor(db: DatabaseSync, options: F07ServiceOptions = {}) {
    this.repo = new SqliteStateRepository(db, F07_STATE_TABLE)
    this.limiter = new TenantTokenBucketLimiter(
      options.rateLimitCapacity ?? 60,
      options.rateLimitRefillPerSec ?? 10,
    )
    this.breaker = new TenantCircuitBreaker(
      options.breakerThreshold ?? 5,
      options.breakerWindowMs ?? 30_000,
      options.breakerCooldownMs ?? 15_000,
    )
    this.spans = new OTelSpanRingBuffer(1000)
  }

  getSpans(): Array<Record<string, unknown>> {
    return this.spans.list()
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string,
    rawBody: unknown,
    correlationId?: string,
  ): F07CreateResult {
    const corrId = correlationId || randomUUID()
    const startedAt = Date.now()

    if (!idempotencyKey || !idempotencyKey.trim()) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'MISSING_IDEMPOTENCY_KEY',
          message: 'Idempotency-Key header is required',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    const quota = this.limiter.consume(principal.tenantId)
    if (!quota.allowed) {
      return {
        ok: false,
        statusCode: 429,
        error: createErrorEnvelope({
          code: 'RATE_LIMITED',
          message: 'Tenant request rate limit exceeded',
          retryable: true,
          correlation_id: corrId,
        }),
      }
    }

    const parsed = F07CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid PWA stream player request payload',
          retryable: false,
          correlation_id: corrId,
          details: { issues: parsed.error.issues },
        }),
      }
    }

    const input = parsed.data
    const streamCheck = validateSafeUrl(input.stream_url)
    if (!streamCheck.valid) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'SSRF_BLOCKED',
          message: streamCheck.error ?? 'Unsafe stream_url rejected',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    if (input.webhook_url) {
      const webhookCheck = validateSafeUrl(input.webhook_url)
      if (!webhookCheck.valid) {
        return {
          ok: false,
          statusCode: 400,
          error: createErrorEnvelope({
            code: 'SSRF_BLOCKED',
            message: webhookCheck.error ?? 'Unsafe webhook_url rejected',
            retryable: false,
            correlation_id: corrId,
          }),
        }
      }
    }

    const requestHash = sha256Hex(canonicalJson(input))
    const existing = this.repo.findByIdempotencyKey(principal.tenantId, idempotencyKey)
    if (existing) {
      if (existing.request_hash !== requestHash) {
        return {
          ok: false,
          statusCode: 409,
          error: createErrorEnvelope({
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'Idempotency key reused with different payload',
            retryable: false,
            correlation_id: corrId,
          }),
        }
      }
      if (existing.deleted_at !== null) {
        return {
          ok: false,
          statusCode: 404,
          error: createErrorEnvelope({
            code: 'RESOURCE_DELETED',
            message: 'Resource was soft-deleted and cannot be resurrected',
            retryable: false,
            correlation_id: corrId,
          }),
        }
      }
      const existingPayload = JSON.parse(existing.payload_json) as F07StreamPayload
      this.spans.emit({
        op: 'f07.create_replay',
        tenant_id: principal.tenantId,
        record_id: existing.id,
        correlation_id: corrId,
        duration_ms: Date.now() - startedAt,
      })
      return {
        ok: true,
        statusCode: 200,
        record: existing,
        payload: existingPayload,
        replayed: true,
      }
    }

    // Isolate circuit breaker per tenant and target
    const breakerKey = `${principal.tenantId}:${input.target_id}`
    const preState = this.breaker.getState(breakerKey)
    const degraded = input.simulate_pool_degraded || preState === 'OPEN'
    if (input.simulate_pool_degraded) {
      this.breaker.recordFailure(breakerKey)
    } else if (!degraded) {
      this.breaker.recordSuccess(breakerKey)
    }
    const circuitState = this.breaker.getState(breakerKey)

    const retrySchedule = computeDeterministicBackoffSchedule(
      idempotencyKey,
      input.target_id,
      input.max_retries,
    )
    const manifestChecksum = sha256Hex(
      canonicalJson({
        stream_url: input.stream_url,
        quality_ladder: input.quality_ladder,
        offline_cache_enabled: input.offline_cache_enabled,
      }),
    )

    const payload: F07StreamPayload = {
      schema_version: SCHEMA_VERSION,
      stream_url: input.stream_url,
      target_id: input.target_id,
      quality_ladder: input.quality_ladder,
      active_quality: input.quality_ladder[0],
      offline_cache_enabled: input.offline_cache_enabled,
      ...(input.webhook_url ? { webhook_url: input.webhook_url } : {}),
      max_retries: input.max_retries,
      retry_attempt: 0,
      retry_schedule: retrySchedule,
      playback_position_sec: 0,
      pwa_manifest_checksum: manifestChecksum,
      circuit_state: circuitState,
      degraded_fallback_used: degraded,
      ...(degraded
        ? {
            fallback_code: 'OWN18_PROVIDER_UNAVAILABLE' as const,
            fallback_mode: 'offline_manifest_cache' as const,
          }
        : {}),
      actor_id: principal.actorId,
    }

    const now = new Date().toISOString()
    const payloadJson = canonicalJson(payload)
    const finalStatus: PipelineStatus = degraded ? 'DEGRADED_FALLBACK' : 'PROCESSED'
    const transitions = this.buildInitialTransitions(payloadJson, finalStatus, now)
    const finalChecksum = transitions[transitions.length - 1].checksum

    const record: PersistedStateRecord = {
      id: randomUUID(),
      tenant_id: principal.tenantId,
      idempotency_key: idempotencyKey,
      request_hash: requestHash,
      status: finalStatus,
      version: 1,
      payload_json: payloadJson,
      audit_checksum: finalChecksum,
      transitions,
      deleted_at: null,
      created_at: now,
      updated_at: now,
    }

    this.repo.insert(record)

    const event = createCloudEvent<Record<string, unknown>>({
      type: F07_EVENT_TYPE,
      subject: record.id,
      tenantId: principal.tenantId,
      correlationId: corrId,
      data: {
        id: record.id,
        status: record.status,
        version: record.version,
        target_id: payload.target_id,
        degraded_fallback_used: degraded,
        pwa_manifest_checksum: payload.pwa_manifest_checksum,
      },
    })

    this.spans.emit({
      op: degraded ? 'f07.create_degraded_fallback' : 'f07.create',
      tenant_id: principal.tenantId,
      record_id: record.id,
      target_id: payload.target_id,
      circuit_state: circuitState,
      correlation_id: corrId,
      duration_ms: Date.now() - startedAt,
    })

    if (degraded) {
      return {
        ok: true,
        statusCode: 200,
        record,
        payload,
        event,
        replayed: false,
        error: createErrorEnvelope({
          code: 'OWN18_PROVIDER_UNAVAILABLE',
          message: 'Upstream stream pool unavailable; deterministic offline fallback served',
          retryable: true,
          degraded_fallback_used: true,
          correlation_id: corrId,
          details: { target_id: input.target_id, circuit_state: circuitState },
        }),
      }
    }

    return {
      ok: true,
      statusCode: 201,
      record,
      payload,
      event,
      replayed: false,
    }
  }

  getOrList(principal: VerifiedPrincipal, id?: string): F07GetResult {
    const quota = this.limiter.consume(principal.tenantId)
    if (!quota.allowed) {
      return {
        ok: false,
        statusCode: 429,
        error: createErrorEnvelope({
          code: 'RATE_LIMITED',
          message: 'Tenant request rate limit exceeded',
          retryable: true,
        }),
      }
    }

    if (id) {
      const record = this.repo.findById(principal.tenantId, id, false)
      if (!record) {
        const owner = this.repo.findOwnerTenant(id)
        if (owner && owner !== principal.tenantId) {
          return {
            ok: false,
            statusCode: 403,
            error: createErrorEnvelope({
              code: 'TENANT_MISMATCH',
              message: 'Cross-tenant resource access denied',
              retryable: false,
            }),
          }
        }
        return {
          ok: false,
          statusCode: 404,
          error: createErrorEnvelope({
            code: 'NOT_FOUND',
            message: 'PWA stream session not found',
            retryable: false,
          }),
        }
      }
      return { ok: true, statusCode: 200, record }
    }

    const records = this.repo.listByTenant(principal.tenantId, 50)
    return { ok: true, statusCode: 200, records }
  }

  updateOptimistic(
    principal: VerifiedPrincipal,
    id: string,
    rawBody: unknown,
    correlationId?: string,
  ): F07UpdateResult {
    const corrId = correlationId || randomUUID()
    const startedAt = Date.now()

    const quota = this.limiter.consume(principal.tenantId)
    if (!quota.allowed) {
      return {
        ok: false,
        statusCode: 429,
        error: createErrorEnvelope({
          code: 'RATE_LIMITED',
          message: 'Tenant request rate limit exceeded',
          retryable: true,
          correlation_id: corrId,
        }),
      }
    }

    const parsed = F07UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid PWA stream update payload',
          retryable: false,
          correlation_id: corrId,
          details: { issues: parsed.error.issues },
        }),
      }
    }

    const existing = this.repo.findById(principal.tenantId, id, true)
    if (!existing) {
      const owner = this.repo.findOwnerTenant(id)
      if (owner && owner !== principal.tenantId) {
        return {
          ok: false,
          statusCode: 403,
          error: createErrorEnvelope({
            code: 'TENANT_MISMATCH',
            message: 'Cross-tenant resource update denied',
            retryable: false,
            correlation_id: corrId,
          }),
        }
      }
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'PWA stream session not found',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    if (existing.deleted_at !== null) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'RESOURCE_DELETED',
          message: 'Soft-deleted session cannot be updated',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    const patch = parsed.data
    if (existing.version !== patch.expected_version) {
      return {
        ok: false,
        statusCode: 409,
        error: createErrorEnvelope({
          code: 'VERSION_CONFLICT',
          message: 'Optimistic concurrency version mismatch',
          retryable: true,
          correlation_id: corrId,
          details: {
            expected_version: patch.expected_version,
            current_version: existing.version,
          },
        }),
      }
    }

    const prevPayload = JSON.parse(existing.payload_json) as F07StreamPayload
    const nextPayload: F07StreamPayload = {
      ...prevPayload,
      ...(patch.playback_position_sec !== undefined
        ? { playback_position_sec: patch.playback_position_sec }
        : {}),
      ...(patch.retry_attempt !== undefined ? { retry_attempt: patch.retry_attempt } : {}),
      updated_by: principal.actorId,
    }

    const nextStatus: PipelineStatus = patch.status ?? existing.status
    const now = new Date().toISOString()
    const payloadJson = canonicalJson(nextPayload)
    const nextChecksum = computeAuditChecksum(
      existing.audit_checksum,
      `${existing.status}->${nextStatus}`,
      payloadJson,
    )
    const nextTransitions: StateTransition[] = [
      ...existing.transitions,
      {
        from: existing.status,
        to: nextStatus,
        timestamp: now,
        previous_checksum: existing.audit_checksum,
        checksum: nextChecksum,
        reason: 'optimistic_update',
      },
    ]

    const updated = this.repo.updateOptimistic(principal.tenantId, id, patch.expected_version, {
      status: nextStatus,
      payload_json: payloadJson,
      audit_checksum: nextChecksum,
      transitions: nextTransitions,
      updated_at: now,
    })

    if (!updated.ok) {
      const code =
        updated.reason === 'VERSION_CONFLICT'
          ? 'VERSION_CONFLICT'
          : updated.reason === 'DELETED'
            ? 'RESOURCE_DELETED'
            : 'NOT_FOUND'
      const statusCode = updated.reason === 'VERSION_CONFLICT' ? 409 : 404
      return {
        ok: false,
        statusCode,
        error: createErrorEnvelope({
          code,
          message: `Optimistic update rejected (${updated.reason})`,
          retryable: updated.reason === 'VERSION_CONFLICT',
          correlation_id: corrId,
        }),
      }
    }

    const event = createCloudEvent<Record<string, unknown>>({
      type: F07_EVENT_TYPE,
      subject: updated.record.id,
      tenantId: principal.tenantId,
      correlationId: corrId,
      data: {
        id: updated.record.id,
        status: updated.record.status,
        version: updated.record.version,
        playback_position_sec: nextPayload.playback_position_sec,
        retry_attempt: nextPayload.retry_attempt,
      },
    })

    this.spans.emit({
      op: 'f07.update',
      tenant_id: principal.tenantId,
      record_id: updated.record.id,
      version: updated.record.version,
      correlation_id: corrId,
      duration_ms: Date.now() - startedAt,
    })

    return {
      ok: true,
      statusCode: 200,
      record: updated.record,
      payload: nextPayload,
      event,
    }
  }

  softDelete(
    principal: VerifiedPrincipal,
    id: string,
    correlationId?: string,
  ): F07DeleteResult {
    const corrId = correlationId || randomUUID()
    const startedAt = Date.now()

    const quota = this.limiter.consume(principal.tenantId)
    if (!quota.allowed) {
      return {
        ok: false,
        statusCode: 429,
        error: createErrorEnvelope({
          code: 'RATE_LIMITED',
          message: 'Tenant request rate limit exceeded',
          retryable: true,
          correlation_id: corrId,
        }),
      }
    }

    const existing = this.repo.findById(principal.tenantId, id, true)
    if (!existing) {
      const owner = this.repo.findOwnerTenant(id)
      if (owner && owner !== principal.tenantId) {
        return {
          ok: false,
          statusCode: 403,
          error: createErrorEnvelope({
            code: 'TENANT_MISMATCH',
            message: 'Cross-tenant resource delete denied',
            retryable: false,
            correlation_id: corrId,
          }),
        }
      }
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'PWA stream session not found',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    if (existing.deleted_at !== null) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'PWA stream session already deleted',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'PWA stream session not found',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    this.spans.emit({
      op: 'f07.soft_delete',
      tenant_id: principal.tenantId,
      record_id: id,
      correlation_id: corrId,
      duration_ms: Date.now() - startedAt,
    })

    return { ok: true, statusCode: 200, deleted: true }
  }

  private buildInitialTransitions(
    payloadJson: string,
    finalStatus: PipelineStatus,
    timestamp: string,
  ): StateTransition[] {
    const genesis = 'GENESIS'
    const c1 = computeAuditChecksum(genesis, 'NULL->RECEIVED', payloadJson)
    const c2 = computeAuditChecksum(c1, 'RECEIVED->VALIDATED', payloadJson)
    const c3 = computeAuditChecksum(c2, `VALIDATED->${finalStatus}`, payloadJson)
    return [
      { from: null, to: 'RECEIVED', timestamp, previous_checksum: genesis, checksum: c1 },
      { from: 'RECEIVED', to: 'VALIDATED', timestamp, previous_checksum: c1, checksum: c2 },
      { from: 'VALIDATED', to: finalStatus, timestamp, previous_checksum: c2, checksum: c3 },
    ]
  }
}
