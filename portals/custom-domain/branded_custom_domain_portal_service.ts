import { randomUUID, timingSafeEqual } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { VerifiedPrincipal } from '../../server/utils/authGuard.ts'
import { getValidatedEnv } from '../../server/utils/env.ts'
import {
  OTelSpanRingBuffer,
  SqliteStateRepository,
  TenantCircuitBreaker,
  TenantTokenBucketLimiter,
  canonicalJson,
  computeAuditChecksum,
  createCloudEvent,
  createErrorEnvelope,
  hmacSha256Hex,
  sha256Hex,
  type CloudEventEnvelope,
  type ErrorEnvelope,
  type PersistedStateRecord,
  type StateTransition,
} from '../../core/shared/r31_prod_kernel.ts'
import {
  F56CreateRequestSchema,
  F56UpdateRequestSchema,
  F56_CONTRACT,
  F56_EVENT_TYPE,
  F56_STATE_TABLE,
} from './branded_custom_domain_portal_schema.ts'

export interface F56ServiceResult {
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

function signCnameAttestation(digest: string): string {
  return hmacSha256Hex(digest, getValidatedEnv().TERA_RJ_AUTH_SIGNING_SECRET)
}

export function verifyPortalCnameAttestation(digest: string, sigHex: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(digest) || !/^[a-f0-9]{64}$/i.test(sigHex)) return false
  const expected = signCnameAttestation(digest)
  const a = Buffer.from(expected, 'hex')
  const b = Buffer.from(sigHex.toLowerCase(), 'hex')
  return a.length === b.length && timingSafeEqual(a, b)
}

