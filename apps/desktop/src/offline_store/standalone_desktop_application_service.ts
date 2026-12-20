import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { VerifiedPrincipal } from '../../../../server/utils/authGuard.ts'
import { deriveAes256Key, getValidatedEnv } from '../../../../server/utils/env.ts'
import {
  canonicalJson,
  computeAuditChecksum,
  createCloudEvent,
  createErrorEnvelope,
  encryptAes256Gcm,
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
  type PipelineStatus,
  type StateTransition,
} from '../../../../core/shared/r31_prod_kernel.ts'
import {
  F39_CONTRACT,
  F39_EVENT_TYPE,
  F39_STATE_TABLE,
  F39CreateRequestSchema,
  F39UpdateRequestSchema,
  type F39PendingOp,
} from './standalone_desktop_application_schema.ts'

export interface F39ServiceResult {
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

function computeSignedDelta(
  pendingOps: F39PendingOp[],
  signingKeyHex: string,
): { deltaDigest: string; deltaSignature: string } {
  const deltaDigest = sha256Hex(canonicalJson(pendingOps))
  const deltaSignature = hmacSha256Hex(deltaDigest, signingKeyHex)
  return { deltaDigest, deltaSignature }
}

export class StandaloneDesktopSyncService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
  private readonly limiter = new TenantTokenBucketLimiter(100, 20)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F39_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F39ServiceResult {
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

    const parsed = F39CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid standalone desktop sync payload',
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
          type: F39_EVENT_TYPE,
          subject: existing.id,
          tenantId: principal.tenantId,
          correlationId,
          data: { id: existing.id, replayed: true },
        }),
      }
    }

    const env = getValidatedEnv()
    const signingKeyHex = deriveAes256Key(env).toString('hex')
    const encryptedKeychainTokenRef = encryptAes256Gcm(input.keychain_token_ref, env)
    const { deltaDigest, deltaSignature } = computeSignedDelta(input.pending_ops, signingKeyHex)

    const airGapped = input.air_gapped_mode
    const breakerOpen = this.breaker.getState(principal.tenantId) === 'OPEN'
    if (airGapped) {
      this.breaker.recordFailure(principal.tenantId)
    } else if (!breakerOpen) {
      this.breaker.recordSuccess(principal.tenantId)
    }

    const slaColdLaunchUnder1500ms = input.cold_launch_ms < 1500
    const slaIdleRamUnder180mb = input.idle_ram_mb < 180
    const durationMs = Number((performance.now() - started).toFixed(3))

    const payload: Record<string, unknown> = {
      schema_version: SCHEMA_VERSION,
      contract: F39_CONTRACT,
      device_id: input.device_id,
      platform: input.platform,
      last_seq: input.last_seq,
      pending_ops: input.pending_ops,
      pending_ops_count: input.pending_ops.length,
      delta_digest: deltaDigest,
      delta_signature: deltaSignature,
      air_gapped_mode: airGapped,
      local_only_verified: airGapped,
      gpu_backend: input.gpu_backend,
      keychain_token_ref_encrypted: encryptedKeychainTokenRef,
      keychain_token_configured: true,
      cold_launch_ms: input.cold_launch_ms,
      idle_ram_mb: input.idle_ram_mb,
      sla_cold_launch_under_1500ms: slaColdLaunchUnder1500ms,
      sla_idle_ram_under_180mb: slaIdleRamUnder180mb,
      sync_latency_ms: durationMs,
      degraded_fallback_used: airGapped || breakerOpen,
      ...(input.metadata ? { metadata: input.metadata } : {}),
    }

    const id = randomUUID()
    const now = new Date().toISOString()
    const status: PipelineStatus = airGapped || breakerOpen ? 'DEGRADED_FALLBACK' : 'PROCESSED'
    const c1 = computeAuditChecksum(GENESIS, 'null->RECEIVED', canonicalJson({ id, status: 'RECEIVED' }))
    const c2 = computeAuditChecksum(
      c1,
      `RECEIVED->${status}`,
      canonicalJson({ id, status, last_seq: input.last_seq, delta_digest: deltaDigest }),
    )
    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: now, previous_checksum: GENESIS, checksum: c1 },
      {
        from: 'RECEIVED',
        to: status,
        timestamp: now,
        previous_checksum: c1,
        checksum: c2,
        reason: airGapped
          ? 'AIR_GAPPED_LOCAL_ONLY'
          : breakerOpen
            ? 'CIRCUIT_BREAKER_OPEN'
            : 'DESKTOP_SYNC_RECONCILED',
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
      name: 'f39.desktop.sync_state',
      tenantId: principal.tenantId,
      durationMs,
      status: airGapped || breakerOpen ? 'DEGRADED' : 'OK',
      platform: input.platform,
      pending_ops_count: input.pending_ops.length,
    })

    return {
      ok: true,
      statusCode: 201,
      replayed: false,
      record,
      payload,
      event: createCloudEvent({
        type: F39_EVENT_TYPE,
        subject: id,
        tenantId: principal.tenantId,
        correlationId,
        data: {
          id,
          device_id: input.device_id,
          platform: input.platform,
          last_seq: input.last_seq,
          delta_digest: deltaDigest,
          air_gapped_mode: airGapped,
          local_only_verified: airGapped,
          sla_cold_launch_under_1500ms: slaColdLaunchUnder1500ms,
          sla_idle_ram_under_180mb: slaIdleRamUnder180mb,
        },
      }),
    }
  }

  listRecords(principal: VerifiedPrincipal, correlationId: string = randomUUID()): F39ServiceResult {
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
    return {
      ok: true,
      statusCode: 200,
      records: this.repo.listByTenant(principal.tenantId, 50),
    }
  }

  getRecord(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F39ServiceResult {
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
          message: 'Standalone desktop sync record not found',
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
  ): F39ServiceResult {
    const parsed = F39UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid standalone desktop sync update payload',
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
          message: 'Standalone desktop sync record not found or deleted',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const existingPayload = JSON.parse(current.payload_json) as Record<string, unknown>
    const existingLastSeq = typeof existingPayload.last_seq === 'number' ? existingPayload.last_seq : 0
    if (parsed.data.last_seq < existingLastSeq) {
      return {
        ok: false,
        statusCode: 409,
        error: createErrorEnvelope({
          code: 'SEQUENCE_REGRESSION',
          message: `Sequence regression detected: ${parsed.data.last_seq} < ${existingLastSeq}`,
          retryable: false,
          correlation_id: correlationId,
          details: { incoming_last_seq: parsed.data.last_seq, current_last_seq: existingLastSeq },
        }),
      }
    }

    const nextPendingOps = parsed.data.pending_ops ?? (
      Array.isArray(existingPayload.pending_ops) ? (existingPayload.pending_ops as F39PendingOp[]) : []
    )
    const env = getValidatedEnv()
    const signingKeyHex = deriveAes256Key(env).toString('hex')
    const { deltaDigest, deltaSignature } = computeSignedDelta(nextPendingOps, signingKeyHex)

    const nextAirGapped = parsed.data.air_gapped_mode ?? Boolean(existingPayload.air_gapped_mode)
    const nextColdLaunchMs = parsed.data.cold_launch_ms ?? (
      typeof existingPayload.cold_launch_ms === 'number' ? existingPayload.cold_launch_ms : 850
    )
    const nextIdleRamMb = parsed.data.idle_ram_mb ?? (
      typeof existingPayload.idle_ram_mb === 'number' ? existingPayload.idle_ram_mb : 120
    )
    const slaColdLaunchUnder1500ms = nextColdLaunchMs < 1500
    const slaIdleRamUnder180mb = nextIdleRamMb < 180

    const nextPayload: Record<string, unknown> = {
      ...existingPayload,
      last_seq: parsed.data.last_seq,
      pending_ops: nextPendingOps,
      pending_ops_count: nextPendingOps.length,
      delta_digest: deltaDigest,
      delta_signature: deltaSignature,
      air_gapped_mode: nextAirGapped,
      local_only_verified: nextAirGapped,
      cold_launch_ms: nextColdLaunchMs,
      idle_ram_mb: nextIdleRamMb,
      sla_cold_launch_under_1500ms: slaColdLaunchUnder1500ms,
      sla_idle_ram_under_180mb: slaIdleRamUnder180mb,
      degraded_fallback_used: nextAirGapped,
      ...(parsed.data.metadata !== undefined ? { metadata: parsed.data.metadata } : {}),
    }

    const nextStatus: PipelineStatus = nextAirGapped ? 'DEGRADED_FALLBACK' : 'PROCESSED'
    const now = new Date().toISOString()
    const nextChecksum = computeAuditChecksum(
      current.audit_checksum,
      `${current.status}->${nextStatus}`,
      canonicalJson({
        id,
        version: current.version + 1,
        last_seq: parsed.data.last_seq,
        delta_digest: deltaDigest,
        air_gapped_mode: nextAirGapped,
      }),
    )
    const nextTransitions: StateTransition[] = [
      ...current.transitions,
      {
        from: current.status,
        to: nextStatus,
        timestamp: now,
        previous_checksum: current.audit_checksum,
        checksum: nextChecksum,
        reason: nextAirGapped ? 'AIR_GAPPED_LOCAL_ONLY' : 'DESKTOP_SYNC_UPDATED',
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
          message: 'Standalone desktop sync record not found or deleted',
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
        type: F39_EVENT_TYPE,
        subject: id,
        tenantId: principal.tenantId,
        correlationId,
        data: {
          id,
          version: updated.record.version,
          last_seq: parsed.data.last_seq,
          delta_digest: deltaDigest,
          air_gapped_mode: nextAirGapped,
          local_only_verified: nextAirGapped,
          sla_cold_launch_under_1500ms: slaColdLaunchUnder1500ms,
          sla_idle_ram_under_180mb: slaIdleRamUnder180mb,
        },
      }),
    }
  }

  deleteRecord(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F39ServiceResult {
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
          message: 'Standalone desktop sync record not found or already deleted',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
