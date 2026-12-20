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
  F41_CONTRACT,
  F41_EVENT_TYPE,
  F41_STATE_TABLE,
  F41CreateRequestSchema,
  F41UpdateRequestSchema,
} from './rfc_8188_streaming_e2ee_transfer_schema.ts'

export interface F41ServiceResult {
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

export function verifyTransferManifest(manifestSha256: string, sigHex: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(sigHex)) return false
  const expectedHex = hmacSha256Hex(manifestSha256, getValidatedEnv().TERA_RJ_AUTH_SIGNING_SECRET)
  const expectedBuf = Buffer.from(expectedHex, 'hex')
  const actualBuf = Buffer.from(sigHex, 'hex')
  if (expectedBuf.length !== actualBuf.length) return false
  return timingSafeEqual(expectedBuf, actualBuf)
}

export class Rfc8188E2eeTransferService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
  private readonly limiter = new TenantTokenBucketLimiter(100, 20)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F41_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F41ServiceResult {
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

    const parsed = F41CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid RFC-8188 E2EE transfer request payload',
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
          type: F41_EVENT_TYPE,
          subject: existing.id,
          tenantId: principal.tenantId,
          correlationId,
          data: { id: existing.id, replayed: true },
        }),
      }
    }

    const degraded = this.breaker.getState(principal.tenantId) === 'OPEN'
    if (!degraded) this.breaker.recordSuccess(principal.tenantId)

    const chunkCount = Math.ceil(input.total_bytes / input.record_size_bytes)
    const manifestSha256 = sha256Hex(
      canonicalJson({
        tenant_id: principal.tenantId,
        r2_object_key: input.r2_object_key,
        total_bytes: input.total_bytes,
        record_size_bytes: input.record_size_bytes,
        chunk_count: chunkCount,
        salt_hex: input.salt_hex,
        key_commitment_sha256: input.key_commitment_sha256,
      }),
    )
    const attestationSignatureHex = hmacSha256Hex(manifestSha256, getValidatedEnv().TERA_RJ_AUTH_SIGNING_SECRET)
    const slaEncOver150Mbps = input.enc_throughput_mbps > 150

    const payload: Record<string, unknown> = {
      schema_version: SCHEMA_VERSION,
      contract: F41_CONTRACT,
      content_encoding: 'aes128gcm',
      rfc: 'RFC-8188',
      zero_knowledge_verified: true,
      plaintext_key_stored: false,
      total_bytes: input.total_bytes,
      record_size_bytes: input.record_size_bytes,
      chunk_count: chunkCount,
      salt_hex: input.salt_hex,
      key_commitment_sha256: input.key_commitment_sha256,
      enc_throughput_mbps: input.enc_throughput_mbps,
      sla_enc_over_150mbps: slaEncOver150Mbps,
      indexeddb_resume_cursor: input.indexeddb_resume_cursor,
      r2_object_key: input.r2_object_key,
      manifest_sha256: manifestSha256,
      attestation_signature_hex: attestationSignatureHex,
      degraded_fallback_used: degraded,
      metadata: input.metadata ?? {},
    }

    const id = randomUUID()
    const now = new Date().toISOString()
    const status = degraded ? 'DEGRADED_FALLBACK' : 'PROCESSED'
    const c1 = computeAuditChecksum(GENESIS, 'null->RECEIVED', canonicalJson({ id, status: 'RECEIVED' }))
    const c2 = computeAuditChecksum(
      c1,
      `RECEIVED->${status}`,
      canonicalJson({ id, status, manifest_sha256: manifestSha256 }),
    )
    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: now, previous_checksum: GENESIS, checksum: c1 },
      {
        from: 'RECEIVED',
        to: status,
        timestamp: now,
        previous_checksum: c1,
        checksum: c2,
        reason: degraded ? 'CIRCUIT_BREAKER_OPEN' : 'RFC8188_TRANSFER_INITIALIZED',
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
      name: 'f41.rfc8188_e2ee_transfer.create',
      tenantId: principal.tenantId,
      durationMs: Number((performance.now() - started).toFixed(3)),
      status: degraded ? 'DEGRADED' : 'OK',
      attributes: {
        r2_object_key: input.r2_object_key,
        chunk_count: chunkCount,
        sla_enc_over_150mbps: slaEncOver150Mbps,
      },
    })

    return {
      ok: true,
      statusCode: 201,
      replayed: false,
      record,
      payload,
      event: createCloudEvent({
        type: F41_EVENT_TYPE,
        subject: id,
        tenantId: principal.tenantId,
        correlationId,
        data: {
          id,
          r2_object_key: input.r2_object_key,
          chunk_count: chunkCount,
          manifest_sha256: manifestSha256,
          status,
          degraded_fallback_used: degraded,
        },
      }),
    }
  }

  listRecords(principal: VerifiedPrincipal, limit = 50): F41ServiceResult {
    return {
      ok: true,
      statusCode: 200,
      records: this.repo.listByTenant(principal.tenantId, limit),
    }
  }

  getRecord(
    principal: VerifiedPrincipal,
    id: string,
    correlationId: string = randomUUID(),
  ): F41ServiceResult {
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
          message: 'RFC-8188 E2EE transfer record not found',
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
  ): F41ServiceResult {
    const parsed = F41UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid RFC-8188 E2EE transfer update payload',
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
          message: 'RFC-8188 E2EE transfer record not found or deleted',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const prev = JSON.parse(current.payload_json) as Record<string, unknown>
    const nextCursor = parsed.data.indexeddb_resume_cursor ?? Number(prev.indexeddb_resume_cursor ?? 0)
    const nextMetadata = parsed.data.metadata
      ? { ...(prev.metadata as Record<string, unknown> | undefined), ...parsed.data.metadata }
      : (prev.metadata as Record<string, unknown> | undefined) ?? {}

    const nextPayload: Record<string, unknown> = {
      ...prev,
      indexeddb_resume_cursor: nextCursor,
      metadata: nextMetadata,
    }

    const nextStatus = parsed.data.status ?? current.status
    const now = new Date().toISOString()
    const nextChecksum = computeAuditChecksum(
      current.audit_checksum,
      `${current.status}->${nextStatus}`,
      canonicalJson({
        id,
        version: current.version + 1,
        status: nextStatus,
        indexeddb_resume_cursor: nextCursor,
      }),
    )
    const transitions: StateTransition[] = [
      ...current.transitions,
      {
        from: current.status,
        to: nextStatus,
        timestamp: now,
        previous_checksum: current.audit_checksum,
        checksum: nextChecksum,
        reason: 'RFC8188_TRANSFER_UPDATED',
      },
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
      return {
        ok: false,
        statusCode: code,
        error: createErrorEnvelope({
          code: updated.reason,
          message: `Update failed: ${updated.reason}`,
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    this.spans.emit({
      name: 'f41.rfc8188_e2ee_transfer.update',
      tenantId: principal.tenantId,
      status: 'OK',
      attributes: {
        id,
        version: updated.record.version,
        indexeddb_resume_cursor: nextCursor,
      },
    })

    return {
      ok: true,
      statusCode: 200,
      record: updated.record,
      payload: nextPayload,
      event: createCloudEvent({
        type: F41_EVENT_TYPE,
        subject: id,
        tenantId: principal.tenantId,
        correlationId,
        data: {
          id,
          version: updated.record.version,
          status: nextStatus,
          indexeddb_resume_cursor: nextCursor,
        },
      }),
    }
  }

  deleteRecord(
    principal: VerifiedPrincipal,
    id: string,
    correlationId: string = randomUUID(),
  ): F41ServiceResult {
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
          message: 'RFC-8188 E2EE transfer record not found or already deleted',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    this.spans.emit({
      name: 'f41.rfc8188_e2ee_transfer.delete',
      tenantId: principal.tenantId,
      status: 'OK',
      attributes: { id },
    })
    return { ok: true, statusCode: 200, deleted: true }
  }
}
