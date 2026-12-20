import { randomUUID, timingSafeEqual } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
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
  type PipelineStatus,
  type StateTransition,
} from '../../core/shared/r31_prod_kernel.ts'
import type { VerifiedPrincipal } from '../../server/utils/authGuard.ts'
import { getValidatedEnv } from '../../server/utils/env.ts'
import {
  F52CreateRequestSchema,
  F52UpdateRequestSchema,
  F52_CONTRACT_VERSION,
  F52_EVENT_SOURCE,
  F52_EVENT_TYPE,
  F52_TABLE_NAME,
  type F52TransferPayload,
} from './multicloud_s2s_copy_schema.ts'

export type F52ServiceResult<T> =
  | {
    ok: true
    statusCode: 200 | 201
    correlationId: string
    data: T
    event?: CloudEventEnvelope<Record<string, unknown>>
  }
  | {
    ok: false
    statusCode: 400 | 404 | 409 | 429 | 503
    correlationId: string
    error: ErrorEnvelope
  }

function isBlockedSsrfUrl(rawUrl: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return true
  }
  if (parsed.protocol !== 'https:') return true
  const host = parsed.hostname.toLowerCase()
  if (
    host === 'localhost'
    || host.startsWith('127.')
    || host.startsWith('10.')
    || host.startsWith('192.168.')
    || host.startsWith('169.254.')
  ) {
    return true
  }
  return false
}

function signS2sCopyReceipt(digest: string): string {
  const secret = getValidatedEnv().TERA_RJ_AUTH_SIGNING_SECRET
  return hmacSha256Hex(digest, secret)
}

export function verifyS2sCopyReceipt(digest: string, sigHex: string): boolean {
  const expected = signS2sCopyReceipt(digest)
  const actualBuf = Buffer.from(sigHex, 'hex')
  const expectedBuf = Buffer.from(expected, 'hex')
  if (actualBuf.length === 0 || actualBuf.length !== expectedBuf.length) {
    return false
  }
  return timingSafeEqual(actualBuf, expectedBuf)
}

