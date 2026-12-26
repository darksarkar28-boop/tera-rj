import { randomUUID, timingSafeEqual } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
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
} from '../../core/shared/r31_prod_kernel.ts'
import {
  F42CreateRequestSchema,
  F42UpdateRequestSchema,
  F42_CONTRACT,
  F42_EVENT_TYPE,
  F42_STATE_TABLE,
  type F42CreateRequest,
  type F42NatType,
  type F42RelayMode,
  type F42RelayPayload,
  type F42UpdateRequest,
} from './hybrid_webrtc_p2p_r2_overflow_relay_schema.ts'

export function verifyRelaySignalingSignature(digest: string, sigHex: string): boolean {
  if (!/^[a-f0-9]+$/i.test(digest) || !/^[a-f0-9]+$/i.test(sigHex)) return false
  if (digest.length === 0 || digest.length % 2 !== 0 || sigHex.length !== digest.length) return false
  const digestBuf = Buffer.from(digest.toLowerCase(), 'hex')
  const sigBuf = Buffer.from(sigHex.toLowerCase(), 'hex')
  if (digestBuf.length !== sigBuf.length) return false
  return timingSafeEqual(digestBuf, sigBuf)
}

export interface F42ServiceContext {
  tenantId: string
  idempotencyKey?: string
  correlationId?: string
}

export type F42Result<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; error: ErrorEnvelope }

export interface F42CreateResponse {
  contract: typeof F42_CONTRACT
  replayed: boolean
  degraded_fallback_used: boolean
  sla_failover_under_500ms: boolean
  record: PersistedStateRecord
  payload: F42RelayPayload
  event: CloudEventEnvelope<F42RelayPayload>
  correlation_id: string
}

export interface F42UpdateResponse {
  contract: typeof F42_CONTRACT
  degraded_fallback_used: boolean
  sla_failover_under_500ms: boolean
  record: PersistedStateRecord
  payload: F42RelayPayload
  event: CloudEventEnvelope<F42RelayPayload>
  correlation_id: string
}

function resolveRelayState(input: {
  relay_mode: F42RelayMode
  nat_type: F42NatType
  simulate_peer_disconnect: boolean
  failover_latency_ms: number
}): {
  effective_mode: F42RelayMode
  status: PipelineStatus
  degraded_fallback_used: boolean
  fallback_reason: string | null
  sla_failover_under_500ms: boolean
} {
  const slaUnder500 = input.failover_latency_ms < 500
  if (input.simulate_peer_disconnect) {
    return {
      effective_mode: 'r2-overflow',
      status: 'DEGRADED_FALLBACK',
      degraded_fallback_used: true,
      fallback_reason: 'peer_disconnect_simulated',
      sla_failover_under_500ms: slaUnder500,
    }
  }
  if (input.nat_type === 'symmetric' && input.relay_mode === 'p2p-direct') {
    return {
      effective_mode: 'r2-overflow',
      status: 'DEGRADED_FALLBACK',
      degraded_fallback_used: true,
      fallback_reason: 'symmetric_nat_p2p_promotion',
      sla_failover_under_500ms: slaUnder500,
    }
  }
  if (input.relay_mode === 'r2-overflow') {
    return {
      effective_mode: 'r2-overflow',
      status: 'DEGRADED_FALLBACK',
      degraded_fallback_used: true,
      fallback_reason: 'explicit_r2_overflow',
      sla_failover_under_500ms: slaUnder500,
    }
  }
  return {
    effective_mode: input.relay_mode,
    status: 'COMPLETED',
    degraded_fallback_used: false,
    fallback_reason: null,
    sla_failover_under_500ms: slaUnder500,
  }
}

