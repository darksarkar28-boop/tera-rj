import { randomUUID, timingSafeEqual } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { VerifiedPrincipal } from '../../server/utils/authGuard.ts'
import { getValidatedEnv } from '../../server/utils/env.ts'
import {
  canonicalJson,
  computeAuditChecksum,
  createCloudEvent,
  createErrorEnvelope,
  encryptAes256Gcm,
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
  F37_CONTRACT,
  F37_EVENT_TYPE,
  F37_STATE_TABLE,
  F37CreateRequestSchema,
  F37UpdateRequestSchema,
  type F37ListingTier,
} from './cross_org_federated_sharing_data_marketplace_schema.ts'

export interface F37ServiceResult {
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

function negotiateCapabilities(offered: string[], required: string[]): string[] {
  const requiredSet = new Set(required)
  const matched = new Set<string>()
  for (const cap of offered) {
    if (requiredSet.has(cap)) matched.add(cap)
  }
  return Array.from(matched).sort((a, b) => a.localeCompare(b))
}

export function verifyFederationHandshake(transcript: string, sigHex: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(sigHex)) return false
  const env = getValidatedEnv()
  const expectedHex = hmacSha256Hex(transcript, env.TERA_RJ_AUTH_SIGNING_SECRET)
  const actualBuf = Buffer.from(sigHex, 'hex')
  const expectedBuf = Buffer.from(expectedHex, 'hex')
  if (actualBuf.length !== expectedBuf.length) return false
  return timingSafeEqual(actualBuf, expectedBuf)
}