export class BrandedCustomDomainPortalService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000)
  private readonly bucket = new TenantTokenBucketLimiter(60, 120)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F56_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F56ServiceResult {
    const started = performance.now()
    const cleanKey = (idempotencyKey ?? '').trim()
    if (!cleanKey) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'MISSING_IDEMPOTENCY_KEY', message: 'Idempotency-Key header is required', retryable: false, correlation_id: correlationId }) }
    }
    if (!this.bucket.consume(principal.tenantId).allowed) {
      return { ok: false, statusCode: 429, error: createErrorEnvelope({ code: 'RATE_LIMITED', message: 'Tenant rate limit exceeded', retryable: true, correlation_id: correlationId }) }
    }
    const parsed = F56CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: parsed.error.issues.map((i) => i.message).join('; '), retryable: false, correlation_id: correlationId }) }
    }
    const input = parsed.data
    if (!input.dns_verified || !input.kyc_verified) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'DNS_KYC_REQUIRED', message: 'Custom domain CNAME requires both verified DNS and KYC approval', retryable: false, correlation_id: correlationId }) }
    }
    const reqHash = sha256Hex(canonicalJson(input))
    const existing = this.repo.findByIdempotencyKey(principal.tenantId, cleanKey)
    if (existing) {
      if (existing.request_hash !== reqHash) {
        return { ok: false, statusCode: 409, error: createErrorEnvelope({ code: 'IDEMPOTENCY_CONFLICT', message: 'Idempotency-Key reused with different request payload', retryable: false, correlation_id: correlationId }) }
      }
      const existingPayload = JSON.parse(existing.payload_json) as Record<string, unknown>
      return {
        ok: true,
        statusCode: 200,
        record: existing,
        payload: existingPayload,
        replayed: true,
        event: createCloudEvent({ type: F56_EVENT_TYPE, source: '/tera-rj/r31/f56', tenantId: principal.tenantId, correlationId, subject: existing.id, data: existingPayload }),
      }
    }

    const id = `f56_${randomUUID()}`
    const now = new Date().toISOString()
    const degradedFallback = this.breaker.getState(principal.tenantId) === 'OPEN'
    const status = (degradedFallback ? 'DEGRADED_FALLBACK' : 'PROCESSED') as 'DEGRADED_FALLBACK' | 'PROCESSED'
    const cnameDigest = sha256Hex(canonicalJson({ id, custom_domain: input.custom_domain, tenant_id: principal.tenantId, auto_ssl_enabled: input.auto_ssl_enabled }))
    const payload: Record<string, unknown> = {
      contract: F56_CONTRACT,
      id,
      custom_domain: input.custom_domain,
      brand_name: input.brand_name,
      theme_id: input.theme_id,
      dns_verified: true,
      kyc_verified: true,
      auto_ssl_enabled: input.auto_ssl_enabled,
      branded_email_from: input.branded_email_from,
      provisioning_seconds: input.provisioning_seconds,
      sla_live_under_60s: input.provisioning_seconds < 60,
      degraded_fallback_used: degradedFallback,
      cname_digest_sha256: cnameDigest,
      cname_signature_hex: signCnameAttestation(cnameDigest),
      metadata: input.metadata ?? {},
    }
    const payloadJson = canonicalJson(payload)
    const auditChecksum = computeAuditChecksum(GENESIS, 'CREATE', payloadJson)
    const transitions: StateTransition[] = [{ from: null, to: status, timestamp: now, previous_checksum: GENESIS, checksum: auditChecksum }]
    const record: PersistedStateRecord = {
      id,
      tenant_id: principal.tenantId,
      idempotency_key: cleanKey,
      request_hash: reqHash,
      status,
      version: 1,
      payload_json: payloadJson,
      audit_checksum: auditChecksum,
      transitions,
      deleted_at: null,
      created_at: now,
      updated_at: now,
    }
    this.repo.insert(record)
    this.spans.emit({ trace_id: correlationId, span_id: randomUUID(), tenant_id: principal.tenantId, operation: 'f56.create', duration_ms: Number((performance.now() - started).toFixed(2)), status: 'OK', timestamp: now })
    return {
      ok: true,
      statusCode: 201,
      record,
      payload,
      replayed: false,
      event: createCloudEvent({ type: F56_EVENT_TYPE, source: '/tera-rj/r31/f56', tenantId: principal.tenantId, correlationId, subject: id, data: payload }),
    }
  }

  listRecords(principal: VerifiedPrincipal): F56ServiceResult {
    return { ok: true, statusCode: 200, records: this.repo.listByTenant(principal.tenantId) }
  }

  getRecord(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F56ServiceResult {
    const rec = this.repo.findById(principal.tenantId, id)
    if (!rec) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Branded portal not found', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, record: rec, payload: JSON.parse(rec.payload_json) as Record<string, unknown> }
  }

  updateRecord(principal: VerifiedPrincipal, id: string, rawBody: unknown, correlationId: string = randomUUID()): F56ServiceResult {
    const parsed = F56UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: parsed.error.issues.map((i) => i.message).join('; '), retryable: false, correlation_id: correlationId }) }
    }
    const existing = this.repo.findById(principal.tenantId, id)
    if (!existing) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Branded portal not found', retryable: false, correlation_id: correlationId }) }
    }
    if (existing.version !== parsed.data.expected_version) {
      return { ok: false, statusCode: 409, error: createErrorEnvelope({ code: 'VERSION_CONFLICT', message: 'Optimistic lock version mismatch', retryable: false, correlation_id: correlationId }) }
    }
    const current = JSON.parse(existing.payload_json) as Record<string, unknown>
    const now = new Date().toISOString()
    const nextStatus = parsed.data.status ?? existing.status
    const nextPayload: Record<string, unknown> = {
      ...current,
      theme_id: parsed.data.theme_id ?? current.theme_id,
      auto_ssl_enabled: parsed.data.auto_ssl_enabled ?? current.auto_ssl_enabled,
      metadata: parsed.data.metadata ?? current.metadata ?? {},
    }
    const nextJson = canonicalJson(nextPayload)
    const nextChecksum = computeAuditChecksum(existing.audit_checksum, 'UPDATE', nextJson)
    const transitions: StateTransition[] = [
      ...existing.transitions,
      { from: existing.status, to: nextStatus, timestamp: now, previous_checksum: existing.audit_checksum, checksum: nextChecksum },
    ]
    const updated = this.repo.updateOptimistic(principal.tenantId, id, parsed.data.expected_version, {
      status: nextStatus,
      payload_json: nextJson,
      audit_checksum: nextChecksum,
      transitions,
      updated_at: now,
    })
    if (!updated.ok) {
      return { ok: false, statusCode: updated.reason === 'VERSION_CONFLICT' ? 409 : 404, error: createErrorEnvelope({ code: updated.reason, message: 'Failed to update branded portal', retryable: false, correlation_id: correlationId }) }
    }
    return {
      ok: true,
      statusCode: 200,
      record: updated.record,
      payload: nextPayload,
      event: createCloudEvent({ type: F56_EVENT_TYPE, source: '/tera-rj/r31/f56', tenantId: principal.tenantId, correlationId, subject: id, data: nextPayload }),
    }
  }

  deleteRecord(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F56ServiceResult {
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Branded portal not found', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
