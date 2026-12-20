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
  F76CreateRequestSchema,
  F76UpdateRequestSchema,
  F76_CONTRACT,
  F76_EVENT_TYPE,
  F76_STATE_TABLE,
} from './pwa_offline_suite_schema.ts'

export interface F76ServiceResult {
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
const WASM_CACHE_BUDGET_MB = 45

function signPwaManifest(digest: string): string {
  return hmacSha256Hex(digest, getValidatedEnv().TERA_RJ_AUTH_SIGNING_SECRET)
}

export function verifyPwaManifestSig(digest: string, sigHex: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(digest) || !/^[a-f0-9]{64}$/i.test(sigHex)) return false
  const expected = signPwaManifest(digest)
  const a = Buffer.from(expected, 'hex')
  const b = Buffer.from(sigHex.toLowerCase(), 'hex')
  return a.length === b.length && timingSafeEqual(a, b)
}

export class PwaOfflineSuiteService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000)
  private readonly bucket = new TenantTokenBucketLimiter(60, 120)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F76_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F76ServiceResult {
    const started = performance.now()
    const cleanKey = (idempotencyKey ?? '').trim()
    if (!cleanKey) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'MISSING_IDEMPOTENCY_KEY', message: 'Idempotency-Key header is required', retryable: false, correlation_id: correlationId }) }
    }
    if (!this.bucket.consume(principal.tenantId).allowed) {
      return { ok: false, statusCode: 429, error: createErrorEnvelope({ code: 'RATE_LIMITED', message: 'Tenant rate limit exceeded', retryable: true, correlation_id: correlationId }) }
    }
    const parsed = F76CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: parsed.error.issues.map((i) => i.message).join('; '), retryable: false, correlation_id: correlationId }) }
    }
    const input = parsed.data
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
        event: createCloudEvent({ type: F76_EVENT_TYPE, source: '/tera-rj/r31/f76', tenantId: principal.tenantId, correlationId, subject: existing.id, data: existingPayload }),
      }
    }

    const oversizedCache = input.wasm_cache_mb > WASM_CACHE_BUDGET_MB
    const status = oversizedCache ? 'DEGRADED_FALLBACK' : 'COMPLETED'
    const digest = sha256Hex(canonicalJson({ tenant: principal.tenantId, sw: input.sw_cache_version, tools: input.enabled_tools }))
    const sig = signPwaManifest(digest)
    const payload: Record<string, unknown> = {
      contract: F76_CONTRACT,
      sw_cache_version: input.sw_cache_version,
      enabled_tools: input.enabled_tools,
      wasm_cache_mb: input.wasm_cache_mb,
      network_bytes_used: input.network_bytes_used,
      offline_zero_network: input.network_bytes_used === 0,
      boot_latency_ms: input.boot_latency_ms,
      sla_boot_under_1s: input.boot_latency_ms < 1000,
      fetch_strategy: oversizedCache ? 'lazy-per-tool-fetch' : 'precache-core',
      evicted_nonessential_tools: oversizedCache,
      pwa_manifest_digest_sha256: digest,
      pwa_manifest_signature_hex: sig,
      actor_id: principal.actorId,
    }
    const now = new Date().toISOString()
    const payloadJson = canonicalJson(payload)
    const checksum = computeAuditChecksum(GENESIS, status, payloadJson)
    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: now, previous_checksum: GENESIS, checksum },
      { from: 'RECEIVED', to: status, timestamp: now, previous_checksum: checksum, checksum, reason: oversizedCache ? 'WASM_CACHE_LAZY_FETCH' : 'PWA_OFFLINE_READY' },
    ]
    const record: PersistedStateRecord = {
      id: `f76_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      tenant_id: principal.tenantId,
      idempotency_key: cleanKey,
      request_hash: reqHash,
      status,
      version: 1,
      payload_json: payloadJson,
      audit_checksum: checksum,
      transitions,
      deleted_at: null,
      created_at: now,
      updated_at: now,
    }
    this.repo.insert(record)
    this.breaker.recordSuccess(principal.tenantId)
    this.spans.emit({ trace_id: correlationId, span_id: randomUUID(), tenant_id: principal.tenantId, operation: 'f76.create', duration_ms: Number((performance.now() - started).toFixed(2)), status: 'OK', timestamp: now })
    return {
      ok: true,
      statusCode: 201,
      record,
      payload,
      replayed: false,
      event: createCloudEvent({ type: F76_EVENT_TYPE, source: '/tera-rj/r31/f76', tenantId: principal.tenantId, correlationId, subject: record.id, data: payload }),
    }
  }

  listRecords(principal: VerifiedPrincipal, limit = 50): F76ServiceResult {
    return { ok: true, statusCode: 200, records: this.repo.listByTenant(principal.tenantId, limit) }
  }

  getRecord(principal: VerifiedPrincipal, id: string, correlationId = randomUUID()): F76ServiceResult {
    const rec = this.repo.findById(principal.tenantId, id)
    if (!rec) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Record not found', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, record: rec, payload: JSON.parse(rec.payload_json) as Record<string, unknown> }
  }

  updateRecord(principal: VerifiedPrincipal, rawBody: unknown, correlationId = randomUUID()): F76ServiceResult {
    const parsed = F76UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: parsed.error.issues.map((i) => i.message).join('; '), retryable: false, correlation_id: correlationId }) }
    }
    const existing = this.repo.findById(principal.tenantId, parsed.data.id)
    if (!existing) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Record not found', retryable: false, correlation_id: correlationId }) }
    }
    const current = JSON.parse(existing.payload_json) as Record<string, unknown>
    const nextCache = parsed.data.wasm_cache_mb ?? Number(current.wasm_cache_mb)
    const nextBoot = parsed.data.boot_latency_ms ?? Number(current.boot_latency_ms)
    const oversized = nextCache > WASM_CACHE_BUDGET_MB
    const status = oversized ? 'DEGRADED_FALLBACK' : 'COMPLETED'
    const nextPayload: Record<string, unknown> = {
      ...current,
      sw_cache_version: parsed.data.sw_cache_version ?? current.sw_cache_version,
      wasm_cache_mb: nextCache,
      boot_latency_ms: nextBoot,
      sla_boot_under_1s: nextBoot < 1000,
      fetch_strategy: oversized ? 'lazy-per-tool-fetch' : 'precache-core',
    }
    const nextJson = canonicalJson(nextPayload)
    const checksum = computeAuditChecksum(existing.audit_checksum, status, nextJson)
    const now = new Date().toISOString()
    const transitions = [...existing.transitions, { from: existing.status, to: status, timestamp: now, previous_checksum: existing.audit_checksum, checksum, reason: 'UPDATED' }]
    const res = this.repo.updateOptimistic(principal.tenantId, existing.id, parsed.data.expected_version, { status, payload_json: nextJson, audit_checksum: checksum, transitions })
    if (!res.ok) {
      return { ok: false, statusCode: 409, error: createErrorEnvelope({ code: 'VERSION_CONFLICT', message: 'Optimistic lock mismatch', retryable: true, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, record: res.record, payload: nextPayload }
  }

  deleteRecord(principal: VerifiedPrincipal, id: string, correlationId = randomUUID()): F76ServiceResult {
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Record not found or already deleted', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