export class MulticloudS2sCopyService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker()
  private readonly limiter = new TenantTokenBucketLimiter()
  private readonly spans = new OTelSpanRingBuffer()

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F52_TABLE_NAME)
  }

  getSpanBuffer(): OTelSpanRingBuffer {
    return this.spans
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F52ServiceResult<{ record: PersistedStateRecord; payload: F52TransferPayload; replayed: boolean }> {
    const tenantId = principal.tenantId
    const spanBase = {
      name: 'f52.s2s_copy.create',
      tenant_id: tenantId,
      correlation_id: correlationId,
      contract_version: F52_CONTRACT_VERSION,
    }

    if (this.breaker.getState(tenantId) === 'OPEN') {
      this.spans.emit({ ...spanBase, outcome: 'circuit_open' })
      return {
        ok: false,
        statusCode: 503,
        correlationId,
        error: createErrorEnvelope({
          code: 'CIRCUIT_OPEN',
          message: 'Tenant circuit breaker is open for S2S copy operations',
          retryable: true,
          correlation_id: correlationId,
        }),
      }
    }

    if (!this.limiter.consume(tenantId).allowed) {
      this.spans.emit({ ...spanBase, outcome: 'rate_limited' })
      return {
        ok: false,
        statusCode: 429,
        correlationId,
        error: createErrorEnvelope({
          code: 'RATE_LIMITED',
          message: 'Tenant token bucket exhausted for S2S copy operations',
          retryable: true,
          correlation_id: correlationId,
        }),
      }
    }

    const parsed = F52CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      this.spans.emit({ ...spanBase, outcome: 'validation_error' })
      return {
        ok: false,
        statusCode: 400,
        correlationId,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const input = parsed.data
    if (isBlockedSsrfUrl(input.source_url) || isBlockedSsrfUrl(input.dest_url)) {
      this.spans.emit({ ...spanBase, outcome: 'ssrf_blocked' })
      return {
        ok: false,
        statusCode: 400,
        correlationId,
        error: createErrorEnvelope({
          code: 'SSRF_BLOCKED',
          message: 'Both source_url and dest_url must use https and must not target private or loopback hosts',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const requestHash = sha256Hex(canonicalJson(input))
    const existing = this.repo.findByIdempotencyKey(tenantId, idempotencyKey)
    if (existing) {
      if (existing.request_hash !== requestHash) {
        this.spans.emit({ ...spanBase, outcome: 'idempotency_conflict' })
        return {
          ok: false,
          statusCode: 409,
          correlationId,
          error: createErrorEnvelope({
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'Idempotency key already used with a different request payload',
            retryable: false,
            correlation_id: correlationId,
          }),
        }
      }
      const existingPayload = JSON.parse(existing.payload_json) as F52TransferPayload
      const replayEvent = createCloudEvent<Record<string, unknown>>({
        type: F52_EVENT_TYPE,
        source: F52_EVENT_SOURCE,
        tenantId,
        correlationId,
        subject: existing.id,
        data: {
          contract_version: F52_CONTRACT_VERSION,
          id: existing.id,
          status: existing.status,
          replayed: true,
          transfer_digest: existingPayload.transfer_digest,
          receipt_signature: existingPayload.receipt_signature,
        },
      })
      this.spans.emit({ ...spanBase, outcome: 'replayed', record_id: existing.id })
      return {
        ok: true,
        statusCode: 200,
        correlationId,
        data: { record: existing, payload: existingPayload, replayed: true },
        event: replayEvent,
      }
    }

    const now = new Date().toISOString()
    const id = randomUUID()
    const oauthAutoRefreshed = input.token_expired === true
    const degradedFallbackUsed = oauthAutoRefreshed
    const status: PipelineStatus = oauthAutoRefreshed ? 'DEGRADED_FALLBACK' : 'PROCESSED'
    const slaOver2Gbps = input.throughput_gbps >= 2.0

    const digestInput = canonicalJson({
      id,
      tenant_id: tenantId,
      source_provider: input.source_provider,
      dest_provider: input.dest_provider,
      source_url: input.source_url,
      dest_url: input.dest_url,
      size_bytes: input.size_bytes,
      throughput_gbps: input.throughput_gbps,
      oauth_auto_refreshed: oauthAutoRefreshed,
    })
    const transferDigest = sha256Hex(digestInput)
    const receiptSignature = signS2sCopyReceipt(transferDigest)

    const payload: F52TransferPayload = {
      contract_version: F52_CONTRACT_VERSION,
      source_provider: input.source_provider,
      dest_provider: input.dest_provider,
      source_url: input.source_url,
      dest_url: input.dest_url,
      size_bytes: input.size_bytes,
      bytes_copied: oauthAutoRefreshed ? 0 : input.size_bytes,
      throughput_gbps: input.throughput_gbps,
      sla_over_2gbps: slaOver2Gbps,
      zero_disk_persistence: true,
      token_expired: input.token_expired,
      oauth_auto_refreshed: oauthAutoRefreshed,
      degraded_fallback_used: degradedFallbackUsed,
      transfer_digest: transferDigest,
      receipt_signature: receiptSignature,
      actor_id: principal.actorId,
      metadata: input.metadata ?? {},
    }

    const payloadJson = canonicalJson(payload)
    const genesisChecksum = sha256Hex(`genesis|${id}|${tenantId}`)
    const finalChecksum = computeAuditChecksum(genesisChecksum, `null->${status}`, payloadJson)
    const transition: StateTransition = {
      from: null,
      to: status,
      timestamp: now,
      previous_checksum: genesisChecksum,
      checksum: finalChecksum,
    }

    const record: PersistedStateRecord = {
      id,
      tenant_id: tenantId,
      idempotency_key: idempotencyKey,
      request_hash: requestHash,
      status,
      version: 1,
      payload_json: payloadJson,
      audit_checksum: finalChecksum,
      transitions: [transition],
      deleted_at: null,
      created_at: now,
      updated_at: now,
    }

    try {
      this.repo.insert(record)
      this.breaker.recordSuccess(tenantId)
    } catch {
      this.breaker.recordFailure(tenantId)
      this.spans.emit({ ...spanBase, outcome: 'persistence_error' })
      return {
        ok: false,
        statusCode: 503,
        correlationId,
        error: createErrorEnvelope({
          code: 'PERSISTENCE_ERROR',
          message: 'Failed to persist S2S copy transfer record',
          retryable: true,
          correlation_id: correlationId,
        }),
      }
    }

    const event = createCloudEvent<Record<string, unknown>>({
      type: F52_EVENT_TYPE,
      source: F52_EVENT_SOURCE,
      tenantId,
      correlationId,
      subject: id,
      data: {
        contract_version: F52_CONTRACT_VERSION,
        id,
        status,
        replayed: false,
        source_provider: payload.source_provider,
        dest_provider: payload.dest_provider,
        size_bytes: payload.size_bytes,
        throughput_gbps: payload.throughput_gbps,
        sla_over_2gbps: payload.sla_over_2gbps,
        zero_disk_persistence: true,
        oauth_auto_refreshed: payload.oauth_auto_refreshed,
        degraded_fallback_used: payload.degraded_fallback_used,
        transfer_digest: payload.transfer_digest,
        receipt_signature: payload.receipt_signature,
      },
    })

    this.spans.emit({ ...spanBase, outcome: 'created', record_id: id, status })
    return {
      ok: true,
      statusCode: 201,
      correlationId,
      data: { record, payload, replayed: false },
      event,
    }
  }

  listRecords(
    principal: VerifiedPrincipal,
    correlationId: string = randomUUID(),
  ): F52ServiceResult<{ records: Array<{ record: PersistedStateRecord; payload: F52TransferPayload }> }> {
    const records = this.repo.listByTenant(principal.tenantId)
    const hydrated = records.map((record) => ({
      record,
      payload: JSON.parse(record.payload_json) as F52TransferPayload,
    }))
    this.spans.emit({
      name: 'f52.s2s_copy.list',
      tenant_id: principal.tenantId,
      correlation_id: correlationId,
      count: hydrated.length,
    })
    return {
      ok: true,
      statusCode: 200,
      correlationId,
      data: { records: hydrated },
    }
  }

  getRecord(
    principal: VerifiedPrincipal,
    id: string,
    correlationId: string = randomUUID(),
  ): F52ServiceResult<{ record: PersistedStateRecord; payload: F52TransferPayload }> {
    const record = this.repo.findById(principal.tenantId, id)
    if (!record) {
      return {
        ok: false,
        statusCode: 404,
        correlationId,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: `S2S copy record '${id}' not found`,
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    const payload = JSON.parse(record.payload_json) as F52TransferPayload
    this.spans.emit({
      name: 'f52.s2s_copy.get',
      tenant_id: principal.tenantId,
      correlation_id: correlationId,
      record_id: id,
    })
    return {
      ok: true,
      statusCode: 200,
      correlationId,
      data: { record, payload },
    }
  }

  updateRecord(
    principal: VerifiedPrincipal,
    id: string,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F52ServiceResult<{ record: PersistedStateRecord; payload: F52TransferPayload }> {
    const tenantId = principal.tenantId
    if (!this.limiter.consume(tenantId).allowed) {
      return {
        ok: false,
        statusCode: 429,
        correlationId,
        error: createErrorEnvelope({
          code: 'RATE_LIMITED',
          message: 'Tenant token bucket exhausted for S2S copy updates',
          retryable: true,
          correlation_id: correlationId,
        }),
      }
    }

    const parsed = F52UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        correlationId,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const existing = this.repo.findById(tenantId, id)
    if (!existing) {
      return {
        ok: false,
        statusCode: 404,
        correlationId,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: `S2S copy record '${id}' not found`,
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const input = parsed.data
    const prevPayload = JSON.parse(existing.payload_json) as F52TransferPayload
    const nextStatus: PipelineStatus = input.status ?? existing.status
    const nextPayload: F52TransferPayload = {
      ...prevPayload,
      bytes_copied: input.bytes_copied ?? prevPayload.bytes_copied,
      degraded_fallback_used: nextStatus === 'DEGRADED_FALLBACK' ? true : prevPayload.degraded_fallback_used,
      metadata: input.metadata ? { ...prevPayload.metadata, ...input.metadata } : prevPayload.metadata,
    }
    const nextPayloadJson = canonicalJson(nextPayload)
    const now = new Date().toISOString()
    const nextChecksum = computeAuditChecksum(
      existing.audit_checksum,
      `${existing.status}->${nextStatus}`,
      nextPayloadJson,
    )
    const transition: StateTransition = {
      from: existing.status,
      to: nextStatus,
      timestamp: now,
      previous_checksum: existing.audit_checksum,
      checksum: nextChecksum,
    }

    const updateRes = this.repo.updateOptimistic(tenantId, id, input.expected_version, {
      status: nextStatus,
      payload_json: nextPayloadJson,
      audit_checksum: nextChecksum,
      transitions: [...existing.transitions, transition],
      updated_at: now,
    })

    if (!updateRes.ok) {
      const isConflict = updateRes.reason === 'VERSION_CONFLICT'
      return {
        ok: false,
        statusCode: isConflict ? 409 : 404,
        correlationId,
        error: createErrorEnvelope({
          code: isConflict ? 'VERSION_CONFLICT' : 'NOT_FOUND',
          message: isConflict
            ? `Expected version ${input.expected_version} does not match current version ${existing.version}`
            : `S2S copy record '${id}' not found`,
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const event = createCloudEvent<Record<string, unknown>>({
      type: F52_EVENT_TYPE,
      source: F52_EVENT_SOURCE,
      tenantId,
      correlationId,
      subject: id,
      data: {
        contract_version: F52_CONTRACT_VERSION,
        id,
        status: updateRes.record.status,
        version: updateRes.record.version,
        bytes_copied: nextPayload.bytes_copied,
        transfer_digest: nextPayload.transfer_digest,
        receipt_signature: nextPayload.receipt_signature,
      },
    })

    this.spans.emit({
      name: 'f52.s2s_copy.update',
      tenant_id: tenantId,
      correlation_id: correlationId,
      record_id: id,
      version: updateRes.record.version,
    })
    return {
      ok: true,
      statusCode: 200,
      correlationId,
      data: { record: updateRes.record, payload: nextPayload },
      event,
    }
  }

  deleteRecord(
    principal: VerifiedPrincipal,
    id: string,
    correlationId: string = randomUUID(),
  ): F52ServiceResult<{ deleted: true; id: string }> {
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return {
        ok: false,
        statusCode: 404,
        correlationId,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: `S2S copy record '${id}' not found`,
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const event = createCloudEvent<Record<string, unknown>>({
      type: F52_EVENT_TYPE,
      source: F52_EVENT_SOURCE,
      tenantId: principal.tenantId,
      correlationId,
      subject: id,
      data: {
        contract_version: F52_CONTRACT_VERSION,
        id,
        deleted: true,
      },
    })

    this.spans.emit({
      name: 'f52.s2s_copy.delete',
      tenant_id: principal.tenantId,
      correlation_id: correlationId,
      record_id: id,
    })
    return {
      ok: true,
      statusCode: 200,
      correlationId,
      data: { deleted: true, id },
      event,
    }
  }
}
