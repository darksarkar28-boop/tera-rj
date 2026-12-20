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
  F65CreateRequestSchema,
  F65UpdateRequestSchema,
  F65_CONTRACT,
  F65_EVENT_TYPE,
  F65_STATE_TABLE,
} from './dmca_safeharbor_ledger_schema.ts'

export interface F65ServiceResult {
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

function signDmcaLedger(digest: string): string {
  return hmacSha256Hex(digest, getValidatedEnv().TERA_RJ_AUTH_SIGNING_SECRET)
}

export function verifyDmcaLedgerProof(digest: string, sigHex: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(digest) || !/^[a-f0-9]{64}$/i.test(sigHex)) return false
  const expected = signDmcaLedger(digest)
  const a = Buffer.from(expected, 'hex')
  const b = Buffer.from(sigHex.toLowerCase(), 'hex')
  return a.length === b.length && timingSafeEqual(a, b)
}

export class DmcaSafeHarborLedgerService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000)
  private readonly bucket = new TenantTokenBucketLimiter(60, 120)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F65_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F65ServiceResult {
    const started = performance.now()
    const cleanKey = (idempotencyKey ?? '').trim()
    if (!cleanKey) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'MISSING_IDEMPOTENCY_KEY', message: 'Idempotency-Key header is required', retryable: false, correlation_id: correlationId }) }
    }
    if (!this.bucket.consume(principal.tenantId).allowed) {
      return { ok: false, statusCode: 429, error: createErrorEnvelope({ code: 'RATE_LIMITED', message: 'Tenant rate limit exceeded', retryable: true, correlation_id: correlationId }) }
    }
    const parsed = F65CreateRequestSchema.safeParse(rawBody)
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
        event: createCloudEvent({ type: F65_EVENT_TYPE, source: '/tera-rj/r31/f65', tenantId: principal.tenantId, correlationId, subject: existing.id, data: existingPayload }),
      }
    }

    const id = `f65_${randomUUID()}`
    const now = new Date().toISOString()
    const strikeCount = input.prior_strikes + 1
    const repeatOffenderFlagged = strikeCount >= 3
    const degradedFallback = this.breaker.getState(principal.tenantId) === 'OPEN'
    const status = (degradedFallback ? 'DEGRADED_FALLBACK' : 'PROCESSED') as 'DEGRADED_FALLBACK' | 'PROCESSED'
    const ledgerDigest = sha256Hex(canonicalJson({
      id,
      uploader_account_id: input.uploader_account_id,
      content_sha256: input.content_sha256.toLowerCase(),
      strike_count: strikeCount,
      fsm_state: 'NOTICE_RECEIVED',
      tenant_id: principal.tenantId,
    }))
    const payload: Record<string, unknown> = {
      contract: F65_CONTRACT,
      id,
      claimant_name: input.claimant_name,
      claimant_email: input.claimant_email,
      uploader_account_id: input.uploader_account_id,
      content_sha256: input.content_sha256.toLowerCase(),
      hash_blocklisted: true,
      fsm_state: 'NOTICE_RECEIVED',
      strike_count: strikeCount,
      repeat_offender_flagged: repeatOffenderFlagged,
      statute_reference: input.statute_reference,
      takedown_minutes: input.takedown_minutes,
      sla_takedown_under_15m: input.takedown_minutes < 15,
      degraded_fallback_used: degradedFallback,
      ledger_digest_sha256: ledgerDigest,
      ledger_signature_hex: signDmcaLedger(ledgerDigest),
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
    this.spans.emit({ trace_id: correlationId, span_id: randomUUID(), tenant_id: principal.tenantId, operation: 'f65.create', duration_ms: Number((performance.now() - started).toFixed(2)), status: 'OK', timestamp: now })
    return {
      ok: true,
      statusCode: 201,
      record,
      payload,
      replayed: false,
      event: createCloudEvent({ type: F65_EVENT_TYPE, source: '/tera-rj/r31/f65', tenantId: principal.tenantId, correlationId, subject: id, data: payload }),
    }
  }

  listRecords(principal: VerifiedPrincipal): F65ServiceResult {
    return { ok: true, statusCode: 200, records: this.repo.listByTenant(principal.tenantId) }
  }

  getRecord(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F65ServiceResult {
    const rec = this.repo.findById(principal.tenantId, id)
    if (!rec) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'DMCA notice not found', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, record: rec, payload: JSON.parse(rec.payload_json) as Record<string, unknown> }
  }

  updateRecord(principal: VerifiedPrincipal, id: string, rawBody: unknown, correlationId: string = randomUUID()): F65ServiceResult {
    const parsed = F65UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: parsed.error.issues.map((i) => i.message).join('; '), retryable: false, correlation_id: correlationId }) }
    }
    const existing = this.repo.findById(principal.tenantId, id)
    if (!existing) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'DMCA notice not found', retryable: false, correlation_id: correlationId }) }
    }
    if (existing.version !== parsed.data.expected_version) {
      return { ok: false, statusCode: 409, error: createErrorEnvelope({ code: 'VERSION_CONFLICT', message: 'Optimistic lock version mismatch', retryable: false, correlation_id: correlationId }) }
    }
    const current = JSON.parse(existing.payload_json) as Record<string, unknown>
    const curFsm = String(current.fsm_state ?? 'NOTICE_RECEIVED')
    let nextFsm = curFsm
    let hashBlocklisted = Boolean(current.hash_blocklisted)

    if (parsed.data.fsm_action === 'execute_takedown') {
      nextFsm = 'TAKEDOWN_EXECUTED'
      hashBlocklisted = true
    } else if (parsed.data.fsm_action === 'file_counter_notice') {
      if (curFsm !== 'TAKEDOWN_EXECUTED') {
        return { ok: false, statusCode: 409, error: createErrorEnvelope({ code: 'INVALID_FSM_TRANSITION', message: 'Counter-notice can only be filed after TAKEDOWN_EXECUTED', retryable: false, correlation_id: correlationId }) }
      }
      nextFsm = 'COUNTER_NOTICE_FILED'
    } else if (parsed.data.fsm_action === 'restore_content') {
      if (curFsm !== 'COUNTER_NOTICE_FILED') {
        return { ok: false, statusCode: 409, error: createErrorEnvelope({ code: 'INVALID_FSM_TRANSITION', message: 'Content can only be restored after COUNTER_NOTICE_FILED', retryable: false, correlation_id: correlationId }) }
      }
      nextFsm = 'RESTORED'
      hashBlocklisted = false
    }

    const now = new Date().toISOString()
    const nextStatus = (nextFsm === 'TAKEDOWN_EXECUTED' || nextFsm === 'RESTORED' ? 'COMPLETED' : 'PROCESSED') as 'COMPLETED' | 'PROCESSED'
    const nextDigest = sha256Hex(canonicalJson({
      id,
      uploader_account_id: current.uploader_account_id,
      content_sha256: current.content_sha256,
      strike_count: current.strike_count,
      fsm_state: nextFsm,
      tenant_id: principal.tenantId,
    }))
    const nextPayload: Record<string, unknown> = {
      ...current,
      fsm_state: nextFsm,
      hash_blocklisted: hashBlocklisted,
      last_reason: parsed.data.reason ?? current.last_reason ?? null,
      ledger_digest_sha256: nextDigest,
      ledger_signature_hex: signDmcaLedger(nextDigest),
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
      return { ok: false, statusCode: updated.reason === 'VERSION_CONFLICT' ? 409 : 404, error: createErrorEnvelope({ code: updated.reason, message: 'Failed to update DMCA ledger', retryable: false, correlation_id: correlationId }) }
    }
    return {
      ok: true,
      statusCode: 200,
      record: updated.record,
      payload: nextPayload,
      event: createCloudEvent({ type: F65_EVENT_TYPE, source: '/tera-rj/r31/f65', tenantId: principal.tenantId, correlationId, subject: id, data: nextPayload }),
    }
  }

  deleteRecord(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F65ServiceResult {
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'DMCA notice not found', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
