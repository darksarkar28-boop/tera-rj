import { randomUUID, timingSafeEqual } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  canonicalJson,
  type CloudEventEnvelope,
  computeAuditChecksum,
  createCloudEvent,
  encryptAes256Gcm,
  hmacSha256Hex,
  OTelSpanRingBuffer,
  type PersistedStateRecord,
  type PipelineStatus,
  sha256Hex,
  SqliteStateRepository,
  type StateTransition,
  TenantCircuitBreaker,
  TenantTokenBucketLimiter,
} from '../../core/shared/r31_prod_kernel.ts'
import { getValidatedEnv } from '../../server/utils/env.ts'
import {
  F45_CONTRACT,
  F45_EVENT_TYPE,
  F45_STATE_TABLE,
  F45CreateRequestSchema,
  F45UpdateRequestSchema,
} from './bring_your_own_bucket_schema.ts'

export interface F45StoredPayload {
  contract: typeof F45_CONTRACT
  provider: string
  bucket_name: string
  region: string
  endpoint_url: string
  access_key_id: string
  encrypted_secret_access_key: string
  secret_key_sha256: string
  cors_verified: boolean
  setup_seconds: number
  sla_setup_under_120s: boolean
  presign_canonical: string
  presign_attestation: string
  metadata: Record<string, unknown>
}

export type F45ServiceResult<T> =
  | { ok: true; statusCode: number; data: T; correlationId: string }
  | {
    ok: false
    statusCode: number
    code: string
    message: string
    retryable: boolean
    degradedFallbackUsed?: boolean
    correlationId: string
    details?: Record<string, unknown>
  }

function buildPresignCanonical(input: {
  tenantId: string
  provider: string
  bucketName: string
  region: string
  endpointUrl: string
  accessKeyId: string
}): string {
  return [
    'AWS4-HMAC-SHA256',
    input.tenantId,
    input.provider,
    input.region,
    input.bucketName,
    input.endpointUrl,
    input.accessKeyId,
  ].join('|')
}

export function verifyPresignAttestation(canonical: string, sigHex: string): boolean {
  if (!canonical || !sigHex || !/^[0-9a-f]+$/i.test(sigHex)) return false
  const env = getValidatedEnv()
  const expectedHex = hmacSha256Hex(canonical, env.TERA_RJ_AUTH_SIGNING_SECRET)
  const expectedBuf = Buffer.from(expectedHex, 'hex')
  const providedBuf = Buffer.from(sigHex, 'hex')
  if (expectedBuf.length !== providedBuf.length) return false
  return timingSafeEqual(expectedBuf, providedBuf)
}

