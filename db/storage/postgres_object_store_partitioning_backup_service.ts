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
} from '../../core/shared/r31_prod_kernel.ts'
import {
  F17_CONTRACT,
  F17_EVENT_TYPE,
  F17_STATE_TABLE,
  F17CreateRequestSchema,
  F17UpdateRequestSchema,
} from './postgres_object_store_partitioning_backup_schema.ts'

export interface F17ServiceResult {
  ok: boolean
  statusCode: number
  record?: PersistedStateRecord
  records?: PersistedStateRecord[]
  payload?: Record<string, unknown>
  event?: CloudEventEnvelope<Record<string, unknown>>
  replayed?: boolean
  deleted?: boolean
  read_latency_ms?: number
  read_budget_met?: boolean
  error?: ErrorEnvelope
}

const GENESIS = '0'.repeat(64)
const INDEXED_READ_BUDGET_MS = 90
const FALLBACK_BUDGET_MS = 500

function currentYearMonth(date: Date): string {
  const year = date.getUTCFullYear()
  const month = String(date.getUTCMonth() + 1).padStart(2, '0')
  return `${year}${month}`
}

function assignShard(tenantId: string, shardCount: number): number {
  return parseInt(sha256Hex(tenantId).slice(0, 8), 16) % shardCount
}

function buildPartitionKey(tableName: string, shardId: number, yearMonth: string): string {
  return `${tableName}_p${shardId}_${yearMonth}`
}

function computePitrManifestDigest(params: {
  table_name: string
  partition_key: string
  shard_id: number
  tenant_id: string
  object_store_tier: string
  retention_days: number
  estimated_rows: number
  snapshot_ts: string
}): string {
  return sha256Hex(canonicalJson(params))
}

