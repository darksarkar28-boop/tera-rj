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
  F44_CONTRACT,
  F44_EVENT_TYPE,
  F44_STATE_TABLE,
  F44CreateRequestSchema,
  F44UpdateRequestSchema,
} from './burn_after_n_downloads_policy_schema.ts'

export interface F44ServiceResult {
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

function signShredProof(proofSha: string): string {
  return hmacSha256Hex(proofSha, getValidatedEnv().TERA_RJ_AUTH_SIGNING_SECRET)
}

export function verifyShredProof(proofSha: string, sigHex: string): boolean {
  const expected = Buffer.from(signShredProof(proofSha), 'hex')
  const provided = Buffer.from(sigHex, 'hex')
  if (expected.length === 0 || expected.length !== provided.length) return false
  return timingSafeEqual(expected, provided)
}

export class EphemeralBurnPolicyService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
  private readonly limiter = new TenantTokenBucketLimiter(100, 20)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F44_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F44ServiceResult {
    const started = performance.now()
    const cleanKey = (idempotencyKey ?? '').trim()
    if (!cleanKey) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'MISSING_IDEMPOTENCY_KEY', message: 'Idempotency-Key header is required', retryable: false, correlation_id: correlationId }) }
    }
    const rl = this.limiter.consume(principal.tenantId)
    if (!rl.allowed) {
      return { ok: false, statusCode: 429, error: createErrorEnvelope({ code: 'RATE_LIMITED', message: 'Tenant rate limit exceeded', retryable: true, correlation_id: correlationId }) }
    }
    const parsed = F44CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid burn policy payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }) }
    }
    const input = parsed.data
    if (input.unlock_at && Date.parse(input.unlock_at) >= Date.parse(input.expires_at)) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'INVALID_TIME_WINDOW', message: 'unlock_at must be earlier than expires_at', retryable: false, correlation_id: correlationId }) }
    }
    if (input.downloads_used > input.max_downloads) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'INVALID_COUNTER', message: 'downloads_used cannot exceed max_downloads', retryable: false, correlation_id: correlationId }) }
    }

    const requestHash = sha256Hex(canonicalJson(input))
    const existing = this.repo.findByIdempotencyKey(principal.tenantId, cleanKey)
    if (existing) {
      if (existing.request_hash !== requestHash) {
        return { ok: false, statusCode: 409, error: createErrorEnvelope({ code: 'IDEMPOTENCY_CONFLICT', message: 'Idempotency-Key already used with different payload', retryable: false, correlation_id: correlationId }) }
      }
      return { ok: true, statusCode: 200, record: existing, payload: JSON.parse(existing.payload_json) as Record<string, unknown>, replayed: true }
    }

    const burned = input.downloads_used >= input.max_downloads
    const shredProofSha = burned ? sha256Hex(`shred:${principal.tenantId}:${input.resource_id}:${input.downloads_used}`) : null
    const payload: Record<string, unknown> = {
      contract: F44_CONTRACT,
      resource_id: input.resource_id,
      max_downloads: input.max_downloads,
      downloads_used: input.downloads_used,
      unlock_at: input.unlock_at ?? null,
      expires_at: input.expires_at,
      auto_shred_on_burn: input.auto_shred_on_burn,
      burned,
      shred_proof_sha256: shredProofSha,
      shred_signature_hex: shredProofSha ? signShredProof(shredProofSha) : null,
      degraded_fallback_used: this.breaker.getState(principal.tenantId) === 'OPEN',
      metadata: input.metadata ?? {},
    }

    const nowIso = new Date().toISOString()
    const id = `f44_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const payloadJson = canonicalJson(payload)
    const status = burned ? 'COMPLETED' : 'VALIDATED'
    const c1 = computeAuditChecksum(GENESIS, 'RECEIVED', payloadJson)
    const c2 = computeAuditChecksum(c1, status, payloadJson)
    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: nowIso, previous_checksum: GENESIS, checksum: c1 },
      { from: 'RECEIVED', to: status, timestamp: nowIso, previous_checksum: c1, checksum: c2, reason: burned ? 'policy_initialized_burned' : 'burn_policy_armed' },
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
      created_at: nowIso,
      updated_at: nowIso,
    }
    this.repo.insert(record)

    const event = createCloudEvent({
      source: '/tera-rj/policy/ephemeral-burn',
      type: F44_EVENT_TYPE,
      subject: id,
      tenantId: principal.tenantId,
      correlationId,
      data: { id, resource_id: input.resource_id, max_downloads: input.max_downloads, burned },
    })
    this.spans.emit({ name: 'f44.createOrReplay', tenant_id: principal.tenantId, duration_ms: performance.now() - started, status: 'ok' })
    return { ok: true, statusCode: 201, record, payload, event, replayed: false }
  }

  listRecords(principal: VerifiedPrincipal): F44ServiceResult {
    return { ok: true, statusCode: 200, records: this.repo.listByTenant(principal.tenantId, 50) }
  }

  getRecord(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F44ServiceResult {
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Forbidden', retryable: false, correlation_id: correlationId }) }
    }
    const record = this.repo.findById(principal.tenantId, id)
    if (!record || record.deleted_at) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Burn policy not found', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, record, payload: JSON.parse(record.payload_json) as Record<string, unknown> }
  }

  updateRecord(principal: VerifiedPrincipal, id: string, rawBody: unknown, correlationId: string = randomUUID()): F44ServiceResult {
    const parsed = F44UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid burn policy update', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }) }
    }
    const existing = this.repo.findById(principal.tenantId, id)
    if (!existing || existing.deleted_at) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Burn policy not found', retryable: false, correlation_id: correlationId }) }
    }
    const prev = JSON.parse(existing.payload_json) as Record<string, unknown>
    const nowMs = Date.now()
    if (prev.unlock_at && nowMs < Date.parse(String(prev.unlock_at))) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TIME_LOCK_ACTIVE', message: 'Resource is time-locked until unlock_at', retryable: true, correlation_id: correlationId }) }
    }
    if (nowMs > Date.parse(String(prev.expires_at))) {
      return { ok: false, statusCode: 410, error: createErrorEnvelope({ code: 'EXPIRED', message: 'Burn policy has expired', retryable: false, correlation_id: correlationId }) }
    }

    const input = parsed.data
    const maxDl = input.max_downloads ?? Number(prev.max_downloads ?? 1)
    const used = Number(prev.downloads_used ?? 0)
    if (input.consume_download && used >= maxDl) {
      return { ok: false, statusCode: 410, error: createErrorEnvelope({ code: 'BURN_LIMIT_REACHED', message: 'Download limit exhausted and resource shredded', retryable: false, correlation_id: correlationId }) }
    }

    const nextUsed = input.consume_download ? used + 1 : used
    const burned = nextUsed >= maxDl
    const shredProofSha = burned ? sha256Hex(`shred:${principal.tenantId}:${String(prev.resource_id)}:${nextUsed}`) : null
    const nextPayload: Record<string, unknown> = {
      ...prev,
      max_downloads: maxDl,
      downloads_used: nextUsed,
      burned,
      shred_proof_sha256: shredProofSha,
      shred_signature_hex: shredProofSha ? signShredProof(shredProofSha) : null,
      metadata: input.metadata ?? prev.metadata ?? {},
    }

    const nowIso = new Date(nowMs).toISOString()
    const nextJson = canonicalJson(nextPayload)
    const nextStatus = burned ? 'COMPLETED' : 'PROCESSED'
    const checksum = computeAuditChecksum(existing.audit_checksum, nextStatus, nextJson)
    const nextTransitions: StateTransition[] = [
      ...existing.transitions,
      { from: existing.status, to: nextStatus, timestamp: nowIso, previous_checksum: existing.audit_checksum, checksum, reason: burned ? 'burn_limit_reached_shredded' : 'download_consumed' },
    ]
    const updated = this.repo.updateOptimistic(principal.tenantId, id, input.expected_version, {
      status: nextStatus,
      payload_json: nextJson,
      audit_checksum: checksum,
      transitions: nextTransitions,
      updated_at: nowIso,
    })
    if (!updated.ok) {
      return {
        ok: false,
        statusCode: updated.reason === 'VERSION_CONFLICT' ? 409 : 404,
        error: createErrorEnvelope({
          code: updated.reason === 'VERSION_CONFLICT' ? 'OPTIMISTIC_LOCK_CONFLICT' : 'NOT_FOUND',
          message: updated.reason === 'VERSION_CONFLICT' ? 'Version mismatch' : 'Burn policy not found',
          retryable: updated.reason === 'VERSION_CONFLICT',
          correlation_id: correlationId,
        }),
      }
    }
    return { ok: true, statusCode: 200, record: updated.record, payload: nextPayload }
  }

  deleteRecord(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F44ServiceResult {
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Burn policy not found', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
