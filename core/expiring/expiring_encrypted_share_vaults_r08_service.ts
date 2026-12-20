import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { VerifiedPrincipal } from '../../server/utils/authGuard.ts'
import type { ValidatedEnv } from '../../server/utils/env.ts'
import {
  canonicalJson,
  computeAuditChecksum,
  createCloudEvent,
  createErrorEnvelope,
  decryptAes256Gcm,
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
} from '../shared/r31_prod_kernel.ts'
import {
  F06_EVENT_TYPE,
  F06_STATE_TABLE,
  F06CreateRequestSchema,
  F06UpdateRequestSchema,
  type F06VaultItem,
} from './expiring_encrypted_share_vaults_r08_schema.ts'

export interface F06ServiceResult {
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

function rankItemsRrf(items: F06VaultItem[], query?: string): Array<{ item_id: string; title: string; rrf_score: number; tags: string[] }> {
  const tokens = (query ?? '').toLowerCase().split(/\s+/).filter(Boolean)
  const lexical = items
    .map((item) => {
      const hay = `${item.title} ${item.tags.join(' ')} ${item.content}`.toLowerCase()
      const hits = tokens.length === 0 ? 1 : tokens.reduce((acc, t) => acc + (hay.includes(t) ? 1 : 0), 0)
      return { item, score: hits }
    })
    .sort((a, b) => b.score - a.score || a.item.item_id.localeCompare(b.item.item_id))

  const tagWeight = items
    .map((item) => ({ item, score: item.tags.length + (tokens.some((t) => item.tags.includes(t)) ? 3 : 0) }))
    .sort((a, b) => b.score - a.score || a.item.item_id.localeCompare(b.item.item_id))

  const scores = new Map<string, number>()
  const k = 60
  lexical.forEach((entry, idx) => scores.set(entry.item.item_id, (scores.get(entry.item.item_id) ?? 0) + 1 / (k + idx + 1)))
  tagWeight.forEach((entry, idx) => scores.set(entry.item.item_id, (scores.get(entry.item.item_id) ?? 0) + 1 / (k + idx + 1)))

  return items
    .map((item) => ({
      item_id: item.item_id,
      title: item.title,
      tags: item.tags,
      rrf_score: Number((scores.get(item.item_id) ?? 0).toFixed(6)),
    }))
    .sort((a, b) => b.rrf_score - a.rrf_score || a.item_id.localeCompare(b.item_id))
}

export class ExpiringEncryptedShareVaultsService {
  private readonly repo: SqliteStateRepository
  private readonly env: ValidatedEnv
  private readonly breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
  private readonly limiter = new TenantTokenBucketLimiter(60, 10)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync, env: ValidatedEnv) {
    this.repo = new SqliteStateRepository(db, F06_STATE_TABLE)
    this.env = env
  }