export class StoragePartitionBackupService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
  private readonly limiter = new TenantTokenBucketLimiter(100, 20)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F17_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F17ServiceResult {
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

    const parsed = F17CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid partition catalog request payload',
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
          type: F17_EVENT_TYPE,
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

    const now = new Date()
    const ts = now.toISOString()
    const shardId = assignShard(principal.tenantId, input.shard_count)
    const partitionKey = buildPartitionKey(input.table_name, shardId, currentYearMonth(now))
    const pitrManifestSha256 = computePitrManifestDigest({
      table_name: input.table_name,
      partition_key: partitionKey,
      shard_id: shardId,
      tenant_id: principal.tenantId,
      object_store_tier: input.object_store_tier,
      retention_days: input.retention_days,
      estimated_rows: input.estimated_rows,
      snapshot_ts: ts,
    })

    const elapsedMs = Number((performance.now() - started).toFixed(3))
    const payload: Record<string, unknown> = {
      schema_version: SCHEMA_VERSION,
      contract: F17_CONTRACT,
      table_name: input.table_name,
      shard_count: input.shard_count,
      assigned_shard: shardId,
      partition_key: partitionKey,
      time_granularity: input.time_granularity,
      retention_days: input.retention_days,
      object_store_tier: input.object_store_tier,
      estimated_rows: input.estimated_rows,
      pitr_manifest_sha256: pitrManifestSha256,
      last_pitr_snapshot_at: ts,
      read_budget_ms: INDEXED_READ_BUDGET_MS,
      fallback_budget_ms: FALLBACK_BUDGET_MS,
      provision_latency_ms: elapsedMs,
      degraded_fallback_used: degraded,
      ...(degraded ? { fallback_code: 'OWN18_PROVIDER_UNAVAILABLE', fallback_within_budget: elapsedMs < FALLBACK_BUDGET_MS } : {}),
    }

    const payloadJson = canonicalJson(payload)
    const status = degraded ? 'DEGRADED_FALLBACK' : 'PROCESSED'
    const c1 = computeAuditChecksum(GENESIS, 'INIT->RECEIVED', payloadJson)
    const c2 = computeAuditChecksum(c1, `RECEIVED->${status}`, payloadJson)
    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: ts, previous_checksum: GENESIS, checksum: c1 },
      {
        from: 'RECEIVED',
        to: status,
        timestamp: ts,
        previous_checksum: c1,
        checksum: c2,
        ...(degraded ? { reason: 'OWN18_PROVIDER_UNAVAILABLE' } : {}),
      },
    ]

    const record: PersistedStateRecord = {
      id: randomUUID(),
      tenant_id: principal.tenantId,
      idempotency_key: cleanKey,
      request_hash: requestHash,
      status,
      version: 1,
      payload_json: payloadJson,
      audit_checksum: c2,
      transitions,
      deleted_at: null,
      created_at: ts,
      updated_at: ts,
    }

    this.repo.insert(record)
    this.spans.emit({
      op: 'f17.storage.partition.create',
      tenant_id: principal.tenantId,
      table_name: input.table_name,
      partition_key: partitionKey,
      degraded,
    })

    return {
      ok: true,
      statusCode: 201,
      replayed: false,
      record,
      payload,
      event: createCloudEvent({
        type: F17_EVENT_TYPE,
        subject: record.id,
        tenantId: principal.tenantId,
        correlationId,
        data: {
          id: record.id,
          table_name: input.table_name,
          partition_key: partitionKey,
          assigned_shard: shardId,
          pitr_manifest_sha256: pitrManifestSha256,
          degraded_fallback_used: degraded,
        },
      }),
    }
  }

  getOrList(principal: VerifiedPrincipal, id?: string): F17ServiceResult {
    const started = performance.now()
    if (id) {
      const found = this.repo.findById(principal.tenantId, id, false)
      const readLatencyMs = Number((performance.now() - started).toFixed(3))
      if (!found) {
        const owner = this.repo.findOwnerTenant(id)
        if (owner && owner !== principal.tenantId) {
          return {
            ok: false,
            statusCode: 403,
            error: createErrorEnvelope({
              code: 'TENANT_MISMATCH',
              message: 'Cross-tenant access denied',
              retryable: false,
              correlation_id: randomUUID(),
            }),
          }
        }
        return {
          ok: false,
          statusCode: 404,
          error: createErrorEnvelope({
            code: 'NOT_FOUND',
            message: 'Partition catalog entry not found',
            retryable: false,
            correlation_id: randomUUID(),
          }),
        }
      }
      return {
        ok: true,
        statusCode: 200,
        record: found,
        payload: JSON.parse(found.payload_json) as Record<string, unknown>,
        read_latency_ms: readLatencyMs,
        read_budget_met: readLatencyMs < INDEXED_READ_BUDGET_MS,
      }
    }

    const records = this.repo.listByTenant(principal.tenantId, 50)
    const readLatencyMs = Number((performance.now() - started).toFixed(3))
    return {
      ok: true,
      statusCode: 200,
      records,
      read_latency_ms: readLatencyMs,
      read_budget_met: readLatencyMs < INDEXED_READ_BUDGET_MS,
    }
  }

  updatePartition(
    principal: VerifiedPrincipal,
    id: string,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F17ServiceResult {
    const parsed = F17UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid partition update payload',
          retryable: false,
          correlation_id: correlationId,
          details: { issues: parsed.error.issues },
        }),
      }
    }

    const existing = this.repo.findById(principal.tenantId, id, false)
    if (!existing) {
      const owner = this.repo.findOwnerTenant(id)
      if (owner && owner !== principal.tenantId) {
        return {
          ok: false,
          statusCode: 403,
          error: createErrorEnvelope({
            code: 'TENANT_MISMATCH',
            message: 'Cross-tenant access denied',
            retryable: false,
            correlation_id: correlationId,
          }),
        }
      }
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'Partition catalog entry not found',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const input = parsed.data
    if (existing.version !== input.expected_version) {
      return {
        ok: false,
        statusCode: 409,
        error: createErrorEnvelope({
          code: 'VERSION_CONFLICT',
          message: `Expected version ${input.expected_version} but current is ${existing.version}`,
          retryable: true,
          correlation_id: correlationId,
        }),
      }
    }

    const current = JSON.parse(existing.payload_json) as Record<string, unknown>
    const now = new Date().toISOString()
    const retentionDays = input.retention_days ?? Number(current.retention_days)
    const objectStoreTier = input.object_store_tier ?? String(current.object_store_tier)
    const shouldSnapshot = input.trigger_pitr_snapshot === true
    const pitrManifestSha256 = shouldSnapshot
      ? computePitrManifestDigest({
          table_name: String(current.table_name),
          partition_key: String(current.partition_key),
          shard_id: Number(current.assigned_shard),
          tenant_id: principal.tenantId,
          object_store_tier: objectStoreTier,
          retention_days: retentionDays,
          estimated_rows: Number(current.estimated_rows),
          snapshot_ts: now,
        })
      : String(current.pitr_manifest_sha256)

    const nextPayload: Record<string, unknown> = {
      ...current,
      retention_days: retentionDays,
      object_store_tier: objectStoreTier,
      pitr_manifest_sha256: pitrManifestSha256,
      ...(shouldSnapshot ? { last_pitr_snapshot_at: now } : {}),
      updated_by: principal.actorId,
    }

    const payloadJson = canonicalJson(nextPayload)
    const nextStatus = input.status ?? existing.status
    const nextChecksum = computeAuditChecksum(existing.audit_checksum, `${existing.status}->${nextStatus}`, payloadJson)
    const updated = this.repo.updateOptimistic(principal.tenantId, id, input.expected_version, {
      status: nextStatus,
      payload_json: payloadJson,
      audit_checksum: nextChecksum,
      transitions: [
        ...existing.transitions,
        {
          from: existing.status,
          to: nextStatus,
          timestamp: now,
          previous_checksum: existing.audit_checksum,
          checksum: nextChecksum,
          ...(shouldSnapshot ? { reason: 'PITR_SNAPSHOT_TRIGGERED' } : {}),
        },
      ],
      updated_at: now,
    })

    if (!updated.ok) {
      return {
        ok: false,
        statusCode: updated.reason === 'NOT_FOUND' ? 404 : 409,
        error: createErrorEnvelope({
          code: updated.reason,
          message: 'Concurrent modification detected',
          retryable: true,
          correlation_id: correlationId,
        }),
      }
    }

    this.spans.emit({
      op: 'f17.storage.partition.update',
      tenant_id: principal.tenantId,
      id,
      pitr_snapshot: shouldSnapshot,
    })

    return {
      ok: true,
      statusCode: 200,
      record: updated.record,
      payload: nextPayload,
      event: createCloudEvent({
        type: F17_EVENT_TYPE,
        subject: id,
        tenantId: principal.tenantId,
        correlationId,
        data: {
          id,
          version: updated.record.version,
          retention_days: retentionDays,
          object_store_tier: objectStoreTier,
          pitr_manifest_sha256: pitrManifestSha256,
        },
      }),
    }
  }

  softDelete(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F17ServiceResult {
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return {
        ok: false,
        statusCode: 403,
        error: createErrorEnvelope({
          code: 'TENANT_MISMATCH',
          message: 'Cross-tenant access denied',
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
          message: 'Partition catalog entry not found',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
