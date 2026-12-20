import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { VerifiedPrincipal } from '../../server/utils/authGuard.ts'
import {
  canonicalJson,
  computeAuditChecksum,
  createCloudEvent,
  createErrorEnvelope,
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
  F16_CONTRACT,
  F16_EVENT_TYPE,
  F16_STATE_TABLE,
  F16CreateRequestSchema,
  F16UpdateRequestSchema,
} from './frozen_v1_0_openapi_grpc_typed_client_sdks_schema.ts'

export interface F16ServiceResult {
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

function computeManifestChecksum(input: {
  sdk_language: string
  spec_version: string
  spec_sha256: string
  transport: string
  scopes: string[]
}): string {
  const manifest = canonicalJson({
    contract: F16_CONTRACT,
    sdk_language: input.sdk_language,
    spec_version: input.spec_version,
    spec_sha256: input.spec_sha256,
    transport: input.transport,
    scopes: [...input.scopes].sort(),
  })
  return createHash('sha256').update(manifest).digest('hex')
}

function computeGrantFingerprint(
  tenantId: string,
  idempotencyKey: string,
  grantLabel: string,
  manifestChecksum: string,
): string {
  const seed = canonicalJson({
    tenant_id: tenantId,
    idempotency_key: idempotencyKey,
    grant_label: grantLabel,
    manifest_checksum_sha256: manifestChecksum,
  })
  return sha256Hex(seed)
}

export class FrozenSdkContractService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
  private readonly limiter = new TenantTokenBucketLimiter(100, 20)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F16_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F16ServiceResult {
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
    const parsed = F16CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid frozen SDK grant payload',
          retryable: false,
          correlation_id: correlationId,
          details: { issues: parsed.error.issues },
        }),
      }
    }

    const input = parsed.data
    const normalizedScopes = [...new Set(input.scopes)].sort()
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
          type: F16_EVENT_TYPE,
          subject: existing.id,
          tenantId: principal.tenantId,
          correlationId,
          data: { id: existing.id, replayed: true },
        }),
      }
    }

    const degraded = input.simulate_pool_degraded || this.breaker.getState(principal.tenantId) === 'OPEN'
    if (input.simulate_pool_degraded) this.breaker.recordFailure(principal.tenantId)
    else if (!degraded) this.breaker.recordSuccess(principal.tenantId)

    const manifestChecksum = computeManifestChecksum({
      sdk_language: input.sdk_language,
      spec_version: input.spec_version,
      spec_sha256: input.spec_sha256,
      transport: input.transport,
      scopes: normalizedScopes,
    })
    const grantKeyFingerprint = computeGrantFingerprint(
      principal.tenantId,
      cleanKey,
      input.grant_label,
      manifestChecksum,
    )
    const validationLatencyMs = Number((performance.now() - started).toFixed(3))
    const payload: Record<string, unknown> = {
      schema_version: SCHEMA_VERSION,
      contract: F16_CONTRACT,
      sdk_language: input.sdk_language,
      spec_version: input.spec_version,
      spec_sha256: input.spec_sha256,
      transport: input.transport,
      scopes: normalizedScopes,
      grant_label: input.grant_label,
      grant_key_prefix: `f16_${grantKeyFingerprint.slice(0, 12)}`,
      grant_key_fingerprint_sha256: grantKeyFingerprint,
      sdk_manifest_checksum_sha256: manifestChecksum,
      revoked: false,
      validation_latency_ms: validationLatencyMs,
      degraded_fallback_used: degraded,
      ...(degraded ? { fallback_code: 'OWN18_PROVIDER_UNAVAILABLE' } : {}),
    }

    const payloadJson = canonicalJson(payload)
    const status = degraded ? 'DEGRADED_FALLBACK' : 'PROCESSED'
    const c1 = computeAuditChecksum(GENESIS, 'INIT->RECEIVED', payloadJson)
    const c2 = computeAuditChecksum(c1, `RECEIVED->${status}`, payloadJson)
    const ts = new Date().toISOString()
    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: ts, previous_checksum: GENESIS, checksum: c1 },
      {
        from: 'RECEIVED',
        to: status,
        timestamp: ts,
        previous_checksum: c1,
        checksum: c2,
        ...(degraded ? { reason: 'OWN18_PROVIDER_UNAVAILABLE' } : {}),
      },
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
    this.spans.emit({
      op: 'f16.sdk_grant.issue',
      tenant_id: principal.tenantId,
      sdk_language: input.sdk_language,
      transport: input.transport,
      validation_latency_ms: validationLatencyMs,
      degraded,
    })
    return {
      ok: true,
      statusCode: 201,
      replayed: false,
      record,
      payload,
      event: createCloudEvent({
        type: F16_EVENT_TYPE,
        subject: record.id,
        tenantId: principal.tenantId,
        correlationId,
        data: {
          id: record.id,
          sdk_language: input.sdk_language,
          spec_version: input.spec_version,
          transport: input.transport,
          grant_key_fingerprint_sha256: grantKeyFingerprint,
          sdk_manifest_checksum_sha256: manifestChecksum,
          status,
        },
      }),
    }
  }

  getOrList(principal: VerifiedPrincipal, id?: string): F16ServiceResult {
    if (id) {
      const found = this.repo.findById(principal.tenantId, id, false)
      if (!found) {
        const owner = this.repo.findOwnerTenant(id)
        if (owner && owner !== principal.tenantId) {
          return {
            ok: false,
            statusCode: 403,
            error: createErrorEnvelope({
              code: 'TENANT_MISMATCH',
              message: 'Cross-tenant access denied',
              retryable: false,
              correlation_id: randomUUID(),
            }),
          }
        }
        return {
          ok: false,
          statusCode: 404,
          error: createErrorEnvelope({
            code: 'NOT_FOUND',
            message: 'SDK grant not found',
            retryable: false,
            correlation_id: randomUUID(),
          }),
        }
      }
      return {
        ok: true,
        statusCode: 200,
        record: found,
        payload: JSON.parse(found.payload_json) as Record<string, unknown>,
      }
    }
    return { ok: true, statusCode: 200, records: this.repo.listByTenant(principal.tenantId, 50) }
  }

  updateGrant(
    principal: VerifiedPrincipal,
    id: string,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F16ServiceResult {
    const parsed = F16UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid SDK grant update payload',
          retryable: false,
          correlation_id: correlationId,
          details: { issues: parsed.error.issues },
        }),
      }
    }
    const existing = this.repo.findById(principal.tenantId, id, false)
    if (!existing) {
      const owner = this.repo.findOwnerTenant(id)
      if (owner && owner !== principal.tenantId) {
        return {
          ok: false,
          statusCode: 403,
          error: createErrorEnvelope({
            code: 'TENANT_MISMATCH',
            message: 'Cross-tenant access denied',
            retryable: false,
            correlation_id: correlationId,
          }),
        }
      }
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'SDK grant not found',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    const input = parsed.data
    if (existing.version !== input.expected_version) {
      return {
        ok: false,
        statusCode: 409,
        error: createErrorEnvelope({
          code: 'VERSION_CONFLICT',
          message: `Expected version ${input.expected_version} but current is ${existing.version}`,
          retryable: true,
          correlation_id: correlationId,
        }),
      }
    }

    const current = JSON.parse(existing.payload_json) as Record<string, unknown>
    const nextSpecVersion = input.spec_version ?? (current.spec_version as string)
    const nextSpecSha256 = input.spec_sha256 ?? (current.spec_sha256 as string)
    const nextRevoked = input.revoke_grant ?? (current.revoked === true)
    const nextManifestChecksum = computeManifestChecksum({
      sdk_language: current.sdk_language as string,
      spec_version: nextSpecVersion,
      spec_sha256: nextSpecSha256,
      transport: current.transport as string,
      scopes: Array.isArray(current.scopes) ? (current.scopes as string[]) : [],
    })
    const nextPayload: Record<string, unknown> = {
      ...current,
      spec_version: nextSpecVersion,
      spec_sha256: nextSpecSha256,
      sdk_manifest_checksum_sha256: nextManifestChecksum,
      revoked: nextRevoked,
      updated_by: principal.actorId,
      ...(nextRevoked ? { revoked_at: new Date().toISOString() } : {}),
    }
    const payloadJson = canonicalJson(nextPayload)
    const now = new Date().toISOString()
    const nextStatus = nextRevoked ? 'FAILED' : input.status ?? 'COMPLETED'
    const nextChecksum = computeAuditChecksum(
      existing.audit_checksum,
      `${existing.status}->${nextStatus}`,
      payloadJson,
    )
    const updated = this.repo.updateOptimistic(principal.tenantId, id, input.expected_version, {
      status: nextStatus,
      payload_json: payloadJson,
      audit_checksum: nextChecksum,
      transitions: [
        ...existing.transitions,
        {
          from: existing.status,
          to: nextStatus,
          timestamp: now,
          previous_checksum: existing.audit_checksum,
          checksum: nextChecksum,
          reason: nextRevoked ? 'GRANT_REVOKED' : 'GRANT_UPDATED',
        },
      ],
      updated_at: now,
    })
    if (!updated.ok) {
      return {
        ok: false,
        statusCode: updated.reason === 'NOT_FOUND' ? 404 : 409,
        error: createErrorEnvelope({
          code: updated.reason,
          message: 'Concurrent modification detected',
          retryable: true,
          correlation_id: correlationId,
        }),
      }
    }
    return {
      ok: true,
      statusCode: 200,
      record: updated.record,
      payload: nextPayload,
      event: createCloudEvent({
        type: F16_EVENT_TYPE,
        subject: id,
        tenantId: principal.tenantId,
        correlationId,
        data: {
          id,
          spec_version: nextSpecVersion,
          sdk_manifest_checksum_sha256: nextManifestChecksum,
          revoked: nextRevoked,
          status: nextStatus,
          version: updated.record.version,
        },
      }),
    }
  }

  softDelete(
    principal: VerifiedPrincipal,
    id: string,
    correlationId: string = randomUUID(),
  ): F16ServiceResult {
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return {
        ok: false,
        statusCode: 403,
        error: createErrorEnvelope({
          code: 'TENANT_MISMATCH',
          message: 'Cross-tenant access denied',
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
          message: 'SDK grant not found',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
