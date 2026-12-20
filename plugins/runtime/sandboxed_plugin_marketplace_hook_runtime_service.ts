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
  F32_CONTRACT,
  F32_EVENT_TYPE,
  F32_STATE_TABLE,
  F32CreateRequestSchema,
  F32UpdateRequestSchema,
} from './sandboxed_plugin_marketplace_hook_runtime_schema.ts'

export interface F32ServiceResult {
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

function signPluginManifest(manifest: Record<string, unknown>): { manifest_sha256: string; manifest_signature_hex: string } {
  const env = getValidatedEnv()
  const canonical = canonicalJson(manifest)
  return {
    manifest_sha256: sha256Hex(canonical),
    manifest_signature_hex: hmacSha256Hex(canonical, env.TERA_RJ_AUTH_SIGNING_SECRET),
  }
}

export function verifyPluginManifestSignature(manifest: Record<string, unknown>, sigHex: string): boolean {
  const env = getValidatedEnv()
  const expected = Buffer.from(hmacSha256Hex(canonicalJson(manifest), env.TERA_RJ_AUTH_SIGNING_SECRET), 'hex')
  const provided = Buffer.from(sigHex, 'hex')
  if (expected.length === 0 || expected.length !== provided.length) return false
  return timingSafeEqual(expected, provided)
}

export class SandboxedPluginRuntimeService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
  private readonly limiter = new TenantTokenBucketLimiter(100, 20)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F32_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F32ServiceResult {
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
    const parsed = F32CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid plugin sandbox manifest payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }),
      }
    }

    const input = parsed.data
    const allowedSet = new Set(input.allowed_capabilities)
    const denied = input.requested_capabilities.filter((cap) => !allowedSet.has(cap))
    if (denied.length > 0) {
      return {
        ok: false,
        statusCode: 403,
        error: createErrorEnvelope({ code: 'CAPABILITY_DENIED', message: 'Plugin requested unapproved sandbox capabilities', retryable: false, correlation_id: correlationId, details: { denied_capabilities: denied } }),
      }
    }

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
        event: createCloudEvent({ type: F32_EVENT_TYPE, subject: existing.id, tenantId: principal.tenantId, correlationId, data: { id: existing.id, replayed: true } }),
      }
    }

    const degraded = input.simulate_sandbox_degraded || this.breaker.getState(principal.tenantId) === 'OPEN'
    if (input.simulate_sandbox_degraded) this.breaker.recordFailure(principal.tenantId)
    else if (!degraded) this.breaker.recordSuccess(principal.tenantId)

    const manifestObj = {
      tenant_id: principal.tenantId,
      plugin_id: input.plugin_id,
      version: input.version,
      hook_event: input.hook_event,
      entrypoint_digest: input.entrypoint_digest,
      granted_capabilities: [...input.requested_capabilities].sort((a, b) => a.localeCompare(b)),
    }
    const signed = signPluginManifest(manifestObj)
    const coldStartMs = Number((performance.now() - started).toFixed(3))

    const payload: Record<string, unknown> = {
      schema_version: SCHEMA_VERSION,
      contract: F32_CONTRACT,
      plugin_id: input.plugin_id,
      version: input.version,
      hook_event: input.hook_event,
      enabled: !degraded,
      requested_capabilities: input.requested_capabilities,
      allowed_capabilities: input.allowed_capabilities,
      entrypoint_digest: input.entrypoint_digest,
      memory_limit_mb: input.memory_limit_mb,
      manifest_sha256: signed.manifest_sha256,
      manifest_signature_hex: signed.manifest_signature_hex,
      cold_start_ms: coldStartMs,
      sla_cold_start_target_ms: 20,
      degraded_fallback_used: degraded,
      fallback_code: degraded ? 'SANDBOX_ISOLATE_UNAVAILABLE' : null,
    }

    const id = randomUUID()
    const now = new Date().toISOString()
    const status = degraded ? 'DEGRADED_FALLBACK' : 'PROCESSED'
    const c1 = computeAuditChecksum(GENESIS, 'null->RECEIVED', canonicalJson({ id, status: 'RECEIVED' }))
    const c2 = computeAuditChecksum(c1, `RECEIVED->${status}`, canonicalJson({ id, status, manifestSha: signed.manifest_sha256 }))
    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: now, previous_checksum: GENESIS, checksum: c1 },
      { from: 'RECEIVED', to: status, timestamp: now, previous_checksum: c1, checksum: c2, reason: degraded ? 'SANDBOX_ISOLATE_UNAVAILABLE' : 'PLUGIN_SANDBOX_INSTALLED' },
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
    this.spans.emit({ name: 'f32.plugin.install', tenantId: principal.tenantId, durationMs: coldStartMs, status: degraded ? 'DEGRADED' : 'OK', plugin_id: input.plugin_id })

    return {
      ok: true,
      statusCode: 201,
      replayed: false,
      record,
      payload,
      event: createCloudEvent({ type: F32_EVENT_TYPE, subject: id, tenantId: principal.tenantId, correlationId, data: { id, plugin_id: input.plugin_id, manifest_sha256: signed.manifest_sha256 } }),
    }
  }

  getOrList(principal: VerifiedPrincipal, id?: string, correlationId: string = randomUUID()): F32ServiceResult {
    if (!id) {
      return { ok: true, statusCode: 200, records: this.repo.listByTenant(principal.tenantId, 50) }
    }
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const rec = this.repo.findById(principal.tenantId, id)
    if (!rec || rec.deleted_at) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Installed plugin record not found', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, record: rec, payload: JSON.parse(rec.payload_json) as Record<string, unknown> }
  }

  updatePlugin(principal: VerifiedPrincipal, id: string, rawBody: unknown, correlationId: string = randomUUID()): F32ServiceResult {
    const parsed = F32UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid plugin update payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }) }
    }
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const current = this.repo.findById(principal.tenantId, id)
    if (!current || current.deleted_at) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Installed plugin record not found or deleted', retryable: false, correlation_id: correlationId }) }
    }

    const prev = JSON.parse(current.payload_json) as Record<string, unknown>
    let sigHex = String(prev.manifest_signature_hex)
    let manifestSha = String(prev.manifest_sha256)
    if (parsed.data.rotate_manifest_signature) {
      const signed = signPluginManifest({
        tenant_id: principal.tenantId,
        plugin_id: prev.plugin_id,
        version: prev.version,
        revision: current.version + 1,
      })
      sigHex = signed.manifest_signature_hex
      manifestSha = signed.manifest_sha256
    }

    const nextPayload: Record<string, unknown> = {
      ...prev,
      enabled: parsed.data.enabled ?? prev.enabled,
      allowed_capabilities: parsed.data.allowed_capabilities ?? prev.allowed_capabilities,
      manifest_sha256: manifestSha,
      manifest_signature_hex: sigHex,
    }
    const nextStatus = parsed.data.status ?? current.status
    const now = new Date().toISOString()
    const nextChecksum = computeAuditChecksum(
      current.audit_checksum,
      `${current.status}->${nextStatus}`,
      canonicalJson({ id, version: current.version + 1, enabled: nextPayload.enabled, manifestSha }),
    )
    const nextTransitions: StateTransition[] = [
      ...current.transitions,
      { from: current.status, to: nextStatus, timestamp: now, previous_checksum: current.audit_checksum, checksum: nextChecksum, reason: 'PLUGIN_SANDBOX_UPDATED' },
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
        return {
      ok: true,
      statusCode: 200,
      record: updated.record,
      payload: nextPayload,
      event: createCloudEvent({ type: F32_EVENT_TYPE, subject: id, tenantId: principal.tenantId, correlationId, data: { id, version: updated.record.version, enabled: nextPayload.enabled } }),
    }
  }

  softDelete(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F32ServiceResult {
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Installed plugin record not found or already deleted', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
