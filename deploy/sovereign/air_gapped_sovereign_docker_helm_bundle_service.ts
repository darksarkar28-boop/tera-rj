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
  F31_CONTRACT,
  F31_EVENT_TYPE,
  F31_STATE_TABLE,
  F31CreateRequestSchema,
  F31UpdateRequestSchema,
} from './air_gapped_sovereign_docker_helm_bundle_schema.ts'

export interface F31ServiceResult {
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

function signBundleManifest(manifest: Record<string, unknown>): {
  bundle_manifest_sha256: string
  attestation_signature_hex: string
} {
  const env = getValidatedEnv()
  const canonical = canonicalJson(manifest)
  const bundle_manifest_sha256 = sha256Hex(canonical)
  const attestation_signature_hex = hmacSha256Hex(bundle_manifest_sha256, env.TERA_RJ_AUTH_SIGNING_SECRET)
  return { bundle_manifest_sha256, attestation_signature_hex }
}

export function verifyBundleAttestation(manifestDigest: string, sigHex: string): boolean {
  const env = getValidatedEnv()
  const expectedHex = hmacSha256Hex(manifestDigest, env.TERA_RJ_AUTH_SIGNING_SECRET)
  const expected = Buffer.from(expectedHex, 'hex')
  const provided = Buffer.from(sigHex, 'hex')
  if (expected.length === 0 || expected.length !== provided.length) return false
  return timingSafeEqual(expected, provided)
}

export class SovereignHelmBundleService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
  private readonly limiter = new TenantTokenBucketLimiter(100, 20)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F31_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F31ServiceResult {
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
    const parsed = F31CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid sovereign Docker/Helm bundle payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }),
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
        event: createCloudEvent({ type: F31_EVENT_TYPE, subject: existing.id, tenantId: principal.tenantId, correlationId, data: { id: existing.id, replayed: true } }),
      }
    }

    const degraded = input.simulate_registry_degraded || this.breaker.getState(principal.tenantId) === 'OPEN'
    if (input.simulate_registry_degraded) this.breaker.recordFailure(principal.tenantId)
    else if (!degraded) this.breaker.recordSuccess(principal.tenantId)

    const sortedImages = Array.from(new Set(input.oci_images)).sort((a, b) => a.localeCompare(b))
    const manifest = {
      tenant_id: principal.tenantId,
      release_name: input.release_name,
      helm_chart_version: input.helm_chart_version,
      oci_images: sortedImages,
      air_gapped_mode: input.air_gapped_mode,
      gitops_revision: input.gitops_revision,
    }
    const signed = signBundleManifest(manifest)
    const reconcileMs = Number((performance.now() - started).toFixed(3))

    const payload: Record<string, unknown> = {
      schema_version: SCHEMA_VERSION,
      contract: F31_CONTRACT,
      release_name: input.release_name,
      helm_chart_version: input.helm_chart_version,
      oci_images: sortedImages,
      oci_image_count: sortedImages.length,
      air_gapped_mode: input.air_gapped_mode,
      gitops_revision: input.gitops_revision,
      cold_boot_target_seconds: input.cold_boot_target_seconds,
      bundle_manifest_sha256: signed.bundle_manifest_sha256,
      attestation_signature_hex: signed.attestation_signature_hex,
      reconcile_ms: reconcileMs,
      sla_cold_boot_seconds: 90,
      degraded_fallback_used: degraded,
      fallback_code: degraded ? 'OWN23_REGISTRY_UNAVAILABLE' : null,
    }

    const id = randomUUID()
    const now = new Date().toISOString()
    const status = degraded ? 'DEGRADED_FALLBACK' : 'PROCESSED'
    const c1 = computeAuditChecksum(GENESIS, 'null->RECEIVED', canonicalJson({ id, status: 'RECEIVED' }))
    const c2 = computeAuditChecksum(c1, `RECEIVED->${status}`, canonicalJson({ id, status, digest: signed.bundle_manifest_sha256, imageCount: sortedImages.length }))
    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: now, previous_checksum: GENESIS, checksum: c1 },
      { from: 'RECEIVED', to: status, timestamp: now, previous_checksum: c1, checksum: c2, reason: degraded ? 'OWN23_REGISTRY_UNAVAILABLE' : 'BUNDLE_ATTESTED' },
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
    this.spans.emit({ name: 'f31.sovereign.bundle_reconcile', tenantId: principal.tenantId, durationMs: reconcileMs, status: degraded ? 'DEGRADED' : 'OK', oci_image_count: sortedImages.length })

    return {
      ok: true,
      statusCode: 201,
      replayed: false,
      record,
      payload,
      event: createCloudEvent({ type: F31_EVENT_TYPE, subject: id, tenantId: principal.tenantId, correlationId, data: { id, release_name: input.release_name, bundle_manifest_sha256: signed.bundle_manifest_sha256 } }),
    }
  }

  getOrList(principal: VerifiedPrincipal, id?: string, correlationId: string = randomUUID()): F31ServiceResult {
    if (!id) {
      return { ok: true, statusCode: 200, records: this.repo.listByTenant(principal.tenantId, 50) }
    }
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const rec = this.repo.findById(principal.tenantId, id)
    if (!rec || rec.deleted_at) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Sovereign bundle release not found', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, record: rec, payload: JSON.parse(rec.payload_json) as Record<string, unknown> }
  }

  updateRelease(principal: VerifiedPrincipal, id: string, rawBody: unknown, correlationId: string = randomUUID()): F31ServiceResult {
    const started = performance.now()
    const parsed = F31UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid sovereign bundle update payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }) }
    }
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const current = this.repo.findById(principal.tenantId, id)
    if (!current || current.deleted_at) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Sovereign bundle release not found or deleted', retryable: false, correlation_id: correlationId }) }
    }
    const prev = JSON.parse(current.payload_json) as Record<string, unknown>
    const nextGitopsRevision = parsed.data.gitops_revision ?? String(prev.gitops_revision)
    const shouldResign = Boolean(parsed.data.gitops_revision || parsed.data.reconcile_now)

    let bundleManifestSha256 = String(prev.bundle_manifest_sha256)
    let attestationSignatureHex = String(prev.attestation_signature_hex)
    if (shouldResign) {
      const signed = signBundleManifest({
        tenant_id: principal.tenantId,
        release_name: prev.release_name,
        helm_chart_version: prev.helm_chart_version,
        oci_images: prev.oci_images,
        air_gapped_mode: prev.air_gapped_mode,
        gitops_revision: nextGitopsRevision,
        version: current.version + 1,
      })
      bundleManifestSha256 = signed.bundle_manifest_sha256
      attestationSignatureHex = signed.attestation_signature_hex
    }

    const reconcileMs = Number((performance.now() - started).toFixed(3))
    const nextPayload: Record<string, unknown> = {
      ...prev,
      gitops_revision: nextGitopsRevision,
      bundle_manifest_sha256: bundleManifestSha256,
      attestation_signature_hex: attestationSignatureHex,
      reconcile_ms: reconcileMs,
      sla_cold_boot_seconds: 90,
      last_reconciled_at: parsed.data.reconcile_now ? new Date().toISOString() : prev.last_reconciled_at,
    }
    const nextStatus = parsed.data.status ?? current.status
    const now = new Date().toISOString()
    const nextChecksum = computeAuditChecksum(
      current.audit_checksum,
      `${current.status}->${nextStatus}`,
      canonicalJson({ id, version: current.version + 1, gitops_revision: nextGitopsRevision, digest: bundleManifestSha256 }),
    )
    const nextTransitions: StateTransition[] = [
      ...current.transitions,
      { from: current.status, to: nextStatus, timestamp: now, previous_checksum: current.audit_checksum, checksum: nextChecksum, reason: parsed.data.reconcile_now ? 'BUNDLE_RECONCILED' : 'RELEASE_UPDATED' },
    ]
    const updated = this.repo.updateOptimistic(principal.tenantId, id, parsed.data.expected_version, {
      status: nextStatus,
      payload_json: JSON.stringify(nextPayload),
      audit_checksum: nextChecksum,
      transitions: nextTransitions,
      updated_at: now,
    })
    if (!updated.ok) {
      return { ok: false, statusCode: 409, error: createErrorEnvelope({ code: 'VERSION_CONFLICT', message: 'Optimistic lock version mismatch', retryable: true, correlation_id: correlationId }) }
    }
        this.spans.emit({ name: 'f31.sovereign.bundle_update', tenantId: principal.tenantId, durationMs: reconcileMs, status: 'OK' })
    return {
      ok: true,
      statusCode: 200,
      record: updated.record,
      payload: nextPayload,
      event: createCloudEvent({ type: F31_EVENT_TYPE, subject: id, tenantId: principal.tenantId, correlationId, data: { id, version: updated.record.version, gitops_revision: nextGitopsRevision } }),
    }
  }

  softDelete(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F31ServiceResult {
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Sovereign bundle release not found or already deleted', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
