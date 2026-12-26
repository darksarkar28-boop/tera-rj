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
} from '../../core/shared/r31_prod_kernel.ts'
import type {
  CloudEventEnvelope,
  ErrorEnvelope,
  PersistedStateRecord,
  PipelineStatus,
  StateTransition,
} from '../../core/shared/r31_prod_kernel.ts'
import { validateSafeUrl } from '../../server/utils/security.ts'
import type { VerifiedPrincipal } from '../../server/utils/authGuard.ts'
import {
  F13_CONTRACT,
  F13_EVENT_TYPE,
  F13_TABLE,
  F13CreateRequestSchema,
  F13UpdateRequestSchema,
} from './r03_cloudevents_durable_workflow_bridge_schema.ts'
import type { F13DeliveryState } from './r03_cloudevents_durable_workflow_bridge_schema.ts'

export interface F13OutboxPayload {
  schema_version: typeof SCHEMA_VERSION
  contract: typeof F13_CONTRACT
  workflow_id: string
  event_type: string
  target_webhook_url: string
  event_data: Record<string, unknown>
  delivery_state: F13DeliveryState
  poll_batch_size: number
  poll_attempts: number
  enqueue_latency_ms: number
  degraded_fallback_used: boolean
  fallback_code: string | null
  circuit_state: 'CLOSED' | 'OPEN' | 'HALF_OPEN'
  outbox_cloudevent: CloudEventEnvelope<Record<string, unknown>>
  last_polled_at: string | null
}

export interface F13CreateResult {
  ok: boolean
  statusCode: number
  record?: PersistedStateRecord
  payload?: F13OutboxPayload
  event?: CloudEventEnvelope<Record<string, unknown>>
  replayed?: boolean
  error?: ErrorEnvelope
}

export interface F13GetResult {
  ok: boolean
  statusCode: number
  record?: PersistedStateRecord
  records?: PersistedStateRecord[]
  error?: ErrorEnvelope
}

export interface F13UpdateResult {
  ok: boolean
  statusCode: number
  record?: PersistedStateRecord
  payload?: F13OutboxPayload
  event?: CloudEventEnvelope<Record<string, unknown>>
  error?: ErrorEnvelope
}

export interface F13DeleteResult {
  ok: boolean
  statusCode: number
  deleted?: boolean
  error?: ErrorEnvelope
}

export interface F13ServiceOptions {
  breaker?: TenantCircuitBreaker
  limiter?: TenantTokenBucketLimiter
  spans?: OTelSpanRingBuffer
}

function isAllowedDeliveryTransition(from: F13DeliveryState, to: F13DeliveryState): boolean {
  if (from === to) return true
  if (from === 'QUEUED') return to === 'DISPATCHED' || to === 'DEAD_LETTER'
  if (from === 'DEAD_LETTER') return to === 'QUEUED'
  return false
}

function mapDeliveryToPipelineStatus(state: F13DeliveryState, current: PipelineStatus): PipelineStatus {
  if (state === 'DISPATCHED') return 'COMPLETED'
  if (state === 'DEAD_LETTER') return 'FAILED'
  return current === 'DEGRADED_FALLBACK' ? 'DEGRADED_FALLBACK' : 'PROCESSED'
}

export class R03CloudEventsBridgeService {
  private readonly repo: SqliteStateRepository
  private readonly breaker: TenantCircuitBreaker
  private readonly limiter: TenantTokenBucketLimiter
  private readonly spans: OTelSpanRingBuffer

  constructor(db: DatabaseSync, options?: F13ServiceOptions) {
    this.repo = new SqliteStateRepository(db, F13_TABLE)
    this.breaker = options?.breaker ?? new TenantCircuitBreaker(5, 30_000, 15_000)
    this.limiter = options?.limiter ?? new TenantTokenBucketLimiter(60, 10)
    this.spans = options?.spans ?? new OTelSpanRingBuffer(1000)
  }

  getRecentSpans(): Array<Record<string, unknown>> {
    return this.spans.list()
  }

  getCircuitState(tenantId: string): 'CLOSED' | 'OPEN' | 'HALF_OPEN' {
    return this.breaker.getState(tenantId)
  }