export class HybridWebRtcRelayService {
  readonly repo: SqliteStateRepository
  readonly breaker: TenantCircuitBreaker
  readonly limiter: TenantTokenBucketLimiter
  readonly spans: OTelSpanRingBuffer

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F42_STATE_TABLE)
    this.breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
    this.limiter = new TenantTokenBucketLimiter(100, 20)
    this.spans = new OTelSpanRingBuffer(1000)
  }

  private guardTenant(tenantId: string, correlationId: string): F42Result<null> {
    if (!tenantId.trim()) {
      return {
        ok: false,
        status: 400,
        error: createErrorEnvelope({
          code: 'INVALID_TENANT',
          message: 'Tenant identifier is required',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    if (this.breaker.getState(tenantId) === 'OPEN') {
      return {
        ok: false,
        status: 503,
        error: createErrorEnvelope({
          code: 'CIRCUIT_BREAKER_OPEN',
          message: `Circuit breaker is OPEN for tenant ${tenantId}`,
          retryable: true,
          degraded_fallback_used: true,
          correlation_id: correlationId,
        }),
      }
    }
    const rate = this.limiter.consume(tenantId, 1)
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        error: createErrorEnvelope({
          code: 'RATE_LIMITED',
          message: `Rate limit exceeded for tenant ${tenantId}`,
          retryable: true,
          correlation_id: correlationId,
          details: { remaining: rate.remaining },
        }),
      }
    }
    return { ok: true, status: 200, data: null }
  }

  createOrReplay(rawInput: F42CreateRequest | unknown, ctx: F42ServiceContext): F42Result<F42CreateResponse> {
    const correlationId = ctx.correlationId || randomUUID()
    const guard = this.guardTenant(ctx.tenantId, correlationId)
    if (!guard.ok) return guard

    const parsed = F42CreateRequestSchema.safeParse(rawInput)
    if (!parsed.success) {
      this.spans.emit({
        name: 'r31.f42.create.validation_error',
        tenant_id: ctx.tenantId,
        correlation_id: correlationId,
        status: 'ERROR',
      })
      return {
        ok: false,
        status: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid hybrid WebRTC relay creation payload',
          retryable: false,
          correlation_id: correlationId,
          details: { issues: parsed.error.issues },
        }),
      }
    }

    const input = parsed.data
    const idempotencyKey = (ctx.idempotencyKey || randomUUID()).trim()
    const requestHash = sha256Hex(canonicalJson(input))

    try {
      const existing = this.repo.findByIdempotencyKey(ctx.tenantId, idempotencyKey)
      if (existing) {
        if (existing.request_hash !== requestHash) {
          return {
            ok: false,
            status: 409,
            error: createErrorEnvelope({
              code: 'IDEMPOTENCY_CONFLICT',
              message: 'Idempotency key was already used with a different request payload',
              retryable: false,
              correlation_id: correlationId,
            }),
          }
        }
        const existingPayload = JSON.parse(existing.payload_json) as F42RelayPayload
        const event = createCloudEvent<F42RelayPayload>({
          type: F42_EVENT_TYPE,
          subject: `relay/${existing.id}`,
          tenantId: ctx.tenantId,
          correlationId,
          data: existingPayload,
          source: '/tera-rj/p2p/hybrid-relay/f42',
        })
        this.breaker.recordSuccess(ctx.tenantId)
        this.spans.emit({
          name: 'r31.f42.create.replay',
          tenant_id: ctx.tenantId,
          correlation_id: correlationId,
          record_id: existing.id,
          relay_mode: existingPayload.relay_mode,
          degraded_fallback_used: existingPayload.degraded_fallback_used,
        })
        return {
          ok: true,
          status: 200,
          data: {
            contract: F42_CONTRACT,
            replayed: true,
            degraded_fallback_used: existingPayload.degraded_fallback_used,
            sla_failover_under_500ms: existingPayload.sla_failover_under_500ms,
            record: existing,
            payload: existingPayload,
            event,
            correlation_id: correlationId,
          },
        }
      }

      const resolved = resolveRelayState({
        relay_mode: input.relay_mode,
        nat_type: input.nat_type,
        simulate_peer_disconnect: input.simulate_peer_disconnect,
        failover_latency_ms: input.failover_latency_ms,
      })

      const payload: F42RelayPayload = {
        contract: F42_CONTRACT,
        room_id: input.room_id,
        dtls_fingerprint_sha256: input.dtls_fingerprint_sha256,
        requested_relay_mode: input.relay_mode,
        relay_mode: resolved.effective_mode,
        failover_latency_ms: input.failover_latency_ms,
        sla_failover_under_500ms: resolved.sla_failover_under_500ms,
        nat_type: input.nat_type,
        simulate_peer_disconnect: input.simulate_peer_disconnect,
        degraded_fallback_used: resolved.degraded_fallback_used,
        fallback_reason: resolved.fallback_reason,
        metadata: input.metadata ?? {},
      }

      const id = randomUUID()
      const now = new Date().toISOString()
      const payloadJson = canonicalJson(payload)
      const genesisChecksum = '0'.repeat(64)

      const receivedChecksum = computeAuditChecksum(genesisChecksum, 'null->RECEIVED', payloadJson)
      const validatedChecksum = computeAuditChecksum(receivedChecksum, 'RECEIVED->VALIDATED', payloadJson)
      const finalTransitionName = `VALIDATED->${resolved.status}`
      const finalChecksum = computeAuditChecksum(validatedChecksum, finalTransitionName, payloadJson)

      const transitions: StateTransition[] = [
        {
          from: null,
          to: 'RECEIVED',
          timestamp: now,
          previous_checksum: genesisChecksum,
          checksum: receivedChecksum,
        },
        {
          from: 'RECEIVED',
          to: 'VALIDATED',
          timestamp: now,
          previous_checksum: receivedChecksum,
          checksum: validatedChecksum,
        },
        {
          from: 'VALIDATED',
          to: resolved.status,
          timestamp: now,
          previous_checksum: validatedChecksum,
          checksum: finalChecksum,
          ...(resolved.fallback_reason ? { reason: resolved.fallback_reason } : {}),
        },
      ]

      const record: PersistedStateRecord = {
        id,
        tenant_id: ctx.tenantId,
        idempotency_key: idempotencyKey,
        request_hash: requestHash,
        status: resolved.status,
        version: 1,
        payload_json: payloadJson,
        audit_checksum: finalChecksum,
        transitions,
        deleted_at: null,
        created_at: now,
        updated_at: now,
      }

      this.repo.insert(record)
      this.breaker.recordSuccess(ctx.tenantId)

      const event = createCloudEvent<F42RelayPayload>({
        type: F42_EVENT_TYPE,
        subject: `relay/${record.id}`,
        tenantId: ctx.tenantId,
        correlationId,
        data: payload,
        source: '/tera-rj/p2p/hybrid-relay/f42',
      })

      this.spans.emit({
        name: 'r31.f42.create',
        tenant_id: ctx.tenantId,
        correlation_id: correlationId,
        record_id: record.id,
        relay_mode: payload.relay_mode,
        status: record.status,
        degraded_fallback_used: payload.degraded_fallback_used,
        sla_failover_under_500ms: payload.sla_failover_under_500ms,
      })

      return {
        ok: true,
        status: 201,
        data: {
          contract: F42_CONTRACT,
          replayed: false,
          degraded_fallback_used: payload.degraded_fallback_used,
          sla_failover_under_500ms: payload.sla_failover_under_500ms,
          record,
          payload,
          event,
          correlation_id: correlationId,
        },
      }
    } catch (err) {
      this.breaker.recordFailure(ctx.tenantId)
      const message = err instanceof Error ? err.message : 'Internal relay creation failure'
      this.spans.emit({
        name: 'r31.f42.create.error',
        tenant_id: ctx.tenantId,
        correlation_id: correlationId,
        error: message,
      })
      return {
        ok: false,
        status: 500,
        error: createErrorEnvelope({
          code: 'INTERNAL_ERROR',
          message,
          retryable: true,
          correlation_id: correlationId,
        }),
      }
    }
  }

  listRecords(tenantId: string, limit = 50, correlationId: string = randomUUID()): F42Result<{
    contract: typeof F42_CONTRACT
    items: PersistedStateRecord[]
    count: number
    correlation_id: string
  }> {
    const guard = this.guardTenant(tenantId, correlationId)
    if (!guard.ok) return guard

    const boundedLimit = Math.max(1, Math.min(200, Math.floor(limit)))
    const items = this.repo.listByTenant(tenantId, boundedLimit)
    this.spans.emit({
      name: 'r31.f42.list',
      tenant_id: tenantId,
      correlation_id: correlationId,
      count: items.length,
    })
    return {
      ok: true,
      status: 200,
      data: {
        contract: F42_CONTRACT,
        items,
        count: items.length,
        correlation_id: correlationId,
      },
    }
  }

  getRecord(tenantId: string, id: string, correlationId: string = randomUUID()): F42Result<{
    contract: typeof F42_CONTRACT
    record: PersistedStateRecord
    payload: F42RelayPayload
    correlation_id: string
  }> {
    const guard = this.guardTenant(tenantId, correlationId)
    if (!guard.ok) return guard

    const record = this.repo.findById(tenantId, id)
    if (!record) {
      return {
        ok: false,
        status: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: `Relay record '${id}' not found`,
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    const payload = JSON.parse(record.payload_json) as F42RelayPayload
    this.spans.emit({
      name: 'r31.f42.get',
      tenant_id: tenantId,
      correlation_id: correlationId,
      record_id: id,
    })
    return {
      ok: true,
      status: 200,
      data: {
        contract: F42_CONTRACT,
        record,
        payload,
        correlation_id: correlationId,
      },
    }
  }

  updateRecord(
    tenantId: string,
    id: string,
    rawPatch: F42UpdateRequest | unknown,
    correlationId: string = randomUUID(),
  ): F42Result<F42UpdateResponse> {
    const guard = this.guardTenant(tenantId, correlationId)
    if (!guard.ok) return guard

    const parsed = F42UpdateRequestSchema.safeParse(rawPatch)
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid hybrid WebRTC relay update payload',
          retryable: false,
          correlation_id: correlationId,
          details: { issues: parsed.error.issues },
        }),
      }
    }

    const patch = parsed.data
    const existing = this.repo.findById(tenantId, id, true)
    if (!existing) {
      return {
        ok: false,
        status: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: `Relay record '${id}' not found`,
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    if (existing.deleted_at) {
      return {
        ok: false,
        status: 410,
        error: createErrorEnvelope({
          code: 'DELETED',
          message: `Relay record '${id}' has been deleted`,
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const currentPayload = JSON.parse(existing.payload_json) as F42RelayPayload
    const requestedMode = patch.relay_mode ?? currentPayload.relay_mode
    const nextLatency = patch.failover_latency_ms ?? currentPayload.failover_latency_ms
    const nextDisconnect = patch.simulate_peer_disconnect ?? currentPayload.simulate_peer_disconnect

    const resolved = resolveRelayState({
      relay_mode: requestedMode,
      nat_type: currentPayload.nat_type,
      simulate_peer_disconnect: nextDisconnect,
      failover_latency_ms: nextLatency,
    })

    const nextPayload: F42RelayPayload = {
      ...currentPayload,
      requested_relay_mode: requestedMode,
      relay_mode: resolved.effective_mode,
      failover_latency_ms: nextLatency,
      sla_failover_under_500ms: resolved.sla_failover_under_500ms,
      simulate_peer_disconnect: nextDisconnect,
      degraded_fallback_used: resolved.degraded_fallback_used,
      fallback_reason: resolved.fallback_reason,
      metadata: patch.metadata !== undefined
        ? { ...currentPayload.metadata, ...patch.metadata }
        : currentPayload.metadata,
    }

    const now = new Date().toISOString()
    const payloadJson = canonicalJson(nextPayload)
    const transitionName = `${existing.status}->${resolved.status}`
    const nextChecksum = computeAuditChecksum(existing.audit_checksum, transitionName, payloadJson)
    const nextTransitions: StateTransition[] = [
      ...existing.transitions,
      {
        from: existing.status,
        to: resolved.status,
        timestamp: now,
        previous_checksum: existing.audit_checksum,
        checksum: nextChecksum,
        ...(resolved.fallback_reason ? { reason: resolved.fallback_reason } : {}),
      },
    ]

    const result = this.repo.updateOptimistic(tenantId, id, patch.expected_version, {
      status: resolved.status,
      payload_json: payloadJson,
      audit_checksum: nextChecksum,
      transitions: nextTransitions,
      updated_at: now,
    })

    if (!result.ok) {
      const statusCode = result.reason === 'NOT_FOUND'
        ? 404
        : result.reason === 'DELETED'
          ? 410
          : 409
      return {
        ok: false,
        status: statusCode,
        error: createErrorEnvelope({
          code: result.reason,
          message: `Optimistic update failed for relay record '${id}': ${result.reason}`,
          retryable: result.reason === 'VERSION_CONFLICT',
          correlation_id: correlationId,
        }),
      }
    }

    this.breaker.recordSuccess(tenantId)
    const event = createCloudEvent<F42RelayPayload>({
      type: F42_EVENT_TYPE,
      subject: `relay/${result.record.id}`,
      tenantId,
      correlationId,
      data: nextPayload,
      source: '/tera-rj/p2p/hybrid-relay/f42',
    })

    this.spans.emit({
      name: 'r31.f42.update',
      tenant_id: tenantId,
      correlation_id: correlationId,
      record_id: id,
      version: result.record.version,
      relay_mode: nextPayload.relay_mode,
      degraded_fallback_used: nextPayload.degraded_fallback_used,
      sla_failover_under_500ms: nextPayload.sla_failover_under_500ms,
    })

    return {
      ok: true,
      status: 200,
      data: {
        contract: F42_CONTRACT,
        degraded_fallback_used: nextPayload.degraded_fallback_used,
        sla_failover_under_500ms: nextPayload.sla_failover_under_500ms,
        record: result.record,
        payload: nextPayload,
        event,
        correlation_id: correlationId,
      },
    }
  }

  deleteRecord(tenantId: string, id: string, correlationId: string = randomUUID()): F42Result<{
    contract: typeof F42_CONTRACT
    id: string
    deleted: boolean
    correlation_id: string
  }> {
    const guard = this.guardTenant(tenantId, correlationId)
    if (!guard.ok) return guard

    const deleted = this.repo.softDelete(tenantId, id)
    if (!deleted) {
      return {
        ok: false,
        status: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: `Relay record '${id}' not found or already deleted`,
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    this.spans.emit({
      name: 'r31.f42.delete',
      tenant_id: tenantId,
      correlation_id: correlationId,
      record_id: id,
    })

    return {
      ok: true,
      status: 200,
      data: {
        contract: F42_CONTRACT,
        id,
        deleted: true,
        correlation_id: correlationId,
      },
    }
  }
}
