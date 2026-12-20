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
  F79CreateRequestSchema,
  F79UpdateRequestSchema,
  F79_CONTRACT,
  F79_EVENT_TYPE,
  F79_STATE_TABLE,
} from './open_weight_model_registry_schema.ts'

export interface F79ServiceResult {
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
const QUARANTINED_MODELS = new Set(['bria-rmbg-1.4', 'bria-rmbg-2.0', 'bria-rmbg-3.0', 'jinaclip-v2'])
const COST_PER_1K_BY_COMBO: Record<string, number> = {
  'budget-cpu-onnx': 0.02,
  'balanced-l4': 0.11,
  'enterprise-a40': 0.14,
}

function signModelLicense(digest: string): string {
  return hmacSha256Hex(digest, getValidatedEnv().TERA_RJ_AUTH_SIGNING_SECRET)
}

export function verifyModelLicenseSig(digest: string, sigHex: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(digest) || !/^[a-f0-9]{64}$/i.test(sigHex)) return false
  const expected = signModelLicense(digest)
  const a = Buffer.from(expected, 'hex')
  const b = Buffer.from(sigHex.toLowerCase(), 'hex')
  return a.length === b.length && timingSafeEqual(a, b)
}

export class OpenWeightModelRegistryService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000)
  private readonly bucket = new TenantTokenBucketLimiter(60, 120)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F79_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F79ServiceResult {
    const started = performance.now()
    const cleanKey = (idempotencyKey ?? '').trim()
    if (!cleanKey) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'MISSING_IDEMPOTENCY_KEY', message: 'Idempotency-Key header is required', retryable: false, correlation_id: correlationId }) }
    }
    if (!this.bucket.consume(principal.tenantId).allowed) {
      return { ok: false, statusCode: 429, error: createErrorEnvelope({ code: 'RATE_LIMITED', message: 'Tenant rate limit exceeded', retryable: true, correlation_id: correlationId }) }
    }
    const parsed = F79CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: parsed.error.issues.map((i) => i.message).join('; '), retryable: false, correlation_id: correlationId }) }
    }
    const input = parsed.data
    const normalizedModel = input.model_id.trim().toLowerCase()
    const normalizedLicense = input.weight_license.trim().toUpperCase()
    if (QUARANTINED_MODELS.has(normalizedModel) || normalizedLicense.includes('BY-NC') || normalizedLicense.includes('NON-COMMERCIAL')) {
      return {
        ok: false,
        statusCode: 403,
        error: createErrorEnvelope({
          code: 'NON_COMMERCIAL_LICENSE_BLOCKED',
          message: `Model ${input.model_id} (${input.weight_license}) is quarantined from commercial production`,
          retryable: false,
          correlation_id: correlationId,
        }),
      }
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
        event: createCloudEvent({ type: F79_EVENT_TYPE, source: '/tera-rj/r31/f79', tenantId: principal.tenantId, correlationId, subject: existing.id, data: existingPayload }),
      }
    }

    const lowVmaf = input.vmaf_score < 93
    const status = lowVmaf ? 'DEGRADED_FALLBACK' : 'COMPLETED'
    const unitCost = COST_PER_1K_BY_COMBO[input.deployment_combo] ?? 0.11
    const estCostUsd = Number(((input.files_processed / 1000) * unitCost).toFixed(4))
    const digest = sha256Hex(canonicalJson({ tenant: principal.tenantId, model: normalizedModel, license: normalizedLicense, combo: input.deployment_combo }))
    const sig = signModelLicense(digest)
    const payload: Record<string, unknown> = {
      contract: F79_CONTRACT,
      model_id: normalizedModel,
      weight_license: input.weight_license,
      commercial_safe: true,
      deployment_combo: input.deployment_combo,
      files_processed: input.files_processed,
      estimated_cost_usd: estCostUsd,
      vmaf_score: input.vmaf_score,
      crf_retune_required: lowVmaf,
      csam_screening_mode: 'deterministic-perceptual-hash-only',
      model_license_digest_sha256: digest,
      model_license_signature_hex: sig,
      actor_id: principal.actorId,
    }
    const now = new Date().toISOString()
    const payloadJson = canonicalJson(payload)
    const checksum = computeAuditChecksum(GENESIS, status, payloadJson)
    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: now, previous_checksum: GENESIS, checksum },
      { from: 'RECEIVED', to: status, timestamp: now, previous_checksum: checksum, checksum, reason: lowVmaf ? 'VMAF_BELOW_93_RETUNE' : 'COMMERCIAL_LICENSE_VERIFIED' },
    ]
    const record: PersistedStateRecord = {
      id: `f79_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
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
    this.spans.emit({ trace_id: correlationId, span_id: randomUUID(), tenant_id: principal.tenantId, operation: 'f79.create', duration_ms: Number((performance.now() - started).toFixed(2)), status: 'OK', timestamp: now })
    return {
      ok: true,
      statusCode: 201,
      record,
      payload,
      replayed: false,
      event: createCloudEvent({ type: F79_EVENT_TYPE, source: '/tera-rj/r31/f79', tenantId: principal.tenantId, correlationId, subject: record.id, data: payload }),
    }
  }

  listRecords(principal: VerifiedPrincipal, limit = 50): F79ServiceResult {
    return { ok: true, statusCode: 200, records: this.repo.listByTenant(principal.tenantId, limit) }
  }

  getRecord(principal: VerifiedPrincipal, id: string, correlationId = randomUUID()): F79ServiceResult {
    const rec = this.repo.findById(principal.tenantId, id)
    if (!rec) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Record not found', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, record: rec, payload: JSON.parse(rec.payload_json) as Record<string, unknown> }
  }

  updateRecord(principal: VerifiedPrincipal, rawBody: unknown, correlationId = randomUUID()): F79ServiceResult {
    const parsed = F79UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: parsed.error.issues.map((i) => i.message).join('; '), retryable: false, correlation_id: correlationId }) }
    }
    const existing = this.repo.findById(principal.tenantId, parsed.data.id)
    if (!existing) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Record not found', retryable: false, correlation_id: correlationId }) }
    }
    const current = JSON.parse(existing.payload_json) as Record<string, unknown>
    const nextVmaf = parsed.data.vmaf_score ?? Number(current.vmaf_score)
    const status = nextVmaf < 93 ? 'DEGRADED_FALLBACK' : 'COMPLETED'
    const nextPayload: Record<string, unknown> = {
      ...current,
      deployment_combo: parsed.data.deployment_combo ?? current.deployment_combo,
      vmaf_score: nextVmaf,
      crf_retune_required: nextVmaf < 93,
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

  deleteRecord(principal: VerifiedPrincipal, id: string, correlationId = randomUUID()): F79ServiceResult {
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Record not found or already deleted', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