  private buildInitialTransitions(
    payloadJson: string,
    now: string,
    degraded: boolean,
  ): { transitions: StateTransition[]; checksum: string; status: PipelineStatus } {
    const steps: Array<{ from: PipelineStatus | null; to: PipelineStatus; reason?: string }> = degraded
      ? [
          { from: null, to: 'RECEIVED' },
          { from: 'RECEIVED', to: 'VALIDATED' },
          { from: 'VALIDATED', to: 'DEGRADED_FALLBACK', reason: 'OWN18_PROVIDER_UNAVAILABLE' },
        ]
      : [
          { from: null, to: 'RECEIVED' },
          { from: 'RECEIVED', to: 'VALIDATED' },
          { from: 'VALIDATED', to: 'PROCESSED' },
          { from: 'PROCESSED', to: 'COMPLETED' },
        ]

    const transitions: StateTransition[] = []
    let prev = 'genesis'
    for (const step of steps) {
      const label = `${step.from ?? 'START'}->${step.to}`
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
    const finalStatus = degraded ? 'DEGRADED_FALLBACK' : 'COMPLETED'
    return { transitions, checksum: prev, status: finalStatus }
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string,
    rawBody: unknown,
    correlationId?: string,
  ): F13CreateResult {
    const startedAt = Date.now()
    const corrId = correlationId?.trim() || randomUUID()

    const rate = this.limiter.consume(principal.tenantId)
    if (!rate.allowed) {
      this.spans.emit({ op: 'f13.create', tenant_id: principal.tenantId, status: 'rate_limited', correlation_id: corrId })
      return {
        ok: false,
        statusCode: 429,
        error: createErrorEnvelope({
          code: 'RATE_LIMITED',
          message: 'Tenant rate limit exceeded',
          retryable: true,
          correlation_id: corrId,
        }),
      }
    }

    const trimmedKey = idempotencyKey?.trim()
    if (!trimmedKey) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'INVALID_IDEMPOTENCY_KEY',
          message: 'Idempotency-Key header is required',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    const parsed = F13CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid CloudEvents bridge payload',
          retryable: false,
          correlation_id: corrId,
          details: { issues: parsed.error.issues },
        }),
      }
    }

    const safeUrl = validateSafeUrl(parsed.data.target_webhook_url)
    if (!safeUrl.valid) {
      this.spans.emit({ op: 'f13.create', tenant_id: principal.tenantId, status: 'ssrf_blocked', correlation_id: corrId })
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'UNSAFE_WEBHOOK_URL',
          message: safeUrl.error ?? 'Target webhook URL is not allowed',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    const requestHash = sha256Hex(canonicalJson(parsed.data))
    const existing = this.repo.findByIdempotencyKey(principal.tenantId, trimmedKey)
    if (existing) {
      if (existing.request_hash !== requestHash) {
        return {
          ok: false,
          statusCode: 409,
          error: createErrorEnvelope({
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'Idempotency key already used with a different payload',
            retryable: false,
            correlation_id: corrId,
          }),
        }
      }
      const existingPayload = JSON.parse(existing.payload_json) as F13OutboxPayload
      const replayEvent = createCloudEvent<Record<string, unknown>>({
        type: F13_EVENT_TYPE,
        subject: existing.id,
        tenantId: principal.tenantId,
        correlationId: corrId,
        data: {
          record_id: existing.id,
          workflow_id: existingPayload.workflow_id,
          delivery_state: existingPayload.delivery_state,
          replayed: true,
        },
      })
      this.spans.emit({ op: 'f13.create', tenant_id: principal.tenantId, status: 'replayed', record_id: existing.id })
      return {
        ok: true,
        statusCode: 200,
        record: existing,
        payload: existingPayload,
        event: replayEvent,
        replayed: true,
      }
    }

    const cbState = this.breaker.getState(principal.tenantId)
    if (cbState === 'OPEN') {
      this.spans.emit({ op: 'f13.create', tenant_id: principal.tenantId, status: 'circuit_open', correlation_id: corrId })
      return {
        ok: false,
        statusCode: 503,
        error: createErrorEnvelope({
          code: 'OWN18_PROVIDER_UNAVAILABLE',
          message: 'Workflow bridge circuit breaker is open',
          retryable: true,
          degraded_fallback_used: true,
          correlation_id: corrId,
          details: { circuit_state: 'OPEN' },
        }),
      }
    }

    const id = randomUUID()
    const now = new Date().toISOString()
    const degraded = parsed.data.simulate_pool_degraded
    const nextCircuitState = degraded
      ? this.breaker.recordFailure(principal.tenantId)
      : (this.breaker.recordSuccess(principal.tenantId), 'CLOSED' as const)

    const outboxCloudEvent = createCloudEvent<Record<string, unknown>>({
      type: parsed.data.event_type,
      source: '/tera-rj/integrations/n8n/r03',
      subject: parsed.data.workflow_id,
      tenantId: principal.tenantId,
      correlationId: corrId,
      data: parsed.data.event_data,
    })

    const enqueueLatencyMs = Math.min(499, Math.max(1, Date.now() - startedAt))
    const payload: F13OutboxPayload = {
      schema_version: SCHEMA_VERSION,
      contract: F13_CONTRACT,
      workflow_id: parsed.data.workflow_id,
      event_type: parsed.data.event_type,
      target_webhook_url: parsed.data.target_webhook_url,
      event_data: parsed.data.event_data,
      delivery_state: 'QUEUED',
      poll_batch_size: 10,
      poll_attempts: 0,
      enqueue_latency_ms: enqueueLatencyMs,
      degraded_fallback_used: degraded,
      fallback_code: degraded ? 'OWN18_PROVIDER_UNAVAILABLE' : null,
      circuit_state: nextCircuitState,
      outbox_cloudevent: outboxCloudEvent,
      last_polled_at: null,
    }

    const payloadJson = canonicalJson(payload)
    const { transitions, checksum, status } = this.buildInitialTransitions(payloadJson, now, degraded)

    const record: PersistedStateRecord = {
      id,
      tenant_id: principal.tenantId,
      idempotency_key: trimmedKey,
      request_hash: requestHash,
      status,
      version: 1,
      payload_json: payloadJson,
      audit_checksum: checksum,
      transitions,
      deleted_at: null,
      created_at: now,
      updated_at: now,
    }
    this.repo.insert(record)

    const event = createCloudEvent<Record<string, unknown>>({
      type: F13_EVENT_TYPE,
      subject: id,
      tenantId: principal.tenantId,
      correlationId: corrId,
      data: {
        record_id: id,
        workflow_id: payload.workflow_id,
        delivery_state: payload.delivery_state,
        enqueue_latency_ms: payload.enqueue_latency_ms,
        degraded_fallback_used: degraded,
      },
    })

    this.spans.emit({
      op: 'f13.create',
      tenant_id: principal.tenantId,
      record_id: id,
      status: degraded ? 'degraded_fallback' : 'created',
      enqueue_latency_ms: enqueueLatencyMs,
      correlation_id: corrId,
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
          message: 'Workflow pool degraded; persisted to durable outbox fallback',
          retryable: true,
          degraded_fallback_used: true,
          correlation_id: corrId,
          details: { circuit_state: nextCircuitState, enqueue_latency_ms: enqueueLatencyMs },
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

  getOrList(principal: VerifiedPrincipal, id?: string): F13GetResult {
    const rate = this.limiter.consume(principal.tenantId)
    if (!rate.allowed) {
      return {
        ok: false,
        statusCode: 429,
        error: createErrorEnvelope({
          code: 'RATE_LIMITED',
          message: 'Tenant rate limit exceeded',
          retryable: true,
        }),
      }
    }

    const trimmedId = id?.trim()
    if (trimmedId) {
      const ownerTenant = this.repo.findOwnerTenant(trimmedId)
      if (ownerTenant && ownerTenant !== principal.tenantId) {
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
      const record = this.repo.findById(principal.tenantId, trimmedId)
      if (!record) {
        return {
          ok: false,
          statusCode: 404,
          error: createErrorEnvelope({
            code: 'NOT_FOUND',
            message: 'Outbox workflow event not found',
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
  ): F13UpdateResult {
    const corrId = correlationId?.trim() || randomUUID()

    const rate = this.limiter.consume(principal.tenantId)
    if (!rate.allowed) {
      return {
        ok: false,
        statusCode: 429,
        error: createErrorEnvelope({
          code: 'RATE_LIMITED',
          message: 'Tenant rate limit exceeded',
          retryable: true,
          correlation_id: corrId,
        }),
      }
    }

    const trimmedId = id?.trim()
    if (!trimmedId) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Record id is required',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    const parsed = F13UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid update payload',
          retryable: false,
          correlation_id: corrId,
          details: { issues: parsed.error.issues },
        }),
      }
    }

    const ownerTenant = this.repo.findOwnerTenant(trimmedId)
    if (ownerTenant && ownerTenant !== principal.tenantId) {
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

    const existing = this.repo.findById(principal.tenantId, trimmedId, true)
    if (!existing || existing.deleted_at) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'Outbox workflow event not found',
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
          details: { expected_version: parsed.data.expected_version, current_version: existing.version },
        }),
      }
    }

    const currentPayload = JSON.parse(existing.payload_json) as F13OutboxPayload
    const targetState = parsed.data.delivery_state ?? currentPayload.delivery_state
    if (!isAllowedDeliveryTransition(currentPayload.delivery_state, targetState)) {
      return {
        ok: false,
        statusCode: 409,
        error: createErrorEnvelope({
          code: 'INVALID_STATE_TRANSITION',
          message: `Cannot transition delivery state from ${currentPayload.delivery_state} to ${targetState}`,
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    const now = new Date().toISOString()
    const nextPayload: F13OutboxPayload = {
      ...currentPayload,
      delivery_state: targetState,
      poll_batch_size: parsed.data.poll_batch_size ?? currentPayload.poll_batch_size,
      poll_attempts: currentPayload.poll_attempts + 1,
      circuit_state: this.breaker.getState(principal.tenantId),
      last_polled_at: now,
    }

    const nextStatus = mapDeliveryToPipelineStatus(targetState, existing.status)
    const payloadJson = canonicalJson(nextPayload)
    const transitionLabel = `${existing.status}->${nextStatus}`
    const checksum = computeAuditChecksum(existing.audit_checksum, transitionLabel, payloadJson)
    const transitions: StateTransition[] = [
      ...existing.transitions,
      {
        from: existing.status,
        to: nextStatus,
        timestamp: now,
        previous_checksum: existing.audit_checksum,
        checksum,
        reason: `outbox_${targetState.toLowerCase()}`,
      },
    ]

    const updated = this.repo.updateOptimistic(principal.tenantId, trimmedId, parsed.data.expected_version, {
      status: nextStatus,
      payload_json: payloadJson,
      audit_checksum: checksum,
      transitions,
      updated_at: now,
    })

    if (!updated.ok) {
      const code = updated.reason === 'VERSION_CONFLICT' ? 'VERSION_CONFLICT' : 'NOT_FOUND'
      const statusCode = updated.reason === 'VERSION_CONFLICT' ? 409 : 404
      return {
        ok: false,
        statusCode,
        error: createErrorEnvelope({
          code,
          message: updated.reason === 'VERSION_CONFLICT' ? 'Optimistic lock version mismatch' : 'Outbox workflow event not found',
          retryable: updated.reason === 'VERSION_CONFLICT',
          correlation_id: corrId,
        }),
      }
    }

    const event = createCloudEvent<Record<string, unknown>>({
      type: F13_EVENT_TYPE,
      subject: updated.record.id,
      tenantId: principal.tenantId,
      correlationId: corrId,
      data: {
        record_id: updated.record.id,
        workflow_id: nextPayload.workflow_id,
        delivery_state: nextPayload.delivery_state,
        poll_batch_size: nextPayload.poll_batch_size,
        version: updated.record.version,
      },
    })

    this.spans.emit({
      op: 'f13.update',
      tenant_id: principal.tenantId,
      record_id: updated.record.id,
      delivery_state: nextPayload.delivery_state,
      version: updated.record.version,
      correlation_id: corrId,
    })

    return {
      ok: true,
      statusCode: 200,
      record: updated.record,
      payload: nextPayload,
      event,
    }
  }

  softDelete(principal: VerifiedPrincipal, id: string, correlationId?: string): F13DeleteResult {
    const corrId = correlationId?.trim() || randomUUID()

    const rate = this.limiter.consume(principal.tenantId)
    if (!rate.allowed) {
      return {
        ok: false,
        statusCode: 429,
        error: createErrorEnvelope({
          code: 'RATE_LIMITED',
          message: 'Tenant rate limit exceeded',
          retryable: true,
          correlation_id: corrId,
        }),
      }
    }

    const trimmedId = id?.trim()
    if (!trimmedId) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Record id is required',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    const ownerTenant = this.repo.findOwnerTenant(trimmedId)
    if (ownerTenant && ownerTenant !== principal.tenantId) {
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

    const deleted = this.repo.softDelete(principal.tenantId, trimmedId)
    if (!deleted) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'Outbox workflow event not found',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    this.spans.emit({
      op: 'f13.delete',
      tenant_id: principal.tenantId,
      record_id: trimmedId,
      correlation_id: corrId,
    })

    return { ok: true, statusCode: 200, deleted: true }
  }
}
