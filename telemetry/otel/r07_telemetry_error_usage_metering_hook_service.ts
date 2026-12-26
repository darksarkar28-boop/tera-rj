import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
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
  type PipelineStatus,
  type StateTransition,
} from '../../core/shared/r31_prod_kernel.ts'
import type { VerifiedPrincipal } from '../../server/utils/authGuard.ts'
import {
  F11_CONTRACT,
  F11_EVENT_TYPE,
  F11_TABLE,
  F11CreateRequestSchema,
  F11UpdateRequestSchema,
  type F11CreateRequest,
  type F11SamplingReason,
  type F11TelemetryPayload,
} from './r07_telemetry_error_usage_metering_hook_schema.ts'

export interface F11MutationResult {
  ok: boolean
  statusCode: number
  record?: PersistedStateRecord
  payload?: F11TelemetryPayload
  event?: CloudEventEnvelope<F11TelemetryPayload>
  replayed?: boolean
  error?: ErrorEnvelope
}

export interface F11ReadResult {
  ok: boolean
  statusCode: number
  record?: PersistedStateRecord
  records?: PersistedStateRecord[]
  error?: ErrorEnvelope
}

export interface F11DeleteResult {
  ok: boolean
  statusCode: number
  deleted?: boolean
  error?: ErrorEnvelope
}

function evaluateAdaptiveSampling(
  tenantId: string,
  idempotencyKey: string,
  input: F11CreateRequest,
): { sampled: boolean; sampling_reason: F11SamplingReason } {
  if (input.error_flag) {
    return { sampled: true, sampling_reason: 'TAIL_ERROR' }
  }
  if (input.latency_ms >= 1000) {
    return { sampled: true, sampling_reason: 'TAIL_HIGH_LATENCY' }
  }
  if (input.cost_units >= 100) {
    return { sampled: true, sampling_reason: 'TAIL_COST_ANOMALY' }
  }
  if (input.base_sample_rate >= 1) {
    return { sampled: true, sampling_reason: 'HEAD_SAMPLED' }
  }
  if (input.base_sample_rate <= 0) {
    return { sampled: false, sampling_reason: 'HEAD_DROPPED' }
  }

  const digest = sha256Hex(`${tenantId}|${idempotencyKey}|${input.service_name}|${input.operation}`)
  const bucket = parseInt(digest.slice(0, 8), 16) / 0xffffffff
  return bucket < input.base_sample_rate
    ? { sampled: true, sampling_reason: 'HEAD_SAMPLED' }
    : { sampled: false, sampling_reason: 'HEAD_DROPPED' }
}

function computeInitialSloBudgetPct(input: F11CreateRequest): number {
  const errorPenalty = input.error_flag ? 15 : 0
  const latencyPenalty = input.latency_ms >= 1000 ? 10 : Math.min(5, input.latency_ms / 250)
  const costPenalty = input.cost_units >= 100 ? 5 : 0
  return Math.max(0, Math.round((100 - errorPenalty - latencyPenalty - costPenalty) * 100) / 100)
}

function buildTransitionChain(
  steps: Array<{ from: PipelineStatus | null; to: PipelineStatus; reason?: string }>,
  payloadJson: string,
  now: string,
  initialChecksum = 'GENESIS',
): { transitions: StateTransition[]; checksum: string } {
  const transitions: StateTransition[] = []
  let prev = initialChecksum
  for (const step of steps) {
    const label = `${step.from ?? 'NONE'}->${step.to}`
    const checksum = computeAuditChecksum(prev, label, payloadJson)
    transitions.push({
      from: step.from,
      to: step.to,
      timestamp: now,
      previous_checksum: prev,
      checksum,
      ...(step.reason ? { reason: step.reason } : {}),
    })
    prev = checksum
  }
  return { transitions, checksum: prev }
}

export class R07TelemetryMeteringService {
  private readonly repo: SqliteStateRepository
  private readonly circuitBreaker: TenantCircuitBreaker
  private readonly limiter: TenantTokenBucketLimiter
  private readonly spanBuffer: OTelSpanRingBuffer

  constructor(
    db: DatabaseSync,
    options: { capacity?: number; refillPerSec?: number; maxSpans?: number } = {},
  ) {
    this.repo = new SqliteStateRepository(db, F11_TABLE)
    this.circuitBreaker = new TenantCircuitBreaker(5, 30_000, 15_000)
    this.limiter = new TenantTokenBucketLimiter(options.capacity ?? 60, options.refillPerSec ?? 10)
    this.spanBuffer = new OTelSpanRingBuffer(options.maxSpans ?? 1000)
  }

  getSpans(): Array<Record<string, unknown>> {
    return this.spanBuffer.list()
  }

