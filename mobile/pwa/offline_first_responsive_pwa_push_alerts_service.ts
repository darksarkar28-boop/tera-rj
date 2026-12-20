import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { VerifiedPrincipal } from '../../server/utils/authGuard.ts'
import { getValidatedEnv } from '../../server/utils/env.ts'
import {
  canonicalJson,
  computeAuditChecksum,
  createCloudEvent,
  createErrorEnvelope,
  encryptAes256Gcm,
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
} from '../../core/shared/r31_prod_kernel.ts'
import {
  F34_CONTRACT,
  F34_EVENT_TYPE,
  F34_STATE_TABLE,
  F34CreateRequestSchema,
  F34UpdateRequestSchema,
  type F34Mutation,
} from './offline_first_responsive_pwa_push_alerts_schema.ts'

export interface F34ServiceResult {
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

function advanceCursor(
  deviceId: string,
  baseCursor: number,
  mutations: F34Mutation[],
): { syncCursor: number; orderedMutations: F34Mutation[]; cursorSha256: string } {
  const byOpId = new Map<string, F34Mutation>()
  for (const mutation of mutations) {
    byOpId.set(mutation.client_op_id, mutation)
  }
  const orderedMutations = Array.from(byOpId.values()).sort((a, b) => {
    if (a.lamport_ts !== b.lamport_ts) return a.lamport_ts - b.lamport_ts
    return a.client_op_id.localeCompare(b.client_op_id)
  })
  const maxLamport = orderedMutations.reduce((max, m) => (m.lamport_ts > max ? m.lamport_ts : max), 0)
  const syncCursor = orderedMutations.length === 0
    ? baseCursor
    : Math.max(baseCursor + orderedMutations.length, maxLamport)
  const cursorSha256 = sha256Hex(canonicalJson({
    device_id: deviceId,
    sync_cursor: syncCursor,
    mutations: orderedMutations,
  }))
  return { syncCursor, orderedMutations, cursorSha256 }
}

export class OfflinePwaSyncService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
  private readonly limiter = new TenantTokenBucketLimiter(100, 20)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F34_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F34ServiceResult {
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
    const parsed = F34CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid offline PWA sync payload',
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
          type: F34_EVENT_TYPE,
          subject: existing.id,
          tenantId: principal.tenantId,
          correlationId,
          data: { id: existing.id, replayed: true },
        }),
      }
    }

    const degraded = input.simulate_push_degraded || this.breaker.getState(principal.tenantId) === 'OPEN'
    if (input.simulate_push_degraded) this.breaker.recordFailure(principal.tenantId)
    else if (!degraded) this.breaker.recordSuccess(principal.tenantId)

    const { syncCursor, orderedMutations, cursorSha256 } = advanceCursor(
      input.device_id,
      input.last_sync_cursor,
      input.pending_mutations,
    )
    const encryptedEndpoint = input.push_subscription_endpoint
      ? encryptAes256Gcm(input.push_subscription_endpoint, getValidatedEnv())
      : null
    const slaLighthouse95Met = input.lighthouse_pwa_score >= 95
    const durationMs = Number((performance.now() - started).toFixed(3))

    const payload: Record<string, unknown> = {
      schema_version: SCHEMA_VERSION,
      contract: F34_CONTRACT,
      device_id: input.device_id,
      storage_engine: input.storage_engine,
      last_sync_cursor: input.last_sync_cursor,
      sync_cursor: syncCursor,
      ack_cursor: input.last_sync_cursor,
      cursor_sha256: cursorSha256,
      pending_mutations: orderedMutations,
      mutation_count: orderedMutations.length,
      push_subscription_configured: encryptedEndpoint !== null,
      push_subscription_endpoint_encrypted: encryptedEndpoint,
      push_delivery_mode: degraded ? 'LOCAL_QUEUE_FALLBACK' : 'WEB_PUSH_ACTIVE',
      lighthouse_pwa_score: input.lighthouse_pwa_score,
      sla_lighthouse_95_met: slaLighthouse95Met,
      sync_latency_ms: durationMs,
      degraded_fallback_used: degraded,
      fallback_code: degraded ? 'PUSH_GATEWAY_DEGRADED' : null,
    }

    const id = randomUUID()
    const now = new Date().toISOString()
    const status = degraded ? 'DEGRADED_FALLBACK' : 'PROCESSED'
    const c1 = computeAuditChecksum(GENESIS, 'null->RECEIVED', canonicalJson({ id, status: 'RECEIVED' }))
    const c2 = computeAuditChecksum(
      c1,
      `RECEIVED->${status}`,
      canonicalJson({ id, status, sync_cursor: syncCursor, cursor_sha256: cursorSha256 }),
    )
    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: now, previous_checksum: GENESIS, checksum: c1 },
      {
        from: 'RECEIVED',
        to: status,
        timestamp: now,
        previous_checksum: c1,
        checksum: c2,
        reason: degraded ? 'PUSH_GATEWAY_DEGRADED' : 'SYNC_CURSOR_ADVANCED',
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
      name: 'f34.pwa.sync_cursor',
      tenantId: principal.tenantId,
      durationMs,
      status: degraded ? 'DEGRADED' : 'OK',
      mutation_count: orderedMutations.length,
    })

    return {
      ok: true,
      statusCode: 201,
      replayed: false,
      record,
      payload,
      event: createCloudEvent({
        type: F34_EVENT_TYPE,
        subject: id,
        tenantId: principal.tenantId,
        correlationId,
        data: {
          id,
          device_id: input.device_id,
          sync_cursor: syncCursor,
          cursor_sha256: cursorSha256,
          sla_lighthouse_95_met: slaLighthouse95Met,
        },
      }),
    }
  }

  getOrList(principal: VerifiedPrincipal, id?: string, correlationId: string = randomUUID()): F34ServiceResult {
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
          message: 'Offline PWA sync cursor record not found',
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

  updateCursor(
    principal: VerifiedPrincipal,
    id: string,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F34ServiceResult {
    const parsed = F34UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid offline PWA sync cursor update payload',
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
          message: 'Offline PWA sync cursor record not found or deleted',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const prev = JSON.parse(current.payload_json) as Record<string, unknown>
    const prevMutations = Array.isArray(prev.pending_mutations)
      ? (prev.pending_mutations as F34Mutation[])
      : []
    const prevSyncCursor = typeof prev.sync_cursor === 'number' ? prev.sync_cursor : 0
    const prevAckCursor = typeof prev.ack_cursor === 'number' ? prev.ack_cursor : 0
    const deviceId = String(prev.device_id)
    const appended = parsed.data.append_mutations ?? []
    const { syncCursor, orderedMutations, cursorSha256 } = advanceCursor(
      deviceId,
      Math.max(prevSyncCursor, parsed.data.ack_cursor ?? 0),
      [...prevMutations, ...appended],
    )
    const nextAckCursor = parsed.data.ack_cursor !== undefined
      ? Math.max(prevAckCursor, parsed.data.ack_cursor)
      : prevAckCursor

    const nextPayload: Record<string, unknown> = {
      ...prev,
      sync_cursor: syncCursor,
      ack_cursor: nextAckCursor,
      cursor_sha256: cursorSha256,
      pending_mutations: orderedMutations,
      mutation_count: orderedMutations.length,
    }
    const nextStatus = parsed.data.status ?? current.status
    const now = new Date().toISOString()
    const nextChecksum = computeAuditChecksum(
      current.audit_checksum,
      `${current.status}->${nextStatus}`,
      canonicalJson({ id, version: current.version + 1, sync_cursor: syncCursor, ack_cursor: nextAckCursor, cursor_sha256: cursorSha256 }),
    )
    const nextTransitions: StateTransition[] = [
      ...current.transitions,
      {
        from: current.status,
        to: nextStatus,
        timestamp: now,
        previous_checksum: current.audit_checksum,
        checksum: nextChecksum,
        reason: 'SYNC_CURSOR_UPDATED',
      },
    ]
    const updated = this.repo.updateOptimistic(principal.tenantId, id, parsed.data.expected_version, {
      status: nextStatus,
      payload_json: JSON.stringify(nextPayload),
      audit_checksum: nextChecksum,
      transitions: nextTransitions,
      updated_at: now,
    })
    if (!updated.ok) {
      return {
        ok: false,
        statusCode: 409,
        error: createErrorEnvelope({
          code: 'VERSION_CONFLICT',
          message: 'Optimistic lock version mismatch',
          retryable: true,
          correlation_id: correlationId,
        }),
      }
    }
        return {
      ok: true,
      statusCode: 200,
      record: updated.record,
      payload: nextPayload,
      event: createCloudEvent({
        type: F34_EVENT_TYPE,
        subject: id,
        tenantId: principal.tenantId,
        correlationId,
        data: {
          id,
          version: updated.record.version,
          sync_cursor: syncCursor,
          ack_cursor: nextAckCursor,
          cursor_sha256: cursorSha256,
        },
      }),
    }
  }

  softDelete(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F34ServiceResult {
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
          message: 'Offline PWA sync cursor record not found or already deleted',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
