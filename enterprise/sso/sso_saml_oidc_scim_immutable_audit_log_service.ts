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
  F27_CONTRACT,
  F27_EVENT_TYPE,
  F27_STATE_TABLE,
  F27CreateRequestSchema,
  F27UpdateRequestSchema,
} from './sso_saml_oidc_scim_immutable_audit_log_schema.ts'

export interface F27RebacTuple {
  object: string
  relation: 'admin' | 'writer' | 'reader'
  subject: string
  source_group: string
}

export interface F27ServiceResult {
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

function signSsoAssertion(claims: Record<string, unknown>): { signature_hex: string; digest_sha256: string } {
  const env = getValidatedEnv()
  const canonical = canonicalJson(claims)
  const signature_hex = hmacSha256Hex(canonical, env.TERA_RJ_AUTH_SIGNING_SECRET)
  return { signature_hex, digest_sha256: sha256Hex(canonical) }
}

export function verifySsoAssertionSignature(claims: Record<string, unknown>, signatureHex: string): boolean {
  const env = getValidatedEnv()
  const expectedHex = hmacSha256Hex(canonicalJson(claims), env.TERA_RJ_AUTH_SIGNING_SECRET)
  const expected = Buffer.from(expectedHex, 'hex')
  const provided = Buffer.from(signatureHex, 'hex')
  if (expected.length === 0 || expected.length !== provided.length) return false
  return timingSafeEqual(expected, provided)
}

function mapScimGroupsToRebacTuples(
  tenantId: string,
  externalSubject: string,
  groups: string[],
  roleMapping: Record<string, 'admin' | 'writer' | 'reader'>,
): F27RebacTuple[] {
  const dedup = Array.from(new Set(groups)).sort((a, b) => a.localeCompare(b))
  return dedup.map((group) => {
    const relation: 'admin' | 'writer' | 'reader' =
      roleMapping[group] ?? (group.toLowerCase().includes('admin') ? 'admin' : 'reader')
    return {
      object: `tenant:${tenantId}`,
      relation,
      subject: `user:${externalSubject}`,
      source_group: group,
    }
  })
}

export class SsoScimAuditService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
  private readonly limiter = new TenantTokenBucketLimiter(100, 20)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F27_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F27ServiceResult {
    const started = performance.now()
    const cleanKey = (idempotencyKey ?? '').trim()
    if (!cleanKey) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({ code: 'MISSING_IDEMPOTENCY_KEY', message: 'Idempotency-Key header is required', retryable: false, correlation_id: correlationId }),
      }
    }
    const rl = this.limiter.consume(principal.tenantId)
    if (!rl.allowed) {
      return {
        ok: false,
        statusCode: 429,
        error: createErrorEnvelope({ code: 'RATE_LIMITED', message: 'Tenant rate limit exceeded', retryable: true, correlation_id: correlationId }),
      }
    }
    const parsed = F27CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid SSO/SCIM sync payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }),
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
          error: createErrorEnvelope({ code: 'IDEMPOTENCY_CONFLICT', message: 'Idempotency-Key reused with different payload', retryable: false, correlation_id: correlationId }),
        }
      }
      return {
        ok: true,
        statusCode: 200,
        replayed: true,
        record: existing,
        payload: JSON.parse(existing.payload_json) as Record<string, unknown>,
        event: createCloudEvent({ type: F27_EVENT_TYPE, subject: existing.id, tenantId: principal.tenantId, correlationId, data: { id: existing.id, replayed: true } }),
      }
    }

    const degraded = input.simulate_idp_degraded || this.breaker.getState(principal.tenantId) === 'OPEN'
    if (input.simulate_idp_degraded) this.breaker.recordFailure(principal.tenantId)
    else if (!degraded) this.breaker.recordSuccess(principal.tenantId)

    const tuples = mapScimGroupsToRebacTuples(
      principal.tenantId,
      input.external_subject,
      input.scim_groups,
      input.role_mapping,
    )
    const assertionClaims = {
      protocol: input.protocol,
      idp_issuer: input.idp_issuer,
      tenant_id: principal.tenantId,
      external_subject: input.external_subject,
      nonce: input.assertion_nonce ?? cleanKey,
    }
    const signed = signSsoAssertion(assertionClaims)
    const propagationMs = Number((performance.now() - started).toFixed(3))

    const payload: Record<string, unknown> = {
      schema_version: SCHEMA_VERSION,
      contract: F27_CONTRACT,
      protocol: input.protocol,
      idp_issuer: input.idp_issuer,
      external_subject: input.external_subject,
      scim_groups: Array.from(new Set(input.scim_groups)).sort((a, b) => a.localeCompare(b)),
      role_mapping: input.role_mapping,
      rebac_tuples: tuples,
      rebac_tuple_count: tuples.length,
      assertion_digest_sha256: signed.digest_sha256,
      assertion_signature_hex: signed.signature_hex,
      scim_propagation_ms: propagationMs,
      sla_p95_target_ms: 50,
      degraded_fallback_used: degraded,
      fallback_code: degraded ? 'OWN19_IDP_UNAVAILABLE' : null,
    }

    const id = randomUUID()
    const now = new Date().toISOString()
    const status = degraded ? 'DEGRADED_FALLBACK' : 'PROCESSED'
    const c1 = computeAuditChecksum(GENESIS, 'null->RECEIVED', canonicalJson({ id, status: 'RECEIVED' }))
    const c2 = computeAuditChecksum(c1, `RECEIVED->${status}`, canonicalJson({ id, status, digest: signed.digest_sha256, tupleCount: tuples.length }))
    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: now, previous_checksum: GENESIS, checksum: c1 },
      { from: 'RECEIVED', to: status, timestamp: now, previous_checksum: c1, checksum: c2, reason: degraded ? 'OWN19_IDP_UNAVAILABLE' : 'SCIM_TUPLES_SYNCED' },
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
    this.spans.emit({ name: 'f27.sso.scim_sync', tenantId: principal.tenantId, durationMs: propagationMs, status: degraded ? 'DEGRADED' : 'OK', tuple_count: tuples.length })

    return {
      ok: true,
      statusCode: 201,
      replayed: false,
      record,
      payload,
      event: createCloudEvent({ type: F27_EVENT_TYPE, subject: id, tenantId: principal.tenantId, correlationId, data: { id, external_subject: input.external_subject, rebac_tuple_count: tuples.length } }),
    }
  }

  getOrList(principal: VerifiedPrincipal, id?: string, correlationId: string = randomUUID()): F27ServiceResult {
    if (!id) {
      return { ok: true, statusCode: 200, records: this.repo.listByTenant(principal.tenantId, 50) }
    }
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const rec = this.repo.findById(principal.tenantId, id)
    if (!rec || rec.deleted_at) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'SCIM sync record not found', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, record: rec, payload: JSON.parse(rec.payload_json) as Record<string, unknown> }
  }

  updateSync(principal: VerifiedPrincipal, id: string, rawBody: unknown, correlationId: string = randomUUID()): F27ServiceResult {
    const parsed = F27UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid SCIM sync update payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }) }
    }
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const current = this.repo.findById(principal.tenantId, id)
    if (!current || current.deleted_at) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'SCIM sync record not found or deleted', retryable: false, correlation_id: correlationId }) }
    }
    const prev = JSON.parse(current.payload_json) as Record<string, unknown>
    const groupSet = new Set<string>(Array.isArray(prev.scim_groups) ? (prev.scim_groups as string[]) : [])
    for (const g of parsed.data.add_scim_groups ?? []) groupSet.add(g)
    for (const g of parsed.data.remove_scim_groups ?? []) groupSet.delete(g)
    const nextGroups = Array.from(groupSet).sort((a, b) => a.localeCompare(b))
    const roleMapping = (prev.role_mapping as Record<string, 'admin' | 'writer' | 'reader'>) ?? {}
    const nextTuples = mapScimGroupsToRebacTuples(
      principal.tenantId,
      String(prev.external_subject),
      nextGroups,
      roleMapping,
    )

    let sigHex = String(prev.assertion_signature_hex)
    let digestSha = String(prev.assertion_digest_sha256)
    if (parsed.data.rotate_assertion_signature) {
      const signed = signSsoAssertion({
        protocol: prev.protocol,
        idp_issuer: prev.idp_issuer,
        tenant_id: principal.tenantId,
        external_subject: prev.external_subject,
        version: current.version + 1,
      })
      sigHex = signed.signature_hex
      digestSha = signed.digest_sha256
    }

    const nextPayload: Record<string, unknown> = {
      ...prev,
      scim_groups: nextGroups,
      rebac_tuples: nextTuples,
      rebac_tuple_count: nextTuples.length,
      assertion_signature_hex: sigHex,
      assertion_digest_sha256: digestSha,
    }
    const nextStatus = parsed.data.status ?? current.status
    const now = new Date().toISOString()
    const nextChecksum = computeAuditChecksum(
      current.audit_checksum,
      `${current.status}->${nextStatus}`,
      canonicalJson({ id, version: current.version + 1, tupleCount: nextTuples.length, digestSha }),
    )
    const nextTransitions: StateTransition[] = [
      ...current.transitions,
      { from: current.status, to: nextStatus, timestamp: now, previous_checksum: current.audit_checksum, checksum: nextChecksum, reason: 'SCIM_DELTA_UPDATED' },
    ]
    const updated = this.repo.updateOptimistic(principal.tenantId, id, parsed.data.expected_version, {
      status: nextStatus,
      payload_json: JSON.stringify(nextPayload),
      audit_checksum: nextChecksum,
      transitions: nextTransitions,
      updated_at: now,
    })
    if (!updated) {
      return { ok: false, statusCode: 409, error: createErrorEnvelope({ code: 'VERSION_CONFLICT', message: 'Optimistic lock version mismatch', retryable: true, correlation_id: correlationId }) }
    }
    const fresh = this.repo.findById(principal.tenantId, id) ?? undefined
    return {
      ok: true,
      statusCode: 200,
      record: fresh,
      payload: nextPayload,
      event: createCloudEvent({ type: F27_EVENT_TYPE, subject: id, tenantId: principal.tenantId, correlationId, data: { id, version: fresh?.version ?? current.version + 1, rebac_tuple_count: nextTuples.length } }),
    }
  }

  softDelete(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F27ServiceResult {
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'SCIM sync record not found or already deleted', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