  getDroppedSpanCount(): number {
    return this.spanBuffer.droppedCount()
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string,
    rawBody: unknown,
    correlationId?: string,
  ): F11MutationResult {
    const corrId = correlationId?.trim() || randomUUID()

    const rate = this.limiter.consume(principal.tenantId)
    if (!rate.allowed) {
      return {
        ok: false,
        statusCode: 429,
        error: createErrorEnvelope({
          code: 'RATE_LIMITED',
          message: 'Tenant telemetry metering rate limit exceeded',
          retryable: true,
          correlation_id: corrId,
        }),
      }
    }

    const cleanKey = idempotencyKey.trim()
    if (!cleanKey) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Missing required idempotency key',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    const parsed = F11CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid telemetry metering request payload',
          retryable: false,
          correlation_id: corrId,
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
            message: 'Idempotency key reused with different payload',
            retryable: false,
            correlation_id: corrId,
          }),
        }
      }
      const replayedPayload = JSON.parse(existing.payload_json) as F11TelemetryPayload
      const event = createCloudEvent({
        type: F11_EVENT_TYPE,
        subject: existing.id,
        tenantId: principal.tenantId,
        correlationId: corrId,
        data: replayedPayload,
      })
      return {
        ok: true,
        statusCode: 200,
        record: existing,
        payload: replayedPayload,
        event,
        replayed: true,
      }
    }

    const sampling = evaluateAdaptiveSampling(principal.tenantId, cleanKey, input)
    const cbState = this.circuitBreaker.getState(principal.tenantId)
    const isDegraded = input.simulate_pool_degraded || cbState === 'OPEN'

    if (input.simulate_pool_degraded) {
      this.circuitBreaker.recordFailure(principal.tenantId)
    } else if (cbState !== 'OPEN') {
      this.circuitBreaker.recordSuccess(principal.tenantId)
    }

    const now = new Date().toISOString()
    const id = randomUUID()
    const payload: F11TelemetryPayload = {
      schema_version: SCHEMA_VERSION,
      contract: F11_CONTRACT,
      service_name: input.service_name,
      operation: input.operation,
      latency_ms: input.latency_ms,
      error_flag: input.error_flag,
      cost_units: input.cost_units,
      base_sample_rate: input.base_sample_rate,
      sampled: sampling.sampled,
      sampling_reason: sampling.sampling_reason,
      slo_budget_remaining_pct: computeInitialSloBudgetPct(input),
      degraded_fallback_used: isDegraded,
      ...(isDegraded ? { fallback_code: 'OWN18_PROVIDER_UNAVAILABLE' } : {}),
      actor_id: principal.actorId,
      correlation_id: corrId,
    }

    const payloadJson = canonicalJson(payload)
    const finalStatus: PipelineStatus = isDegraded ? 'DEGRADED_FALLBACK' : 'COMPLETED'
    const steps: Array<{ from: PipelineStatus | null; to: PipelineStatus; reason?: string }> = isDegraded
      ? [
          { from: null, to: 'RECEIVED' },
          { from: 'RECEIVED', to: 'VALIDATED' },
          { from: 'VALIDATED', to: 'DEGRADED_FALLBACK', reason: 'OWN18_PROVIDER_UNAVAILABLE' },
        ]
      : [
          { from: null, to: 'RECEIVED' },
          { from: 'RECEIVED', to: 'VALIDATED' },
          { from: 'VALIDATED', to: 'PROCESSED', reason: sampling.sampling_reason },
          { from: 'PROCESSED', to: 'COMPLETED' },
        ]

    const chain = buildTransitionChain(steps, payloadJson, now)
    const record: PersistedStateRecord = {
      id,
      tenant_id: principal.tenantId,
      idempotency_key: cleanKey,
      request_hash: requestHash,
      status: finalStatus,
      version: 1,
      payload_json: payloadJson,
      audit_checksum: chain.checksum,
      transitions: chain.transitions,
      deleted_at: null,
      created_at: now,
      updated_at: now,
    }

    this.repo.insert(record)

    if (sampling.sampled) {
      this.spanBuffer.emit({
        span_id: id,
        tenant_id: principal.tenantId,
        service_name: input.service_name,
        operation: input.operation,
        latency_ms: input.latency_ms,
        error_flag: input.error_flag,
        cost_units: input.cost_units,
        sampling_reason: sampling.sampling_reason,
        degraded_fallback_used: isDegraded,
        correlation_id: corrId,
      })
    }

    const event = createCloudEvent({
      type: F11_EVENT_TYPE,
      subject: id,
      tenantId: principal.tenantId,
      correlationId: corrId,
      data: payload,
    })

    if (isDegraded) {
      return {
        ok: true,
        statusCode: 200,
        record,
        payload,
        event,
        replayed: false,
        error: createErrorEnvelope({
          code: 'OWN18_PROVIDER_UNAVAILABLE',
          message: 'Telemetry pool degraded; deterministic fallback recorded',
          retryable: true,
          degraded_fallback_used: true,
          correlation_id: corrId,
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

  getOrList(principal: VerifiedPrincipal, id?: string): F11ReadResult {
    const corrId = randomUUID()
    const rate = this.limiter.consume(principal.tenantId)
    if (!rate.allowed) {
      return {
        ok: false,
        statusCode: 429,
        error: createErrorEnvelope({
          code: 'RATE_LIMITED',
          message: 'Tenant telemetry metering rate limit exceeded',
          retryable: true,
          correlation_id: corrId,
        }),
      }
    }

    if (!id) {
      const records = this.repo.listByTenant(principal.tenantId)
      return { ok: true, statusCode: 200, records }
    }

    const record = this.repo.findById(principal.tenantId, id, false)
    if (record) {
      return { ok: true, statusCode: 200, record }
    }

    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return {
        ok: false,
        statusCode: 403,
        error: createErrorEnvelope({
          code: 'TENANT_MISMATCH',
          message: 'Cross-tenant resource access denied',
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
        message: 'Telemetry SLO window record not found',
        retryable: false,
        correlation_id: corrId,
      }),
    }
  }

  updateOptimistic(
    principal: VerifiedPrincipal,
    id: string,
    rawBody: unknown,
    correlationId?: string,
  ): F11MutationResult {
    const corrId = correlationId?.trim() || randomUUID()
    const rate = this.limiter.consume(principal.tenantId)
    if (!rate.allowed) {
      return {
        ok: false,
        statusCode: 429,
        error: createErrorEnvelope({
          code: 'RATE_LIMITED',
          message: 'Tenant telemetry metering rate limit exceeded',
          retryable: true,
          correlation_id: corrId,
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
          message: 'Cross-tenant resource access denied',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    const parsed = F11UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid telemetry update payload',
          retryable: false,
          correlation_id: corrId,
          details: { issues: parsed.error.issues },
        }),
      }
    }

    const existing = this.repo.findById(principal.tenantId, id, true)
    if (!existing || existing.deleted_at) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'Telemetry SLO window record not found',
          retryable: false,
          correlation_id: corrId,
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
          retryable: true,
          correlation_id: corrId,
          details: { current_version: existing.version, expected_version: parsed.data.expected_version },
        }),
      }
    }

    const prevPayload = JSON.parse(existing.payload_json) as F11TelemetryPayload
    const nextPayload: F11TelemetryPayload = {
      ...prevPayload,
      slo_budget_remaining_pct:
        parsed.data.slo_budget_remaining_pct ?? prevPayload.slo_budget_remaining_pct,
      actor_id: principal.actorId,
      correlation_id: corrId,
    }
    const nextStatus: PipelineStatus = parsed.data.status ?? existing.status
    const now = new Date().toISOString()
    const nextPayloadJson = canonicalJson(nextPayload)

    const appended = buildTransitionChain(
      [{ from: existing.status, to: nextStatus, reason: 'OPTIMISTIC_UPDATE' }],
      nextPayloadJson,
      now,
      existing.audit_checksum,
    )

    const updated = this.repo.updateOptimistic(
      principal.tenantId,
      id,
      parsed.data.expected_version,
      {
        status: nextStatus,
        payload_json: nextPayloadJson,
        audit_checksum: appended.checksum,
        transitions: [...existing.transitions, ...appended.transitions],
        updated_at: now,
      },
    )

    if (!updated.ok) {
      const isConflict = updated.reason === 'VERSION_CONFLICT'
      return {
        ok: false,
        statusCode: isConflict ? 409 : 404,
        error: createErrorEnvelope({
          code: isConflict ? 'VERSION_CONFLICT' : 'NOT_FOUND',
          message: isConflict ? 'Optimistic lock version mismatch' : 'Telemetry SLO window record not found',
          retryable: isConflict,
          correlation_id: corrId,
        }),
      }
    }

    this.spanBuffer.emit({
      span_id: id,
      tenant_id: principal.tenantId,
      operation: 'slo_window.update',
      version: updated.record.version,
      slo_budget_remaining_pct: nextPayload.slo_budget_remaining_pct,
      correlation_id: corrId,
    })

    const event = createCloudEvent({
      type: F11_EVENT_TYPE,
      subject: id,
      tenantId: principal.tenantId,
      correlationId: corrId,
      data: nextPayload,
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
  ): F11DeleteResult {
    const corrId = correlationId?.trim() || randomUUID()
    const rate = this.limiter.consume(principal.tenantId)
    if (!rate.allowed) {
      return {
        ok: false,
        statusCode: 429,
        error: createErrorEnvelope({
          code: 'RATE_LIMITED',
          message: 'Tenant telemetry metering rate limit exceeded',
          retryable: true,
          correlation_id: corrId,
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
          message: 'Cross-tenant resource access denied',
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
        deleted: false,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'Telemetry SLO window record not found',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    this.spanBuffer.emit({
      span_id: id,
      tenant_id: principal.tenantId,
      operation: 'slo_window.soft_delete',
      correlation_id: corrId,
    })

    return { ok: true, statusCode: 200, deleted: true }
  }
}
