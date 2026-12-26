import { randomUUID, timingSafeEqual } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { VerifiedPrincipal } from '../../../../server/utils/authGuard.ts'
import { getValidatedEnv } from '../../../../server/utils/env.ts'
import {
  canonicalJson,
  compileBoundedDag,
  computeAuditChecksum,
  createCloudEvent,
  createErrorEnvelope,
  hmacSha256Hex,
  OTelSpanRingBuffer,
  sha256Hex,
  SqliteStateRepository,
  TenantCircuitBreaker,
  TenantTokenBucketLimiter,
  type CloudEventEnvelope,
  type ErrorEnvelope,
  type PersistedStateRecord,
  type StateTransition,
} from '../../../../core/shared/r31_prod_kernel.ts'
import {
  F40_CONTRACT,
  F40_EVENT_TYPE,
  F40_STATE_TABLE,
  F40CreateRequestSchema,
  F40UpdateRequestSchema,
} from './final_platform_integration_schema.ts'

export interface F40ServiceResult {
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

function mintZedToken(claims: Record<string, unknown>): { zed_token: string; oidc_claim_sha256: string } {
  const env = getValidatedEnv()
  const canonical = canonicalJson(claims)
  return {
    oidc_claim_sha256: sha256Hex(canonical),
    zed_token: hmacSha256Hex(canonical, env.TERA_RJ_AUTH_SIGNING_SECRET),
  }
}

export function verifyPlatformZedToken(claims: Record<string, unknown>, zedTokenHex: string): boolean {
  const env = getValidatedEnv()
  const expected = Buffer.from(hmacSha256Hex(canonicalJson(claims), env.TERA_RJ_AUTH_SIGNING_SECRET), 'hex')
  const provided = Buffer.from(zedTokenHex, 'hex')
  if (expected.length === 0 || expected.length !== provided.length) return false
  return timingSafeEqual(expected, provided)
}

export class FinalPlatformIntegrationService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
  private readonly limiter = new TenantTokenBucketLimiter(100, 20)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F40_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F40ServiceResult {
    const started = performance.now()
    const cleanKey = (idempotencyKey ?? '').trim()
    if (!cleanKey) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({ code: 'MISSING_IDEMPOTENCY_KEY', message: 'Idempotency-Key header is required', retryable: false, correlation_id: correlationId }),
      }
    }
    const rl = this.limiter.consume(principal.tenantId)
    if (!rl.allowed) {
      return {
        ok: false,
        statusCode: 429,
        error: createErrorEnvelope({ code: 'RATE_LIMITED', message: 'Tenant rate limit exceeded', retryable: true, correlation_id: correlationId }),
      }
    }
    const parsed = F40CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid P8 platform integration payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }),
      }
    }

    const input = parsed.data
    const dagCheck = compileBoundedDag(input.workflow_dag)
    if (!dagCheck.ok) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'GRAPH_CYCLE_DETECTED',
          message: dagCheck.message,
          retryable: false,
          correlation_id: correlationId,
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
          error: createErrorEnvelope({ code: 'IDEMPOTENCY_CONFLICT', message: 'Idempotency-Key already used with different payload', retryable: false, correlation_id: correlationId }),
        }
      }
      return {
        ok: true,
        statusCode: 200,
        record: existing,
        payload: JSON.parse(existing.payload_json) as Record<string, unknown>,
        replayed: true,
      }
    }

    const peerOutage = input.degraded_peers.length > 0 || input.binding_status === 'STANDALONE_FALLBACK' || this.breaker.getState(principal.tenantId) === 'OPEN'
    if (input.degraded_peers.length > 0) {
      this.breaker.recordFailure(principal.tenantId)
    } else {
      this.breaker.recordSuccess(principal.tenantId)
    }

    const claims = {
      tenant_id: principal.tenantId,
      platform_id: input.platform_id,
      oidc_subject: input.oidc_subject,
      participating_repos: input.participating_repos,
      standalone_guaranteed: true,
    }
    const zed = mintZedToken(claims)

    const payload: Record<string, unknown> = {
      contract: F40_CONTRACT,
      sdk_package: '@aether/r31-tera-sdk',
      platform_id: input.platform_id,
      participating_repos: input.participating_repos,
      binding_status: peerOutage ? 'STANDALONE_FALLBACK' : input.binding_status,
      standalone_guaranteed: true,
      degraded_fallback_used: peerOutage,
      degraded_peers: input.degraded_peers,
      fallback_code: peerOutage ? 'OWN05_PROVIDER_UNAVAILABLE' : null,
      workflow_order: dagCheck.order,
      workflow_node_count: input.workflow_dag.length,
      sla_hop_overhead_under_25ms: input.sdk_hop_overhead_ms < 25,
      sla_fallback_under_500ms: input.fallback_switch_ms < 500,
      sdk_hop_overhead_ms: input.sdk_hop_overhead_ms,
      fallback_switch_ms: input.fallback_switch_ms,
      oidc_claims: claims,
      oidc_claim_sha256: zed.oidc_claim_sha256,
      zed_token: zed.zed_token,
      metadata: input.metadata ?? {},
    }

    const now = new Date().toISOString()
    const id = `f40_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const payloadJson = canonicalJson(payload)
    const status = peerOutage ? 'DEGRADED_FALLBACK' : 'COMPLETED'
    const c1 = computeAuditChecksum(GENESIS, 'RECEIVED', payloadJson)
    const c2 = computeAuditChecksum(c1, status, payloadJson)
    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: now, previous_checksum: GENESIS, checksum: c1 },
      { from: 'RECEIVED', to: status, timestamp: now, previous_checksum: c1, checksum: c2, reason: peerOutage ? 'peer_outage_standalone_fallback' : 'p8_platform_binding_verified' },
    ]

    const record: PersistedStateRecord = {
      id,
      tenant_id: principal.tenantId,
      idempotency_key: cleanKey,
      request_hash: requestHash,
      status,
      version: 1,
      payload_json: payloadJson,
      audit_checksum: c2,
      transitions,
      deleted_at: null,
      created_at: now,
      updated_at: now,
    }
    this.repo.insert(record)

    const event = createCloudEvent({
      source: '/tera-rj/packages/platform-adapter/p8_bridge',
      type: F40_EVENT_TYPE,
      subject: id,
      tenantId: principal.tenantId,
      correlationId,
      data: { id, platform_id: input.platform_id, status, degraded_fallback_used: peerOutage, workflow_order: dagCheck.order },
    })

    this.spans.emit({ name: 'f40.createOrReplay', tenant_id: principal.tenantId, duration_ms: performance.now() - started, status: 'ok', attributes: { status } })
    return { ok: true, statusCode: 201, record, payload, event, replayed: false }
  }

  listRecords(principal: VerifiedPrincipal): F40ServiceResult {
    const records = this.repo.listByTenant(principal.tenantId, 50)
    return { ok: true, statusCode: 200, records }
  }

  getRecord(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F40ServiceResult {
    const record = this.repo.findById(principal.tenantId, id)
    if (!record || record.deleted_at) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Platform integration binding not found', retryable: false, correlation_id: correlationId }),
      }
    }
    return { ok: true, statusCode: 200, record, payload: JSON.parse(record.payload_json) as Record<string, unknown> }
  }

  updateRecord(
    principal: VerifiedPrincipal,
    id: string,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F40ServiceResult {
    const parsed = F40UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid update payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }),
      }
    }
    const existing = this.repo.findById(principal.tenantId, id)
    if (!existing || existing.deleted_at) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Platform integration binding not found', retryable: false, correlation_id: correlationId }),
      }
    }

    const input = parsed.data
    const prevPayload = JSON.parse(existing.payload_json) as Record<string, unknown>
    let nextOrder = prevPayload.workflow_order
    let nextNodeCount = Number(prevPayload.workflow_node_count ?? 0)
    if (input.workflow_dag) {
      const dagCheck = compileBoundedDag(input.workflow_dag)
      if (!dagCheck.ok) {
        return {
          ok: false,
          statusCode: 400,
          error: createErrorEnvelope({ code: 'GRAPH_CYCLE_DETECTED', message: dagCheck.message, retryable: false, correlation_id: correlationId }),
        }
      }
      nextOrder = dagCheck.order
      nextNodeCount = input.workflow_dag.length
    }

    const degradedPeers = input.degraded_peers ?? (prevPayload.degraded_peers as string[] ?? [])
    const peerOutage = degradedPeers.length > 0 || input.binding_status === 'STANDALONE_FALLBACK'
    const hopMs = input.sdk_hop_overhead_ms ?? Number(prevPayload.sdk_hop_overhead_ms ?? 12)
    const fallbackMs = input.fallback_switch_ms ?? Number(prevPayload.fallback_switch_ms ?? 110)

    const nextPayload: Record<string, unknown> = {
      ...prevPayload,
      binding_status: peerOutage ? 'STANDALONE_FALLBACK' : (input.binding_status ?? prevPayload.binding_status),
      degraded_fallback_used: peerOutage,
      degraded_peers: degradedPeers,
      fallback_code: peerOutage ? 'OWN05_PROVIDER_UNAVAILABLE' : null,
      workflow_order: nextOrder,
      workflow_node_count: nextNodeCount,
      sdk_hop_overhead_ms: hopMs,
      fallback_switch_ms: fallbackMs,
      sla_hop_overhead_under_25ms: hopMs < 25,
      sla_fallback_under_500ms: fallbackMs < 500,
      metadata: input.metadata ?? prevPayload.metadata ?? {},
    }

    const now = new Date().toISOString()
    const nextJson = canonicalJson(nextPayload)
    const nextStatus = peerOutage ? 'DEGRADED_FALLBACK' : 'COMPLETED'
    const checksum = computeAuditChecksum(existing.audit_checksum, nextStatus, nextJson)
    const nextTransitions: StateTransition[] = [
      ...existing.transitions,
      { from: existing.status, to: nextStatus, timestamp: now, previous_checksum: existing.audit_checksum, checksum, reason: 'p8_platform_binding_updated' },
    ]

    const updated = this.repo.updateOptimistic(
      principal.tenantId,
      id,
      input.expected_version,
      {
        status: nextStatus,
        payload_json: nextJson,
        audit_checksum: checksum,
        transitions: nextTransitions,
        updated_at: now,
      },
    )
    if (!updated.ok) {
      if (updated.reason === 'VERSION_CONFLICT') {
        return {
          ok: false,
          statusCode: 409,
          error: createErrorEnvelope({ code: 'OPTIMISTIC_LOCK_CONFLICT', message: 'Version mismatch during update', retryable: true, correlation_id: correlationId }),
        }
      }
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Platform integration binding not found', retryable: false, correlation_id: correlationId }),
      }
    }
    return { ok: true, statusCode: 200, record: updated.record, payload: nextPayload }
  }

  deleteRecord(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F40ServiceResult {
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Platform integration binding not found or already deleted', retryable: false, correlation_id: correlationId }),
      }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