  decryptVaultItems(ciphertext: string): F06VaultItem[] {
    return JSON.parse(decryptAes256Gcm(ciphertext, this.env)) as F06VaultItem[]
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F06ServiceResult {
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
    const parsed = F06CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid share vault payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }),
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
          error: createErrorEnvelope({ code: 'IDEMPOTENCY_CONFLICT', message: 'Idempotency-Key reused with different payload', retryable: false, correlation_id: correlationId }),
        }
      }
      const existingPayload = JSON.parse(existing.payload_json) as Record<string, unknown>
      return {
        ok: true,
        statusCode: 200,
        replayed: true,
        record: existing,
        payload: existingPayload,
        event: createCloudEvent({ type: F06_EVENT_TYPE, subject: existing.id, tenantId: principal.tenantId, correlationId, data: { id: existing.id, replayed: true } }),
      }
    }

    const degraded = input.simulate_pool_degraded || this.breaker.getState(principal.tenantId) === 'OPEN'
    if (input.simulate_pool_degraded) this.breaker.recordFailure(principal.tenantId)
    else if (!degraded) this.breaker.recordSuccess(principal.tenantId)

    const now = new Date()
    const expiresAt = new Date(now.getTime() + input.ttl_seconds * 1000).toISOString()
    const ranked = rankItemsRrf(input.items, input.query)
    const encryptedEnvelope = input.encrypt_items ? encryptAes256Gcm(canonicalJson(input.items), this.env) : null
    const vaultDigest = sha256Hex(canonicalJson({ vault: input.vault_name, items: input.items.map((i) => i.item_id) }))

    const payload: Record<string, unknown> = {
      schema_version: SCHEMA_VERSION,
      vault_name: input.vault_name,
      ttl_seconds: input.ttl_seconds,
      expires_at: expiresAt,
      revoked: false,
      encrypted: input.encrypt_items,
      encryption_algorithm: input.encrypt_items ? 'aes-256-gcm' : 'none',
      encrypted_items: encryptedEnvelope,
      item_count: input.items.length,
      vault_digest_sha256: vaultDigest,
      ranked_results: ranked,
      degraded_fallback_used: degraded,
      ...(degraded ? { fallback_code: 'OWN18_PROVIDER_UNAVAILABLE' } : {}),
    }

    const payloadJson = canonicalJson(payload)
    const status = degraded ? 'DEGRADED_FALLBACK' : 'PROCESSED'
    const c1 = computeAuditChecksum(GENESIS, 'INIT->RECEIVED', payloadJson)
    const c2 = computeAuditChecksum(c1, `RECEIVED->${status}`, payloadJson)
    const ts = now.toISOString()
    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: ts, previous_checksum: GENESIS, checksum: c1 },
      { from: 'RECEIVED', to: status, timestamp: ts, previous_checksum: c1, checksum: c2, ...(degraded ? { reason: 'OWN18_PROVIDER_UNAVAILABLE' } : {}) },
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
    this.spans.emit({ op: 'f06.create', tenant_id: principal.tenantId, record_id: record.id, degraded })
    return {
      ok: true,
      statusCode: 201,
      replayed: false,
      record,
      payload,
      event: createCloudEvent({ type: F06_EVENT_TYPE, subject: record.id, tenantId: principal.tenantId, correlationId, data: { id: record.id, status, expires_at: expiresAt } }),
    }
  }

  getOrList(principal: VerifiedPrincipal, id?: string): F06ServiceResult {
    if (id) {
      const found = this.repo.findById(principal.tenantId, id, false)
      if (!found) {
        const owner = this.repo.findOwnerTenant(id)
        if (owner && owner !== principal.tenantId) {
          return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Cross-tenant access denied', retryable: false, correlation_id: randomUUID() }) }
        }
        return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Share vault not found', retryable: false, correlation_id: randomUUID() }) }
      }
      return { ok: true, statusCode: 200, record: found, payload: JSON.parse(found.payload_json) as Record<string, unknown> }
    }
    return { ok: true, statusCode: 200, records: this.repo.listByTenant(principal.tenantId, 50) }
  }

  updateOptimistic(principal: VerifiedPrincipal, id: string, rawBody: unknown, correlationId: string = randomUUID()): F06ServiceResult {
    const parsed = F06UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid vault update payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }) }
    }
    const existing = this.repo.findById(principal.tenantId, id, false)
    if (!existing) {
      const owner = this.repo.findOwnerTenant(id)
      if (owner && owner !== principal.tenantId) {
        return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Cross-tenant access denied', retryable: false, correlation_id: correlationId }) }
      }
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Share vault not found', retryable: false, correlation_id: correlationId }) }
    }
    const input = parsed.data
    if (existing.version !== input.expected_version) {
      return { ok: false, statusCode: 409, error: createErrorEnvelope({ code: 'VERSION_CONFLICT', message: `Expected version ${input.expected_version} but current is ${existing.version}`, retryable: true, correlation_id: correlationId }) }
    }
    const current = JSON.parse(existing.payload_json) as Record<string, unknown>
    const nextTtl = input.ttl_seconds ?? Number(current.ttl_seconds ?? 3600)
    const nextPayload: Record<string, unknown> = {
      ...current,
      ttl_seconds: nextTtl,
      expires_at: new Date(Date.now() + nextTtl * 1000).toISOString(),
      revoked: input.revoke ? true : Boolean(current.revoked),
      ...(input.query !== undefined ? { last_query: input.query } : {}),
    }
    const payloadJson = canonicalJson(nextPayload)
    const now = new Date().toISOString()
    const nextStatus = input.revoke ? 'COMPLETED' : existing.status
    const nextChecksum = computeAuditChecksum(existing.audit_checksum, `${existing.status}->${nextStatus}`, payloadJson)
    const transitions = [
      ...existing.transitions,
      { from: existing.status, to: nextStatus, timestamp: now, previous_checksum: existing.audit_checksum, checksum: nextChecksum, ...(input.revoke ? { reason: 'VAULT_REVOKED' } : {}) },
    ]
    const updated = this.repo.updateOptimistic(principal.tenantId, id, input.expected_version, {
      status: nextStatus,
      payload_json: payloadJson,
      audit_checksum: nextChecksum,
      transitions,
      updated_at: now,
    })
    if (!updated.ok) {
      return { ok: false, statusCode: updated.reason === 'NOT_FOUND' ? 404 : 409, error: createErrorEnvelope({ code: updated.reason, message: 'Concurrent modification detected', retryable: true, correlation_id: correlationId }) }
    }
    return {
      ok: true,
      statusCode: 200,
      record: updated.record,
      payload: nextPayload,
      event: createCloudEvent({ type: F06_EVENT_TYPE, subject: id, tenantId: principal.tenantId, correlationId, data: { id, version: updated.record.version, revoked: nextPayload.revoked } }),
    }
  }

  softDelete(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F06ServiceResult {
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Cross-tenant access denied', retryable: false, correlation_id: correlationId }) }
    }
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Share vault not found', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
