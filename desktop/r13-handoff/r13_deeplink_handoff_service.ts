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
  type PipelineStatus,
  type StateTransition,
} from '../../core/shared/r31_prod_kernel.ts'
import {
  F55_CONTRACT,
  F55_EVENT_TYPE,
  F55_STATE_TABLE,
  F55CreateRequestSchema,
  F55UpdateRequestSchema,
} from './r13_deeplink_handoff_schema.ts'

export interface F55ServiceResult {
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

function signManifestDigest(manifestDigest: string): string {
  return hmacSha256Hex(manifestDigest, getValidatedEnv().TERA_RJ_AUTH_SIGNING_SECRET)
}

export function verifyDeeplinkSignature(manifestDigest: string, sigHex: string): boolean {
  const expected = Buffer.from(signManifestDigest(manifestDigest), 'hex')
  const provided = Buffer.from(sigHex, 'hex')
  if (expected.length === 0 || expected.length !== provided.length) return false
  return timingSafeEqual(expected, provided)
}

export class R13DeeplinkHandoffService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
  private readonly limiter = new TenantTokenBucketLimiter(100, 20)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F55_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F55ServiceResult {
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

    const parsed = F55CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid R13 deep-link handoff payload',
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
            message: 'Idempotency-Key already used with different payload',
            retryable: false,
            correlation_id: correlationId,
          }),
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

    const nowMs = Date.now()
    const nowIso = new Date(nowMs).toISOString()
    const expEpoch = Math.floor(nowMs / 1000) + input.token_ttl_seconds
    const id = `f55_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const manifestDigest = sha256Hex(
      `${id}:${principal.tenantId}:${input.bundle_name}:${input.file_count}:${input.total_bytes}:${expEpoch}`,
    )
    const signatureHex = signManifestDigest(manifestDigest)
    const deeplinkUrl = `ghostdl://handoff?id=${id}&exp=${expEpoch}&sig=${signatureHex}`
    const fallbackToWebTus = !input.r13_installed
    const handoffMode = fallbackToWebTus ? 'web-tus-fallback' : 'ghostdl-r13'
    const degradedFallbackUsed = fallbackToWebTus || this.breaker.getState(principal.tenantId) === 'OPEN'
    const status: PipelineStatus = fallbackToWebTus ? 'DEGRADED_FALLBACK' : 'VALIDATED'
    const slaUnder1s = input.handoff_latency_ms < 1000

    const payload: Record<string, unknown> = {
      contract: F55_CONTRACT,
      bundle_name: input.bundle_name,
      file_count: input.file_count,
      total_bytes: input.total_bytes,
      r13_installed: input.r13_installed,
      token_ttl_seconds: input.token_ttl_seconds,
      expires_at_epoch: expEpoch,
      handoff_latency_ms: input.handoff_latency_ms,
      sla_under_1s: slaUnder1s,
      handoff_mode: handoffMode,
      degraded_fallback_used: degradedFallbackUsed,
      manifest_digest_sha256: manifestDigest,
      signature_hex: signatureHex,
      deeplink_url: deeplinkUrl,
      metadata: input.metadata ?? {},
    }

    const payloadJson = canonicalJson(payload)
    const c1 = computeAuditChecksum(GENESIS, 'RECEIVED', payloadJson)
    const c2 = computeAuditChecksum(c1, status, payloadJson)
    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: nowIso, previous_checksum: GENESIS, checksum: c1 },
      {
        from: 'RECEIVED',
        to: status,
        timestamp: nowIso,
        previous_checksum: c1,
        checksum: c2,
        reason: fallbackToWebTus ? 'r13_not_installed_web_tus_fallback' : 'ghostdl_deeplink_signed',
      },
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
      source: '/tera-rj/desktop/r13-handoff',
      type: F55_EVENT_TYPE,
      subject: id,
      tenantId: principal.tenantId,
      correlationId,
      data: {
        id,
        bundle_name: input.bundle_name,
        file_count: input.file_count,
        total_bytes: input.total_bytes,
        handoff_mode: handoffMode,
        degraded_fallback_used: degradedFallbackUsed,
        sla_under_1s: slaUnder1s,
        expires_at_epoch: expEpoch,
      },
    })

    this.spans.emit({
      name: 'f55.createOrReplay',
      tenant_id: principal.tenantId,
      duration_ms: performance.now() - started,
      status: 'ok',
    })

    return { ok: true, statusCode: 201, record, payload, event, replayed: false }
  }

  listRecords(principal: VerifiedPrincipal): F55ServiceResult {
    return { ok: true, statusCode: 200, records: this.repo.listByTenant(principal.tenantId, 50) }
  }

  getRecord(
    principal: VerifiedPrincipal,
    id: string,
    correlationId: string = randomUUID(),
  ): F55ServiceResult {
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return {
        ok: false,
        statusCode: 403,
        error: createErrorEnvelope({
          code: 'TENANT_MISMATCH',
          message: 'Forbidden',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    const record = this.repo.findById(principal.tenantId, id)
    if (!record || record.deleted_at) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'R13 deep-link handoff not found',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    return { ok: true, statusCode: 200, record, payload: JSON.parse(record.payload_json) as Record<string, unknown> }
  }

  updateRecord(
    principal: VerifiedPrincipal,
    id: string,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F55ServiceResult {
    const parsed = F55UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid R13 deep-link handoff update',
          retryable: false,
          correlation_id: correlationId,
          details: { issues: parsed.error.issues },
        }),
      }
    }

    const existing = this.repo.findById(principal.tenantId, id)
    if (!existing || existing.deleted_at) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'R13 deep-link handoff not found',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const input = parsed.data
    const prev = JSON.parse(existing.payload_json) as Record<string, unknown>
    const nextR13Installed = input.r13_installed ?? Boolean(prev.r13_installed ?? true)
    const fallbackToWebTus = !nextR13Installed
    const handoffMode = fallbackToWebTus ? 'web-tus-fallback' : 'ghostdl-r13'
    const degradedFallbackUsed = fallbackToWebTus || input.status === 'DEGRADED_FALLBACK'
    const nextStatus: PipelineStatus = input.status ?? (fallbackToWebTus ? 'DEGRADED_FALLBACK' : 'PROCESSED')

    const nextPayload: Record<string, unknown> = {
      ...prev,
      r13_installed: nextR13Installed,
      handoff_mode: handoffMode,
      degraded_fallback_used: degradedFallbackUsed,
      metadata: input.metadata ?? prev.metadata ?? {},
    }

    const nowIso = new Date().toISOString()
    const nextJson = canonicalJson(nextPayload)
    const checksum = computeAuditChecksum(existing.audit_checksum, nextStatus, nextJson)
    const nextTransitions: StateTransition[] = [
      ...existing.transitions,
      {
        from: existing.status,
        to: nextStatus,
        timestamp: nowIso,
        previous_checksum: existing.audit_checksum,
        checksum,
        reason: fallbackToWebTus ? 'r13_not_installed_web_tus_fallback' : 'handoff_updated',
      },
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
          message: updated.reason === 'VERSION_CONFLICT' ? 'Version mismatch' : 'R13 deep-link handoff not found',
          retryable: updated.reason === 'VERSION_CONFLICT',
          correlation_id: correlationId,
        }),
      }
    }

    return { ok: true, statusCode: 200, record: updated.record, payload: nextPayload }
  }

  deleteRecord(
    principal: VerifiedPrincipal,
    id: string,
    correlationId: string = randomUUID(),
  ): F55ServiceResult {
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'R13 deep-link handoff not found',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
