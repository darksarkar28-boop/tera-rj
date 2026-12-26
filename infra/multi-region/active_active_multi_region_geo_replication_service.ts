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
  F36_CONTRACT,
  F36_EVENT_TYPE,
  F36_STATE_TABLE,
  F36CreateRequestSchema,
  F36UpdateRequestSchema,
} from './active_active_multi_region_geo_replication_schema.ts'

export interface F36ServiceResult {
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

function isQuorumValid(quorumSize: number, replicaCount: number): boolean {
  const minQuorum = Math.floor(replicaCount / 2) + 1
  return quorumSize >= minQuorum && quorumSize <= replicaCount
}

function signRoutingAttestation(payload: Record<string, unknown>): string {
  const env = getValidatedEnv()
  return hmacSha256Hex(canonicalJson(payload), env.TERA_RJ_AUTH_SIGNING_SECRET)
}

export function verifyRoutingAttestation(payload: Record<string, unknown>, sigHex: string): boolean {
  const env = getValidatedEnv()
  const expected = Buffer.from(hmacSha256Hex(canonicalJson(payload), env.TERA_RJ_AUTH_SIGNING_SECRET), 'hex')
  const provided = Buffer.from(sigHex, 'hex')
  if (expected.length === 0 || expected.length !== provided.length) return false
  return timingSafeEqual(expected, provided)
}

export class ActiveActiveGeoReplicationService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
  private readonly limiter = new TenantTokenBucketLimiter(100, 20)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F36_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F36ServiceResult {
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

    const parsed = F36CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid multi-region geo-replication payload',
          retryable: false,
          correlation_id: correlationId,
          details: { issues: parsed.error.issues },
        }),
      }
    }

    const input = parsed.data
    if (!isQuorumValid(input.quorum_size, input.replica_regions.length)) {
      const minQuorum = Math.floor(input.replica_regions.length / 2) + 1
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'QUORUM_VIOLATION',
          message: `quorum_size must be between ${minQuorum} and ${input.replica_regions.length}`,
          retryable: false,
          correlation_id: correlationId,
          details: {
            quorum_size: input.quorum_size,
            replica_count: input.replica_regions.length,
            min_quorum: minQuorum,
          },
        }),
      }
    }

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
          type: F36_EVENT_TYPE,
          subject: existing.id,
          tenantId: principal.tenantId,
          correlationId,
          data: { id: existing.id, replayed: true },
        }),
      }
    }

    const degraded = input.simulate_region_outage || this.breaker.getState(principal.tenantId) === 'OPEN'
    if (input.simulate_region_outage) this.breaker.recordFailure(principal.tenantId)
    else if (!degraded) this.breaker.recordSuccess(principal.tenantId)

    const shardId = sha256Hex(`${principal.tenantId}:${input.home_region}`).slice(0, 12)
    const routingPayload: Record<string, unknown> = {
      tenant_id: principal.tenantId,
      shard_id: shardId,
      home_region: input.home_region,
      replica_regions: [...input.replica_regions].sort((a, b) => a.localeCompare(b)),
      quorum_size: input.quorum_size,
      replication_mode: input.replication_mode,
    }
    const routingTableAttestation = signRoutingAttestation(routingPayload)
    const slaTtfbUnder80ms = input.edge_ttfb_ms < 80
    const durationMs = Number((performance.now() - started).toFixed(3))

    const payload: Record<string, unknown> = {
      schema_version: SCHEMA_VERSION,
      contract: F36_CONTRACT,
      shard_id: shardId,
      home_region: input.home_region,
      replica_regions: input.replica_regions,
      quorum_size: input.quorum_size,
      replication_mode: input.replication_mode,
      edge_ttfb_ms: input.edge_ttfb_ms,
      sla_ttfb_under_80ms: slaTtfbUnder80ms,
      routing_payload: routingPayload,
      routing_table_attestation: routingTableAttestation,
      degraded_fallback_used: degraded,
      fallback_code: degraded ? 'REGION_OUTAGE_FAILOVER' : null,
      metadata: input.metadata ?? {},
    }

    const id = randomUUID()
    const now = new Date().toISOString()
    const status = degraded ? 'DEGRADED_FALLBACK' : 'PROCESSED'
    const c1 = computeAuditChecksum(GENESIS, 'null->RECEIVED', canonicalJson({ id, status: 'RECEIVED' }))
    const c2 = computeAuditChecksum(c1, `RECEIVED->${status}`, canonicalJson({ id, status, shardId, routingTableAttestation }))
    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: now, previous_checksum: GENESIS, checksum: c1 },
      {
        from: 'RECEIVED',
        to: status,
        timestamp: now,
        previous_checksum: c1,
        checksum: c2,
        reason: degraded ? 'REGION_OUTAGE_FAILOVER' : 'GEO_REPLICATION_ACTIVE',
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
      name: 'f36.geo_replication.create',
      tenantId: principal.tenantId,
      durationMs,
      status: degraded ? 'DEGRADED' : 'OK',
      shard_id: shardId,
    })

    return {
      ok: true,
      statusCode: 201,
      replayed: false,
      record,
      payload,
      event: createCloudEvent({
        type: F36_EVENT_TYPE,
        subject: id,
        tenantId: principal.tenantId,
        correlationId,
        data: { id, shard_id: shardId, home_region: input.home_region, degraded_fallback_used: degraded },
      }),
    }
  }

  listRecords(principal: VerifiedPrincipal, _correlationId: string = randomUUID()): F36ServiceResult {
    return {
      ok: true,
      statusCode: 200,
      records: this.repo.listByTenant(principal.tenantId, 50),
    }
  }

  getRecord(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F36ServiceResult {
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
          message: 'Regional shard directory record not found',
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

  updateRecord(
    principal: VerifiedPrincipal,
    id: string,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F36ServiceResult {
    const parsed = F36UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid multi-region geo-replication update payload',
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
          message: 'Regional shard directory record not found or deleted',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const prev = JSON.parse(current.payload_json) as Record<string, unknown>
    const nextReplicaRegions = parsed.data.replica_regions ?? (prev.replica_regions as string[])
    const nextQuorumSize = parsed.data.quorum_size ?? Number(prev.quorum_size)

    if (!isQuorumValid(nextQuorumSize, nextReplicaRegions.length)) {
      const minQuorum = Math.floor(nextReplicaRegions.length / 2) + 1
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'QUORUM_VIOLATION',
          message: `quorum_size must be between ${minQuorum} and ${nextReplicaRegions.length}`,
          retryable: false,
          correlation_id: correlationId,
          details: {
            quorum_size: nextQuorumSize,
            replica_count: nextReplicaRegions.length,
            min_quorum: minQuorum,
          },
        }),
      }
    }

    const nextReplicationMode = parsed.data.replication_mode ?? String(prev.replication_mode)
    const nextEdgeTtfbMs = parsed.data.edge_ttfb_ms ?? Number(prev.edge_ttfb_ms)
    const nextShardId = String(prev.shard_id)
    const nextHomeRegion = String(prev.home_region)

    const routingPayload: Record<string, unknown> = {
      tenant_id: principal.tenantId,
      shard_id: nextShardId,
      home_region: nextHomeRegion,
      replica_regions: [...nextReplicaRegions].sort((a, b) => a.localeCompare(b)),
      quorum_size: nextQuorumSize,
      replication_mode: nextReplicationMode,
      revision: current.version + 1,
    }
    const routingTableAttestation = signRoutingAttestation(routingPayload)

    const nextPayload: Record<string, unknown> = {
      ...prev,
      replica_regions: nextReplicaRegions,
      quorum_size: nextQuorumSize,
      replication_mode: nextReplicationMode,
      edge_ttfb_ms: nextEdgeTtfbMs,
      sla_ttfb_under_80ms: nextEdgeTtfbMs < 80,
      routing_payload: routingPayload,
      routing_table_attestation: routingTableAttestation,
      metadata: parsed.data.metadata ?? (prev.metadata as Record<string, unknown> | undefined) ?? {},
    }

    const nextStatus = current.status
    const now = new Date().toISOString()
    const nextChecksum = computeAuditChecksum(
      current.audit_checksum,
      `${current.status}->${nextStatus}`,
      canonicalJson({ id, version: current.version + 1, quorumSize: nextQuorumSize, routingTableAttestation }),
    )
    const nextTransitions: StateTransition[] = [
      ...current.transitions,
      {
        from: current.status,
        to: nextStatus,
        timestamp: now,
        previous_checksum: current.audit_checksum,
        checksum: nextChecksum,
        reason: 'GEO_REPLICATION_UPDATED',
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
      if (updated.reason === 'VERSION_CONFLICT') {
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
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'Regional shard directory record not found or deleted',
          retryable: false,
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
        type: F36_EVENT_TYPE,
        subject: id,
        tenantId: principal.tenantId,
        correlationId,
        data: { id, version: updated.record.version, shard_id: nextShardId },
      }),
    }
  }

  deleteRecord(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F36ServiceResult {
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
          message: 'Regional shard directory record not found or already deleted',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
