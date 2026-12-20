import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { VerifiedPrincipal } from '../../server/utils/authGuard.ts'
import {
  canonicalJson,
  computeAuditChecksum,
  createCloudEvent,
  createErrorEnvelope,
  OTelSpanRingBuffer,
  SCHEMA_VERSION,
  sha256Hex,
  SqliteStateRepository,
  TenantCircuitBreaker,
  TenantTokenBucketLimiter,
  type CloudEventEnvelope,
  type ErrorEnvelope,
  type PersistedStateRecord,
  type StateTransition,
} from '../shared/r31_prod_kernel.ts'
import {
  F21_CONTRACT,
  F21_EVENT_TYPE,
  F21_STATE_TABLE,
  F21CreateRequestSchema,
  F21UpdateRequestSchema,
} from './edge_caching_streaming_latency_optimization_schema.ts'

export interface F21ServiceResult {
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

function computeLatencyMetrics(baselineP95Ms: number, optimizedP95Ms: number): {
  latency_reduction_pct: number
  sla_40pct_met: boolean
} {
  const latency_reduction_pct = Number((((baselineP95Ms - optimizedP95Ms) / baselineP95Ms) * 100).toFixed(2))
  return {
    latency_reduction_pct,
    sla_40pct_met: latency_reduction_pct >= 40,
  }
}

export class EdgeCachingPerfService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
  private readonly limiter = new TenantTokenBucketLimiter(100, 20)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F21_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F21ServiceResult {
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

    const parsed = F21CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid edge caching benchmark payload',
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
            message: 'Idempotency-Key reused with different payload',
            retryable: false,
            correlation_id: correlationId,
          }),
        }
      }
      return {
        ok: true,
        statusCode: 200,
        replayed: true,
        record: existing,
        payload: JSON.parse(existing.payload_json) as Record<string, unknown>,
        event: createCloudEvent({
          type: F21_EVENT_TYPE,
          subject: existing.id,
          tenantId: principal.tenantId,
          correlationId,
          data: { id: existing.id, replayed: true },
        }),
      }
    }

    const degraded = input.simulate_pool_degraded || this.breaker.getState(principal.tenantId) === 'OPEN'
    if (input.simulate_pool_degraded) this.breaker.recordFailure(principal.tenantId)
    else if (!degraded) this.breaker.recordSuccess(principal.tenantId)

    const { latency_reduction_pct, sla_40pct_met } = computeLatencyMetrics(
      input.baseline_p95_ms,
      input.optimized_p95_ms,
    )
    const cacheEpoch = 1
    const singleflightKeyDigest = sha256Hex(
      `${principal.tenantId}:${input.cache_namespace}:epoch:${cacheEpoch}`,
    )
    const durationMs = Number((performance.now() - started).toFixed(3))

    const payload: Record<string, unknown> = {
      schema_version: SCHEMA_VERSION,
      contract: F21_CONTRACT,
      cache_namespace: input.cache_namespace,
      singleflight_enabled: input.singleflight_enabled,
      singleflight_coalescing_key_digest: singleflightKeyDigest,
      lru_max_entries: input.lru_max_entries,
      ttl_seconds: input.ttl_seconds,
      cache_epoch: cacheEpoch,
      baseline_p95_ms: input.baseline_p95_ms,
      optimized_p95_ms: input.optimized_p95_ms,
      latency_reduction_pct,
      sla_40pct_met,
      benchmark_duration_ms: durationMs,
      degraded_fallback_used: degraded,
      fallback_code: degraded ? 'OWN18_PROVIDER_UNAVAILABLE' : null,
    }

    const id = randomUUID()
    const now = new Date().toISOString()
    const status = degraded ? 'DEGRADED_FALLBACK' : 'PROCESSED'
    const c1 = computeAuditChecksum(GENESIS, 'null->RECEIVED', canonicalJson({ id, status: 'RECEIVED' }))
    const c2 = computeAuditChecksum(
      c1,
      `RECEIVED->${status}`,
      canonicalJson({
        id,
        status,
        cache_namespace: input.cache_namespace,
        latency_reduction_pct,
        cache_epoch: cacheEpoch,
      }),
    )
    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: now, previous_checksum: GENESIS, checksum: c1 },
      {
        from: 'RECEIVED',
        to: status,
        timestamp: now,
        previous_checksum: c1,
        checksum: c2,
        reason: degraded ? 'OWN18_PROVIDER_UNAVAILABLE' : 'BENCHMARK_RECORDED',
      },
    ]

    const record: PersistedStateRecord = {
      id,
      tenant_id: principal.tenantId,
      idempotency_key: cleanKey,
      request_hash: requestHash,
      status,
      version: 1,
      payload_json: JSON.stringify(payload),
      audit_checksum: c2,
      transitions,
      deleted_at: null,
      created_at: now,
      updated_at: now,
    }
    this.repo.insert(record)
    this.spans.emit({
      name: 'f21.perf.edge_cache_benchmark',
      tenantId: principal.tenantId,
      durationMs,
      status: degraded ? 'DEGRADED' : 'OK',
      attributes: {
        cache_namespace: input.cache_namespace,
        singleflight_enabled: input.singleflight_enabled,
        latency_reduction_pct,
        sla_40pct_met,
      },
    })

    return {
      ok: true,
      statusCode: 201,
      replayed: false,
      record,
      payload,
      event: createCloudEvent({
        type: F21_EVENT_TYPE,
        subject: id,
        tenantId: principal.tenantId,
        correlationId,
        data: {
          id,
          cache_namespace: input.cache_namespace,
          latency_reduction_pct,
          sla_40pct_met,
          cache_epoch: cacheEpoch,
        },
      }),
    }
  }

  getOrList(principal: VerifiedPrincipal, id?: string, correlationId: string = randomUUID()): F21ServiceResult {
    if (!id) {
      return { ok: true, statusCode: 200, records: this.repo.listByTenant(principal.tenantId, 50) }
    }
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return {
        ok: false,
        statusCode: 403,
        error: createErrorEnvelope({
          code: 'TENANT_MISMATCH',
          message: 'Record belongs to another tenant',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    const rec = this.repo.findById(principal.tenantId, id)
    if (!rec || rec.deleted_at) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'Edge caching benchmark record not found',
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

  updateBenchmark(
    principal: VerifiedPrincipal,
    id: string,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F21ServiceResult {
    const parsed = F21UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid edge caching update payload',
          retryable: false,
          correlation_id: correlationId,
          details: { issues: parsed.error.issues },
        }),
      }
    }
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return {
        ok: false,
        statusCode: 403,
        error: createErrorEnvelope({
          code: 'TENANT_MISMATCH',
          message: 'Record belongs to another tenant',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    const current = this.repo.findById(principal.tenantId, id)
    if (!current || current.deleted_at) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'Edge caching benchmark record not found or deleted',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const prev = JSON.parse(current.payload_json) as Record<string, unknown>
    const cacheNamespace = String(prev.cache_namespace)
    const baselineP95Ms = Number(prev.baseline_p95_ms)
    const nextOptimizedP95Ms = parsed.data.optimized_p95_ms ?? Number(prev.optimized_p95_ms)
    const nextTtlSeconds = parsed.data.ttl_seconds ?? Number(prev.ttl_seconds)
    const prevEpoch = Number(prev.cache_epoch ?? 1)
    const nextEpoch = parsed.data.invalidate_cache_epoch ? prevEpoch + 1 : prevEpoch
    const nextDigest = sha256Hex(`${principal.tenantId}:${cacheNamespace}:epoch:${nextEpoch}`)
    const { latency_reduction_pct, sla_40pct_met } = computeLatencyMetrics(baselineP95Ms, nextOptimizedP95Ms)

    const nextPayload: Record<string, unknown> = {
      ...prev,
      optimized_p95_ms: nextOptimizedP95Ms,
      ttl_seconds: nextTtlSeconds,
      cache_epoch: nextEpoch,
      singleflight_coalescing_key_digest: nextDigest,
      latency_reduction_pct,
      sla_40pct_met,
    }
    const nextStatus = parsed.data.status ?? current.status
    const now = new Date().toISOString()
    const nextChecksum = computeAuditChecksum(
      current.audit_checksum,
      `${current.status}->${nextStatus}`,
      canonicalJson({
        id,
        version: current.version + 1,
        optimized_p95_ms: nextOptimizedP95Ms,
        cache_epoch: nextEpoch,
        latency_reduction_pct,
      }),
    )
    const transitions: StateTransition[] = [
      ...current.transitions,
      {
        from: current.status,
        to: nextStatus,
        timestamp: now,
        previous_checksum: current.audit_checksum,
        checksum: nextChecksum,
        reason: parsed.data.invalidate_cache_epoch ? 'CACHE_EPOCH_INVALIDATED' : 'BENCHMARK_UPDATED',
      },
    ]

    const updated = this.repo.updateOptimistic(principal.tenantId, id, parsed.data.expected_version, {
      status: nextStatus,
      payload_json: JSON.stringify(nextPayload),
      audit_checksum: nextChecksum,
      transitions,
      updated_at: now,
    })
    if (!updated.ok) {
      const code = updated.reason === 'VERSION_CONFLICT' ? 409 : 404
      return {
        ok: false,
        statusCode: code,
        error: createErrorEnvelope({
          code: updated.reason,
          message: `Update failed: ${updated.reason}`,
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    this.spans.emit({
      name: 'f21.perf.edge_cache_update',
      tenantId: principal.tenantId,
      status: 'OK',
      attributes: {
        cache_namespace: cacheNamespace,
        cache_epoch: nextEpoch,
        latency_reduction_pct,
        sla_40pct_met,
      },
    })

    return {
      ok: true,
      statusCode: 200,
      record: updated.record,
      payload: nextPayload,
      event: createCloudEvent({
        type: F21_EVENT_TYPE,
        subject: id,
        tenantId: principal.tenantId,
        correlationId,
        data: {
          id,
          version: updated.record.version,
          cache_epoch: nextEpoch,
          latency_reduction_pct,
          sla_40pct_met,
        },
      }),
    }
  }

  softDelete(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F21ServiceResult {
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return {
        ok: false,
        statusCode: 403,
        error: createErrorEnvelope({
          code: 'TENANT_MISMATCH',
          message: 'Record belongs to another tenant',
          retryable: false,
          correlation_id: correlationId,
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
          message: 'Edge caching benchmark record not found or already deleted',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
