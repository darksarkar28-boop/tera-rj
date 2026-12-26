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
  F23_CONTRACT,
  F23_EVENT_TYPE,
  F23_STATE_TABLE,
  F23CreateRequestSchema,
  F23UpdateRequestSchema,
} from './r37_embedded_analytics_executive_dashboards_schema.ts'

export interface F23ServiceResult {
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

function mintEmbedJwt(claims: Record<string, unknown>): { token: string; token_sha256: string } {
  const env = getValidatedEnv()
  const headerB64 = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const payloadB64 = Buffer.from(canonicalJson(claims)).toString('base64url')
  const signingInput = `${headerB64}.${payloadB64}`
  const sigHex = hmacSha256Hex(signingInput, env.TERA_RJ_AUTH_SIGNING_SECRET)
  const sigB64 = Buffer.from(sigHex, 'hex').toString('base64url')
  const token = `${signingInput}.${sigB64}`
  return { token, token_sha256: sha256Hex(token) }
}

export function verifyEmbedJwt(token: string): boolean {
  const parts = token.split('.')
  if (parts.length !== 3) return false
  const [h, p, s] = parts
  if (!h || !p || !s) return false
  const env = getValidatedEnv()
  const expected = Buffer.from(hmacSha256Hex(`${h}.${p}`, env.TERA_RJ_AUTH_SIGNING_SECRET), 'hex')
  const provided = Buffer.from(s, 'base64url')
  if (expected.length !== provided.length) return false
  return timingSafeEqual(expected, provided)
}

export class EmbeddedAnalyticsService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
  private readonly limiter = new TenantTokenBucketLimiter(100, 20)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F23_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F23ServiceResult {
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
    const parsed = F23CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid embedded analytics payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }),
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
        event: createCloudEvent({ type: F23_EVENT_TYPE, subject: existing.id, tenantId: principal.tenantId, correlationId, data: { id: existing.id, replayed: true } }),
      }
    }

    const degraded = input.simulate_pool_degraded || this.breaker.getState(principal.tenantId) === 'OPEN'
    if (input.simulate_pool_degraded) this.breaker.recordFailure(principal.tenantId)
    else if (!degraded) this.breaker.recordSuccess(principal.tenantId)

    const expUnix = Math.floor(Date.now() / 1000) + input.embed_ttl_seconds
    const minted = mintEmbedJwt({
      sub: principal.actorId,
      tenant_id: principal.tenantId,
      dashboard_id: input.dashboard_id,
      widgets: input.widget_ids,
      rls: input.row_level_filters,
      exp: expUnix,
    })
    const mintMs = Number((performance.now() - started).toFixed(3))

    const payload: Record<string, unknown> = {
      schema_version: SCHEMA_VERSION,
      contract: F23_CONTRACT,
      dashboard_id: input.dashboard_id,
      widget_ids: input.widget_ids,
      schedule_cron: input.schedule_cron,
      row_level_filters: input.row_level_filters,
      embed_token_sha256: minted.token_sha256,
      embed_token_exp_unix: expUnix,
      embed_token_rotation_count: 0,
      mint_latency_ms: mintMs,
      sla_p95_target_ms: 250,
      degraded_fallback_used: degraded,
      fallback_code: degraded ? 'OWN18_PROVIDER_UNAVAILABLE' : null,
    }

    const id = randomUUID()
    const now = new Date().toISOString()
    const status = degraded ? 'DEGRADED_FALLBACK' : 'PROCESSED'
    const c1 = computeAuditChecksum(GENESIS, 'null->RECEIVED', canonicalJson({ id, status: 'RECEIVED' }))
    const c2 = computeAuditChecksum(c1, `RECEIVED->${status}`, canonicalJson({ id, status, tokenHash: minted.token_sha256 }))
    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: now, previous_checksum: GENESIS, checksum: c1 },
      { from: 'RECEIVED', to: status, timestamp: now, previous_checksum: c1, checksum: c2, reason: degraded ? 'OWN18_PROVIDER_UNAVAILABLE' : 'EMBED_JWT_MINTED' },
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
    this.spans.emit({ name: 'f23.bi.embed_mint', tenantId: principal.tenantId, durationMs: mintMs, status: degraded ? 'DEGRADED' : 'OK', dashboard_id: input.dashboard_id })

    return {
      ok: true,
      statusCode: 201,
      replayed: false,
      record,
      payload: { ...payload, issued_embed_jwt: minted.token },
      event: createCloudEvent({ type: F23_EVENT_TYPE, subject: id, tenantId: principal.tenantId, correlationId, data: { id, dashboard_id: input.dashboard_id, embed_token_sha256: minted.token_sha256 } }),
    }
  }

  getOrList(principal: VerifiedPrincipal, id?: string, correlationId: string = randomUUID()): F23ServiceResult {
    if (!id) {
      return { ok: true, statusCode: 200, records: this.repo.listByTenant(principal.tenantId, 50) }
    }
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const rec = this.repo.findById(principal.tenantId, id)
    if (!rec || rec.deleted_at) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Embedded dashboard schedule not found', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, record: rec, payload: JSON.parse(rec.payload_json) as Record<string, unknown> }
  }

  updateSchedule(principal: VerifiedPrincipal, id: string, rawBody: unknown, correlationId: string = randomUUID()): F23ServiceResult {
    const parsed = F23UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid analytics update payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }) }
    }
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const current = this.repo.findById(principal.tenantId, id)
    if (!current || current.deleted_at) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Embedded dashboard schedule not found or deleted', retryable: false, correlation_id: correlationId }) }
    }
    const prev = JSON.parse(current.payload_json) as Record<string, unknown>
    let tokenSha = String(prev.embed_token_sha256)
    let expUnix = Number(prev.embed_token_exp_unix)
    let rotatedJwt: string | undefined
    if (parsed.data.rotate_embed_token) {
      expUnix = Math.floor(Date.now() / 1000) + (parsed.data.embed_ttl_seconds ?? 900)
      const minted = mintEmbedJwt({
        sub: principal.actorId,
        tenant_id: principal.tenantId,
        dashboard_id: prev.dashboard_id,
        widgets: prev.widget_ids,
        exp: expUnix,
      })
      tokenSha = minted.token_sha256
      rotatedJwt = minted.token
    }

    const nextPayload: Record<string, unknown> = {
      ...prev,
      schedule_cron: parsed.data.schedule_cron ?? prev.schedule_cron,
      embed_token_sha256: tokenSha,
      embed_token_exp_unix: expUnix,
      embed_token_rotation_count: Number(prev.embed_token_rotation_count ?? 0) + (parsed.data.rotate_embed_token ? 1 : 0),
    }
    const nextStatus = parsed.data.status ?? current.status
    const now = new Date().toISOString()
    const nextChecksum = computeAuditChecksum(current.audit_checksum, `${current.status}->${nextStatus}`, canonicalJson({ id, version: current.version + 1, tokenSha }))
    const transitions: StateTransition[] = [
      ...current.transitions,
      { from: current.status, to: nextStatus, timestamp: now, previous_checksum: current.audit_checksum, checksum: nextChecksum, reason: parsed.data.rotate_embed_token ? 'EMBED_JWT_ROTATED' : 'SCHEDULE_UPDATED' },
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
      return { ok: false, statusCode: code, error: createErrorEnvelope({ code: updated.reason, message: `Update failed: ${updated.reason}`, retryable: false, correlation_id: correlationId }) }
    }
    return {
      ok: true,
      statusCode: 200,
      record: updated.record,
      payload: rotatedJwt ? { ...nextPayload, issued_embed_jwt: rotatedJwt } : nextPayload,
      event: createCloudEvent({ type: F23_EVENT_TYPE, subject: id, tenantId: principal.tenantId, correlationId, data: { id, version: updated.record.version, embed_token_sha256: tokenSha } }),
    }
  }

  softDelete(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F23ServiceResult {
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Embedded dashboard schedule not found or already deleted', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
