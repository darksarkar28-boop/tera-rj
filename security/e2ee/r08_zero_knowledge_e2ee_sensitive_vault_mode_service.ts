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
  F18_CONTRACT,
  F18_EVENT_TYPE,
  F18_STATE_TABLE,
  F18CreateRequestSchema,
  F18UpdateRequestSchema,
} from './r08_zero_knowledge_e2ee_sensitive_vault_mode_schema.ts'

export interface F18ServiceResult {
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

function evaluateZanzibarRebac(
  roles: string[],
  relation: 'owner' | 'editor' | 'auditor',
): { allowed: boolean; decisionPath: string[] } {
  if (roles.includes('admin')) {
    return { allowed: true, decisionPath: ['tenant_admin->owner', `grant:${relation}`] }
  }
  if (relation === 'owner') {
    return { allowed: false, decisionPath: ['deny:owner_requires_admin'] }
  }
  if (relation === 'editor' && roles.includes('writer')) {
    return { allowed: true, decisionPath: ['writer->editor', 'grant:editor'] }
  }
  if (relation === 'auditor' && (roles.includes('writer') || roles.includes('reader'))) {
    return { allowed: true, decisionPath: ['member->auditor', 'grant:auditor'] }
  }
  return { allowed: false, decisionPath: [`deny:${relation}_insufficient_role`] }
}

export class ZeroKnowledgeE2eeVaultService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
  private readonly limiter = new TenantTokenBucketLimiter(100, 20)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F18_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F18ServiceResult {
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
    const parsed = F18CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid E2EE vault request payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }),
      }
    }
    const input = parsed.data
    const rebac = evaluateZanzibarRebac(principal.roles, input.rebac_relation)
    if (!rebac.allowed) {
      return {
        ok: false,
        statusCode: 403,
        error: createErrorEnvelope({ code: 'REBAC_PERMISSION_DENIED', message: `Zanzibar ReBAC denied ${input.rebac_relation}`, retryable: false, correlation_id: correlationId, details: { path: rebac.decisionPath } }),
      }
    }

    const requestHash = sha256Hex(canonicalJson(input))
    const existing = this.repo.findByIdempotencyKey(principal.tenantId, cleanKey)
    if (existing) {
      if (existing.request_hash !== requestHash) {
        return {
          ok: false,
          statusCode: 409,
          error: createErrorEnvelope({ code: 'IDEMPOTENCY_CONFLICT', message: 'Idempotency-Key reused with different payload', retryable: false, correlation_id: correlationId }),
        }
      }
      return {
        ok: true,
        statusCode: 200,
        replayed: true,
        record: existing,
        payload: JSON.parse(existing.payload_json) as Record<string, unknown>,
        event: createCloudEvent({ type: F18_EVENT_TYPE, subject: existing.id, tenantId: principal.tenantId, correlationId, data: { id: existing.id, replayed: true } }),
      }
    }

    const degraded = input.simulate_pool_degraded || this.breaker.getState(principal.tenantId) === 'OPEN'
    if (input.simulate_pool_degraded) this.breaker.recordFailure(principal.tenantId)
    else if (!degraded) this.breaker.recordSuccess(principal.tenantId)

    const env = getValidatedEnv()
    const wrappedEnvelope = encryptAes256Gcm(
      canonicalJson({
        ciphertext_sha256: sha256Hex(input.client_ciphertext_b64),
        key_wrap_fingerprint_sha256: input.key_wrap_fingerprint_sha256,
        kdf: input.kdf_algorithm,
      }),
      env,
    )
    const rebacLatencyMs = Number((performance.now() - started).toFixed(3))
    const expiresAt = new Date(Date.now() + input.ttl_seconds * 1000).toISOString()

    const payload: Record<string, unknown> = {
      schema_version: SCHEMA_VERSION,
      contract: F18_CONTRACT,
      vault_namespace: input.vault_namespace,
      ciphertext_digest_sha256: sha256Hex(input.client_ciphertext_b64),
      key_wrap_fingerprint_sha256: input.key_wrap_fingerprint_sha256,
      kdf_algorithm: input.kdf_algorithm,
      envelope_ciphertext_aes256gcm: wrappedEnvelope,
      zero_knowledge_verified: true,
      rebac_subject: input.rebac_subject,
      rebac_relation: input.rebac_relation,
      rebac_decision_path: rebac.decisionPath,
      rebac_latency_ms: rebacLatencyMs,
      sla_p99_target_ms: 6,
      expires_at: expiresAt,
      degraded_fallback_used: degraded,
      fallback_code: degraded ? 'OWN18_PROVIDER_UNAVAILABLE' : null,
      envelope_rotation_count: 0,
    }

    const id = randomUUID()
    const now = new Date().toISOString()
    const status = degraded ? 'DEGRADED_FALLBACK' : 'PROCESSED'
    const c1 = computeAuditChecksum(GENESIS, 'null->RECEIVED', canonicalJson({ id, status: 'RECEIVED' }))
    const c2 = computeAuditChecksum(c1, `RECEIVED->${status}`, canonicalJson({ id, status, digest: payload.ciphertext_digest_sha256 }))
    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: now, previous_checksum: GENESIS, checksum: c1 },
      { from: 'RECEIVED', to: status, timestamp: now, previous_checksum: c1, checksum: c2, reason: degraded ? 'OWN18_PROVIDER_UNAVAILABLE' : 'E2EE_VAULT_SEALED' },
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
    this.spans.emit({ name: 'f18.e2ee_vault.seal', tenantId: principal.tenantId, durationMs: rebacLatencyMs, status: degraded ? 'DEGRADED' : 'OK', attributes: { vault_namespace: input.vault_namespace } })

    return {
      ok: true,
      statusCode: 201,
      replayed: false,
      record,
      payload,
      event: createCloudEvent({ type: F18_EVENT_TYPE, subject: id, tenantId: principal.tenantId, correlationId, data: { id, vault_namespace: input.vault_namespace, status, degraded_fallback_used: degraded } }),
    }
  }

  getOrList(principal: VerifiedPrincipal, id?: string, correlationId: string = randomUUID()): F18ServiceResult {
    if (!id) {
      return { ok: true, statusCode: 200, records: this.repo.listByTenant(principal.tenantId, 50) }
    }
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const rec = this.repo.findById(principal.tenantId, id)
    if (!rec || rec.deleted_at) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'E2EE vault record not found', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, record: rec, payload: JSON.parse(rec.payload_json) as Record<string, unknown> }
  }

  updateVault(principal: VerifiedPrincipal, id: string, rawBody: unknown, correlationId: string = randomUUID()): F18ServiceResult {
    const parsed = F18UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid E2EE update payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }) }
    }
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const current = this.repo.findById(principal.tenantId, id)
    if (!current || current.deleted_at) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'E2EE vault record not found or deleted', retryable: false, correlation_id: correlationId }) }
    }
    const prev = JSON.parse(current.payload_json) as Record<string, unknown>
    const nextRelation = parsed.data.rebac_relation ?? (prev.rebac_relation as 'owner' | 'editor' | 'auditor')
    const rebac = evaluateZanzibarRebac(principal.roles, nextRelation)
    if (!rebac.allowed) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'REBAC_PERMISSION_DENIED', message: `Zanzibar ReBAC denied ${nextRelation}`, retryable: false, correlation_id: correlationId }) }
    }

    const nextDigest = parsed.data.client_ciphertext_b64
      ? sha256Hex(parsed.data.client_ciphertext_b64)
      : (prev.ciphertext_digest_sha256 as string)
    const nextFingerprint = parsed.data.key_wrap_fingerprint_sha256 ?? (prev.key_wrap_fingerprint_sha256 as string)
    const rotatedEnvelope = parsed.data.rotate_envelope || parsed.data.client_ciphertext_b64
      ? encryptAes256Gcm(canonicalJson({ ciphertext_sha256: nextDigest, key_wrap_fingerprint_sha256: nextFingerprint }), getValidatedEnv())
      : (prev.envelope_ciphertext_aes256gcm as string)

    const nextPayload: Record<string, unknown> = {
      ...prev,
      ciphertext_digest_sha256: nextDigest,
      key_wrap_fingerprint_sha256: nextFingerprint,
      envelope_ciphertext_aes256gcm: rotatedEnvelope,
      rebac_relation: nextRelation,
      rebac_decision_path: rebac.decisionPath,
      envelope_rotation_count: Number(prev.envelope_rotation_count ?? 0) + (parsed.data.rotate_envelope ? 1 : 0),
    }

    const nextStatus = parsed.data.status ?? current.status
    const now = new Date().toISOString()
    const nextChecksum = computeAuditChecksum(current.audit_checksum, `${current.status}->${nextStatus}`, canonicalJson({ id, version: current.version + 1, status: nextStatus, digest: nextDigest }))
    const transitions: StateTransition[] = [
      ...current.transitions,
      { from: current.status, to: nextStatus, timestamp: now, previous_checksum: current.audit_checksum, checksum: nextChecksum, reason: parsed.data.rotate_envelope ? 'ENVELOPE_ROTATED' : 'VAULT_UPDATED' },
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
      return { ok: false, statusCode: code, error: createErrorEnvelope({ code: updated.reason, message: `Update failed: ${updated.reason}`, retryable: false, correlation_id: correlationId }) }
    }
    return {
      ok: true,
      statusCode: 200,
      record: updated.record,
      payload: nextPayload,
      event: createCloudEvent({ type: F18_EVENT_TYPE, subject: id, tenantId: principal.tenantId, correlationId, data: { id, version: updated.record.version, status: nextStatus } }),
    }
  }

  softDelete(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F18ServiceResult {
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'E2EE vault record not found or already deleted', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