export class ByoBucketService {
  readonly repo: SqliteStateRepository
  readonly breaker: TenantCircuitBreaker
  readonly limiter: TenantTokenBucketLimiter
  readonly spans: OTelSpanRingBuffer

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F45_STATE_TABLE)
    this.breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
    this.limiter = new TenantTokenBucketLimiter(100, 20)
    this.spans = new OTelSpanRingBuffer(1000)
  }

  private checkGuards(tenantId: string, op: string, correlationId: string): F45ServiceResult<never> | null {
    if (this.breaker.getState(tenantId) === 'OPEN') {
      this.spans.emit({
        op,
        tenant_id: tenantId,
        correlation_id: correlationId,
        status: 'CIRCUIT_OPEN',
      })
      return {
        ok: false,
        statusCode: 503,
        code: 'CIRCUIT_OPEN',
        message: 'Circuit breaker is open for tenant',
        retryable: true,
        degradedFallbackUsed: true,
        correlationId,
      }
    }

    const token = this.limiter.consume(tenantId, 1)
    if (!token.allowed) {
      this.spans.emit({
        op,
        tenant_id: tenantId,
        correlation_id: correlationId,
        status: 'RATE_LIMITED',
      })
      return {
        ok: false,
        statusCode: 429,
        code: 'RATE_LIMITED',
        message: 'Tenant rate limit exceeded',
        retryable: true,
        correlationId,
      }
    }

    return null
  }

  private buildInitialTransitions(now: string, payloadJson: string): {
    status: PipelineStatus
    auditChecksum: string
    transitions: StateTransition[]
  } {
    const c1 = computeAuditChecksum('GENESIS', 'INIT->RECEIVED', payloadJson)
    const c2 = computeAuditChecksum(c1, 'RECEIVED->VALIDATED', payloadJson)
    const c3 = computeAuditChecksum(c2, 'VALIDATED->COMPLETED', payloadJson)
    const transitions: StateTransition[] = [
      {
        from: null,
        to: 'RECEIVED',
        timestamp: now,
        previous_checksum: 'GENESIS',
        checksum: c1,
      },
      {
        from: 'RECEIVED',
        to: 'VALIDATED',
        timestamp: now,
        previous_checksum: c1,
        checksum: c2,
      },
      {
        from: 'VALIDATED',
        to: 'COMPLETED',
        timestamp: now,
        previous_checksum: c2,
        checksum: c3,
      },
    ]
    return { status: 'COMPLETED', auditChecksum: c3, transitions }
  }

  createOrReplay(
    tenantId: string,
    idempotencyKey: string,
    rawInput: unknown,
    correlationId: string = randomUUID(),
  ): F45ServiceResult<{
      replayed: boolean
      record: PersistedStateRecord
      event: CloudEventEnvelope<Record<string, unknown>>
    }> {
    const guardError = this.checkGuards(tenantId, 'byo_bucket.create', correlationId)
    if (guardError) return guardError

    const parsed = F45CreateRequestSchema.safeParse(rawInput)
    if (!parsed.success) {
      this.spans.emit({
        op: 'byo_bucket.create',
        tenant_id: tenantId,
        correlation_id: correlationId,
        status: 'VALIDATION_ERROR',
      })
      return {
        ok: false,
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Invalid BYO bucket configuration payload',
        retryable: false,
        correlationId,
        details: {
          issues: parsed.error.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
          })),
        },
      }
    }

    const input = parsed.data
    const requestHash = sha256Hex(canonicalJson({
      provider: input.provider,
      bucket_name: input.bucket_name,
      region: input.region,
      endpoint_url: input.endpoint_url,
      access_key_id: input.access_key_id,
      secret_key_sha256: sha256Hex(input.secret_access_key),
      cors_verified: input.cors_verified,
      setup_seconds: input.setup_seconds,
      metadata: input.metadata ?? {},
    }))

    try {
      const existing = this.repo.findByIdempotencyKey(tenantId, idempotencyKey)
      if (existing) {
        if (existing.request_hash !== requestHash) {
          return {
            ok: false,
            statusCode: 409,
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'Idempotency key already used with a different payload',
            retryable: false,
            correlationId,
          }
        }
        const payload = JSON.parse(existing.payload_json) as F45StoredPayload
        const event = createCloudEvent({
          type: F45_EVENT_TYPE,
          subject: existing.id,
          tenantId,
          correlationId,
          source: '/tera-rj/storage/byo-bucket',
          data: {
            contract: F45_CONTRACT,
            replayed: true,
            provider: payload.provider,
            bucket_name: payload.bucket_name,
            region: payload.region,
            sla_setup_under_120s: payload.sla_setup_under_120s,
            secret_key_sha256: payload.secret_key_sha256,
          },
        })
        this.breaker.recordSuccess(tenantId)
        this.spans.emit({
          op: 'byo_bucket.create',
          tenant_id: tenantId,
          correlation_id: correlationId,
          record_id: existing.id,
          replayed: true,
          status: 'OK',
        })
        return {
          ok: true,
          statusCode: 200,
          correlationId,
          data: { replayed: true, record: existing, event },
        }
      }

      const env = getValidatedEnv()
      const encryptedSecret = encryptAes256Gcm(input.secret_access_key, env)
      const secretKeySha256 = sha256Hex(input.secret_access_key)
      const presignCanonical = buildPresignCanonical({
        tenantId,
        provider: input.provider,
        bucketName: input.bucket_name,
        region: input.region,
        endpointUrl: input.endpoint_url,
        accessKeyId: input.access_key_id,
      })
      const presignAttestation = hmacSha256Hex(presignCanonical, env.TERA_RJ_AUTH_SIGNING_SECRET)
      const slaSetupUnder120s = input.setup_seconds < 120

      const storedPayload: F45StoredPayload = {
        contract: F45_CONTRACT,
        provider: input.provider,
        bucket_name: input.bucket_name,
        region: input.region,
        endpoint_url: input.endpoint_url,
        access_key_id: input.access_key_id,
        encrypted_secret_access_key: encryptedSecret,
        secret_key_sha256: secretKeySha256,
        cors_verified: input.cors_verified,
        setup_seconds: input.setup_seconds,
        sla_setup_under_120s: slaSetupUnder120s,
        presign_canonical: presignCanonical,
        presign_attestation: presignAttestation,
        metadata: input.metadata ?? {},
      }

      const now = new Date().toISOString()
      const id = randomUUID()
      const payloadJson = canonicalJson(storedPayload)
      const { status, auditChecksum, transitions } = this.buildInitialTransitions(now, payloadJson)

      const record: PersistedStateRecord = {
        id,
        tenant_id: tenantId,
        idempotency_key: idempotencyKey,
        request_hash: requestHash,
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
      this.breaker.recordSuccess(tenantId)

      const event = createCloudEvent({
        type: F45_EVENT_TYPE,
        subject: id,
        tenantId,
        correlationId,
        source: '/tera-rj/storage/byo-bucket',
        data: {
          contract: F45_CONTRACT,
          replayed: false,
          provider: input.provider,
          bucket_name: input.bucket_name,
          region: input.region,
          cors_verified: input.cors_verified,
          setup_seconds: input.setup_seconds,
          sla_setup_under_120s: slaSetupUnder120s,
          secret_key_sha256: secretKeySha256,
          presign_attestation: presignAttestation,
        },
      })

      this.spans.emit({
        op: 'byo_bucket.create',
        tenant_id: tenantId,
        correlation_id: correlationId,
        record_id: id,
        provider: input.provider,
        sla_setup_under_120s: slaSetupUnder120s,
        status: 'OK',
      })

      return {
        ok: true,
        statusCode: 201,
        correlationId,
        data: { replayed: false, record, event },
      }
    } catch (err) {
      this.breaker.recordFailure(tenantId)
      this.spans.emit({
        op: 'byo_bucket.create',
        tenant_id: tenantId,
        correlation_id: correlationId,
        status: 'ERROR',
      })
      return {
        ok: false,
        statusCode: 500,
        code: 'INTERNAL_ERROR',
        message: err instanceof Error ? err.message : 'Failed to persist BYO bucket configuration',
        retryable: true,
        correlationId,
      }
    }
  }

  listRecords(
    tenantId: string,
    limit = 50,
    correlationId: string = randomUUID(),
  ): F45ServiceResult<{ records: PersistedStateRecord[] }> {
    const guardError = this.checkGuards(tenantId, 'byo_bucket.list', correlationId)
    if (guardError) return guardError

    const boundedLimit = Math.max(1, Math.min(200, Number.isFinite(limit) ? Math.floor(limit) : 50))
    try {
      const records = this.repo.listByTenant(tenantId, boundedLimit)
      this.breaker.recordSuccess(tenantId)
      this.spans.emit({
        op: 'byo_bucket.list',
        tenant_id: tenantId,
        correlation_id: correlationId,
        count: records.length,
        status: 'OK',
      })
      return {
        ok: true,
        statusCode: 200,
        correlationId,
        data: { records },
      }
    } catch (err) {
      this.breaker.recordFailure(tenantId)
      return {
        ok: false,
        statusCode: 500,
        code: 'INTERNAL_ERROR',
        message: err instanceof Error ? err.message : 'Failed to list BYO bucket configurations',
        retryable: true,
        correlationId,
      }
    }
  }

  getRecord(
    tenantId: string,
    id: string,
    correlationId: string = randomUUID(),
  ): F45ServiceResult<{ record: PersistedStateRecord }> {
    const guardError = this.checkGuards(tenantId, 'byo_bucket.get', correlationId)
    if (guardError) return guardError

    try {
      const record = this.repo.findById(tenantId, id)
      if (!record) {
        const owner = this.repo.findOwnerTenant(id)
        if (owner && owner !== tenantId) {
          return {
            ok: false,
            statusCode: 403,
            code: 'TENANT_FORBIDDEN',
            message: 'Record belongs to another tenant',
            retryable: false,
            correlationId,
          }
        }
        return {
          ok: false,
          statusCode: 404,
          code: 'NOT_FOUND',
          message: 'BYO bucket configuration not found',
          retryable: false,
          correlationId,
        }
      }
      this.breaker.recordSuccess(tenantId)
      this.spans.emit({
        op: 'byo_bucket.get',
        tenant_id: tenantId,
        correlation_id: correlationId,
        record_id: id,
        status: 'OK',
      })
      return {
        ok: true,
        statusCode: 200,
        correlationId,
        data: { record },
      }
    } catch (err) {
      this.breaker.recordFailure(tenantId)
      return {
        ok: false,
        statusCode: 500,
        code: 'INTERNAL_ERROR',
        message: err instanceof Error ? err.message : 'Failed to fetch BYO bucket configuration',
        retryable: true,
        correlationId,
      }
    }
  }

  updateRecord(
    tenantId: string,
    id: string,
    rawInput: unknown,
    correlationId: string = randomUUID(),
  ): F45ServiceResult<{
      record: PersistedStateRecord
      event: CloudEventEnvelope<Record<string, unknown>>
    }> {
    const guardError = this.checkGuards(tenantId, 'byo_bucket.update', correlationId)
    if (guardError) return guardError

    const parsed = F45UpdateRequestSchema.safeParse(rawInput)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Invalid BYO bucket update payload',
        retryable: false,
        correlationId,
        details: {
          issues: parsed.error.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
          })),
        },
      }
    }

    const input = parsed.data
    try {
      const existing = this.repo.findById(tenantId, id, true)
      if (!existing) {
        const owner = this.repo.findOwnerTenant(id)
        if (owner && owner !== tenantId) {
          return {
            ok: false,
            statusCode: 403,
            code: 'TENANT_FORBIDDEN',
            message: 'Record belongs to another tenant',
            retryable: false,
            correlationId,
          }
        }
        return {
          ok: false,
          statusCode: 404,
          code: 'NOT_FOUND',
          message: 'BYO bucket configuration not found',
          retryable: false,
          correlationId,
        }
      }

      if (existing.deleted_at) {
        return {
          ok: false,
          statusCode: 410,
          code: 'DELETED',
          message: 'BYO bucket configuration has been deleted',
          retryable: false,
          correlationId,
        }
      }

      if (existing.version !== input.expected_version) {
        return {
          ok: false,
          statusCode: 409,
          code: 'VERSION_CONFLICT',
          message: 'Version mismatch on optimistic update',
          retryable: true,
          correlationId,
        }
      }

      const env = getValidatedEnv()
      const currentPayload = JSON.parse(existing.payload_json) as F45StoredPayload
      const nextRegion = input.region ?? currentPayload.region
      const nextEncryptedSecret = input.secret_access_key
        ? encryptAes256Gcm(input.secret_access_key, env)
        : currentPayload.encrypted_secret_access_key
      const nextSecretSha256 = input.secret_access_key
        ? sha256Hex(input.secret_access_key)
        : currentPayload.secret_key_sha256
      const nextPresignCanonical = buildPresignCanonical({
        tenantId,
        provider: currentPayload.provider,
        bucketName: currentPayload.bucket_name,
        region: nextRegion,
        endpointUrl: currentPayload.endpoint_url,
        accessKeyId: currentPayload.access_key_id,
      })
      const nextPresignAttestation = hmacSha256Hex(nextPresignCanonical, env.TERA_RJ_AUTH_SIGNING_SECRET)

      const nextPayload: F45StoredPayload = {
        ...currentPayload,
        region: nextRegion,
        cors_verified: input.cors_verified ?? currentPayload.cors_verified,
        encrypted_secret_access_key: nextEncryptedSecret,
        secret_key_sha256: nextSecretSha256,
        presign_canonical: nextPresignCanonical,
        presign_attestation: nextPresignAttestation,
        metadata: input.metadata !== undefined
          ? { ...currentPayload.metadata, ...input.metadata }
          : currentPayload.metadata,
      }

      const now = new Date().toISOString()
      const nextPayloadJson = canonicalJson(nextPayload)
      const nextChecksum = computeAuditChecksum(
        existing.audit_checksum,
        `${existing.status}->COMPLETED`,
        nextPayloadJson,
      )
      const nextTransitions: StateTransition[] = [
        ...existing.transitions,
        {
          from: existing.status,
          to: 'COMPLETED',
          timestamp: now,
          previous_checksum: existing.audit_checksum,
          checksum: nextChecksum,
          reason: 'update',
        },
      ]

      const updated = this.repo.updateOptimistic(tenantId, id, input.expected_version, {
        status: 'COMPLETED',
        payload_json: nextPayloadJson,
        audit_checksum: nextChecksum,
        transitions: nextTransitions,
        updated_at: now,
      })

      if (!updated.ok) {
        const statusCode = updated.reason === 'NOT_FOUND' ? 404 : updated.reason === 'DELETED' ? 410 : 409
        return {
          ok: false,
          statusCode,
          code: updated.reason,
          message: `Failed to update record: ${updated.reason}`,
          retryable: updated.reason === 'VERSION_CONFLICT',
          correlationId,
        }
      }

      const event = createCloudEvent({
        type: F45_EVENT_TYPE,
        subject: id,
        tenantId,
        correlationId,
        source: '/tera-rj/storage/byo-bucket',
        data: {
          contract: F45_CONTRACT,
          action: 'updated',
          provider: nextPayload.provider,
          bucket_name: nextPayload.bucket_name,
          region: nextPayload.region,
          cors_verified: nextPayload.cors_verified,
          secret_key_sha256: nextPayload.secret_key_sha256,
          version: updated.record.version,
        },
      })

      this.breaker.recordSuccess(tenantId)
      this.spans.emit({
        op: 'byo_bucket.update',
        tenant_id: tenantId,
        correlation_id: correlationId,
        record_id: id,
        version: updated.record.version,
        status: 'OK',
      })

      return {
        ok: true,
        statusCode: 200,
        correlationId,
        data: { record: updated.record, event },
      }
    } catch (err) {
      this.breaker.recordFailure(tenantId)
      return {
        ok: false,
        statusCode: 500,
        code: 'INTERNAL_ERROR',
        message: err instanceof Error ? err.message : 'Failed to update BYO bucket configuration',
        retryable: true,
        correlationId,
      }
    }
  }

  deleteRecord(
    tenantId: string,
    id: string,
    correlationId: string = randomUUID(),
  ): F45ServiceResult<{ deleted: true; id: string }> {
    const guardError = this.checkGuards(tenantId, 'byo_bucket.delete', correlationId)
    if (guardError) return guardError

    try {
      const deleted = this.repo.softDelete(tenantId, id)
      if (!deleted) {
        const owner = this.repo.findOwnerTenant(id)
        if (owner && owner !== tenantId) {
          return {
            ok: false,
            statusCode: 403,
            code: 'TENANT_FORBIDDEN',
            message: 'Record belongs to another tenant',
            retryable: false,
            correlationId,
          }
        }
        return {
          ok: false,
          statusCode: 404,
          code: 'NOT_FOUND',
          message: 'BYO bucket configuration not found',
          retryable: false,
          correlationId,
        }
      }

      this.breaker.recordSuccess(tenantId)
      this.spans.emit({
        op: 'byo_bucket.delete',
        tenant_id: tenantId,
        correlation_id: correlationId,
        record_id: id,
        status: 'OK',
      })

      return {
        ok: true,
        statusCode: 200,
        correlationId,
        data: { deleted: true, id },
      }
    } catch (err) {
      this.breaker.recordFailure(tenantId)
      return {
        ok: false,
        statusCode: 500,
        code: 'INTERNAL_ERROR',
        message: err instanceof Error ? err.message : 'Failed to delete BYO bucket configuration',
        retryable: true,
        correlationId,
      }
    }
  }
}