export class CrossOrgFederationService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
  private readonly limiter = new TenantTokenBucketLimiter(100, 20)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F37_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F37ServiceResult {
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

    const parsed = F37CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid cross-org federation payload',
          retryable: false,
          correlation_id: correlationId,
          details: { issues: parsed.error.issues },
        }),
      }
    }

    const input = parsed.data
    if (input.source_org_id === input.target_org_id) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'SELF_FEDERATION_FORBIDDEN',
          message: 'source_org_id and target_org_id must be distinct',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const agreedCapabilities = negotiateCapabilities(input.offered_capabilities, input.required_capabilities)
    if (agreedCapabilities.length === 0) {
      return {
        ok: false,
        statusCode: 403,
        error: createErrorEnvelope({
          code: 'CAPABILITY_MISMATCH',
          message: 'No overlapping capabilities between offered_capabilities and required_capabilities',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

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
          type: F37_EVENT_TYPE,
          subject: existing.id,
          tenantId: principal.tenantId,
          correlationId,
          data: { id: existing.id, replayed: true },
        }),
      }
    }

    const degraded = Boolean(input.simulate_peer_degraded) || this.breaker.getState(principal.tenantId) === 'OPEN'
    if (input.simulate_peer_degraded) this.breaker.recordFailure(principal.tenantId)
    else if (!degraded) this.breaker.recordSuccess(principal.tenantId)

    const env = getValidatedEnv()
    const encryptedGrantSecret = encryptAes256Gcm(input.federation_grant_secret, env)
    const grantSecretSha256 = sha256Hex(input.federation_grant_secret)
    const slaNegotiationUnder50ms = input.negotiation_latency_ms < 50

    const id = randomUUID()
    const now = new Date().toISOString()
    const handshakeTranscript = canonicalJson({
      id,
      tenant_id: principal.tenantId,
      source_org_id: input.source_org_id,
      target_org_id: input.target_org_id,
      agreed_capabilities: agreedCapabilities,
      grant_secret_sha256: grantSecretSha256,
      listing_tier: input.listing_tier,
      version: 1,
    })
    const handshakeSignature = hmacSha256Hex(handshakeTranscript, env.TERA_RJ_AUTH_SIGNING_SECRET)

    const payload: Record<string, unknown> = {
      schema_version: SCHEMA_VERSION,
      contract: F37_CONTRACT,
      source_org_id: input.source_org_id,
      target_org_id: input.target_org_id,
      offered_capabilities: input.offered_capabilities,
      required_capabilities: input.required_capabilities,
      agreed_capabilities: agreedCapabilities,
      encrypted_grant_secret: encryptedGrantSecret,
      grant_secret_sha256: grantSecretSha256,
      handshake_transcript: handshakeTranscript,
      handshake_signature: handshakeSignature,
      negotiation_latency_ms: input.negotiation_latency_ms,
      sla_negotiation_under_50ms: slaNegotiationUnder50ms,
      listing_tier: input.listing_tier,
      degraded_fallback_used: degraded,
      fallback_code: degraded ? 'PEER_DEGRADED' : null,
      ...(input.metadata ? { metadata: input.metadata } : {}),
    }

    const status = degraded ? 'DEGRADED_FALLBACK' : 'PROCESSED'
    const c1 = computeAuditChecksum(GENESIS, 'null->RECEIVED', canonicalJson({ id, status: 'RECEIVED' }))
    const c2 = computeAuditChecksum(
      c1,
      `RECEIVED->${status}`,
      canonicalJson({
        id,
        status,
        source_org_id: input.source_org_id,
        target_org_id: input.target_org_id,
        agreed_capabilities: agreedCapabilities,
        grant_secret_sha256: grantSecretSha256,
      }),
    )
    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: now, previous_checksum: GENESIS, checksum: c1 },
      {
        from: 'RECEIVED',
        to: status,
        timestamp: now,
        previous_checksum: c1,
        checksum: c2,
        reason: degraded ? 'PEER_DEGRADED' : 'FEDERATION_LINK_ESTABLISHED',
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

    const durationMs = Number((performance.now() - started).toFixed(3))
    this.spans.emit({
      name: 'f37.federation.negotiate',
      tenantId: principal.tenantId,
      durationMs,
      status: degraded ? 'DEGRADED' : 'OK',
      agreed_capability_count: agreedCapabilities.length,
    })

    return {
      ok: true,
      statusCode: 201,
      replayed: false,
      record,
      payload,
      event: createCloudEvent({
        type: F37_EVENT_TYPE,
        subject: id,
        tenantId: principal.tenantId,
        correlationId,
        data: {
          id,
          source_org_id: input.source_org_id,
          target_org_id: input.target_org_id,
          agreed_capabilities: agreedCapabilities,
          listing_tier: input.listing_tier,
          sla_negotiation_under_50ms: slaNegotiationUnder50ms,
        },
      }),
    }
  }

  listRecords(principal: VerifiedPrincipal): F37ServiceResult {
    return {
      ok: true,
      statusCode: 200,
      records: this.repo.listByTenant(principal.tenantId, 50),
    }
  }

  getRecord(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F37ServiceResult {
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
          message: 'Cross-org federation link record not found',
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
  ): F37ServiceResult {
    const parsed = F37UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid cross-org federation update payload',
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
          message: 'Cross-org federation link record not found or deleted',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const prev = JSON.parse(current.payload_json) as Record<string, unknown>
    const offeredCapabilities = parsed.data.offered_capabilities ?? (prev.offered_capabilities as string[])
    const requiredCapabilities = parsed.data.required_capabilities ?? (prev.required_capabilities as string[])
    const agreedCapabilities = negotiateCapabilities(offeredCapabilities, requiredCapabilities)
    if (agreedCapabilities.length === 0) {
      return {
        ok: false,
        statusCode: 403,
        error: createErrorEnvelope({
          code: 'CAPABILITY_MISMATCH',
          message: 'No overlapping capabilities between offered_capabilities and required_capabilities',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const listingTier: F37ListingTier = parsed.data.listing_tier ?? (prev.listing_tier as F37ListingTier)
    const negotiationLatencyMs = parsed.data.negotiation_latency_ms ?? (prev.negotiation_latency_ms as number)
    const slaNegotiationUnder50ms = negotiationLatencyMs < 50
    const nextVersion = current.version + 1

    const env = getValidatedEnv()
    const handshakeTranscript = canonicalJson({
      id,
      tenant_id: principal.tenantId,
      source_org_id: prev.source_org_id,
      target_org_id: prev.target_org_id,
      agreed_capabilities: agreedCapabilities,
      grant_secret_sha256: prev.grant_secret_sha256,
      listing_tier: listingTier,
      version: nextVersion,
    })
    const handshakeSignature = hmacSha256Hex(handshakeTranscript, env.TERA_RJ_AUTH_SIGNING_SECRET)

    const nextPayload: Record<string, unknown> = {
      ...prev,
      offered_capabilities: offeredCapabilities,
      required_capabilities: requiredCapabilities,
      agreed_capabilities: agreedCapabilities,
      listing_tier: listingTier,
      negotiation_latency_ms: negotiationLatencyMs,
      sla_negotiation_under_50ms: slaNegotiationUnder50ms,
      handshake_transcript: handshakeTranscript,
      handshake_signature: handshakeSignature,
      ...(parsed.data.metadata !== undefined ? { metadata: parsed.data.metadata } : {}),
    }

    const nextStatus = current.status
    const now = new Date().toISOString()
    const nextChecksum = computeAuditChecksum(
      current.audit_checksum,
      `${current.status}->${nextStatus}`,
      canonicalJson({
        id,
        version: nextVersion,
        agreed_capabilities: agreedCapabilities,
        listing_tier: listingTier,
        negotiation_latency_ms: negotiationLatencyMs,
      }),
    )
    const nextTransitions: StateTransition[] = [
      ...current.transitions,
      {
        from: current.status,
        to: nextStatus,
        timestamp: now,
        previous_checksum: current.audit_checksum,
        checksum: nextChecksum,
        reason: 'FEDERATION_LINK_UPDATED',
      },
    ]

    const updated = this.repo.updateOptimistic(principal.tenantId, id, parsed.data.expected_version, {
      status: nextStatus,
      payload_json: JSON.stringify(nextPayload),
      audit_checksum: nextChecksum,
      transitions: nextTransitions,
      updated_at: now,
    })
    if (!updated.ok) {
      if (updated.reason === 'VERSION_CONFLICT') {
        return {
          ok: false,
          statusCode: 409,
          error: createErrorEnvelope({
            code: 'VERSION_CONFLICT',
            message: 'Optimistic lock version mismatch',
            retryable: true,
            correlation_id: correlationId,
          }),
        }
      }
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'Cross-org federation link record not found or deleted',
          retryable: false,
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
        type: F37_EVENT_TYPE,
        subject: id,
        tenantId: principal.tenantId,
        correlationId,
        data: {
          id,
          version: updated.record.version,
          agreed_capabilities: agreedCapabilities,
          listing_tier: listingTier,
          sla_negotiation_under_50ms: slaNegotiationUnder50ms,
        },
      }),
    }
  }

  deleteRecord(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F37ServiceResult {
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
          message: 'Cross-org federation link record not found or already deleted',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
