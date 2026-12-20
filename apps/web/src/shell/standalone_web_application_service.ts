import { randomUUID, timingSafeEqual } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { VerifiedPrincipal } from '../../../../server/utils/authGuard.ts'
import { getValidatedEnv } from '../../../../server/utils/env.ts'
import {
  canonicalJson,
  computeAuditChecksum,
  createCloudEvent,
  createErrorEnvelope,
  hmacSha256Hex,
  OTelSpanRingBuffer,
  sha256Hex,
  SqliteStateRepository,
  TenantCircuitBreaker,
  TenantTokenBucketLimiter,
  type CloudEventEnvelope,
  type ErrorEnvelope,
  type PersistedStateRecord,
  type StateTransition,
} from '../../../../core/shared/r31_prod_kernel.ts'
import {
  F38_CONTRACT,
  F38_EVENT_TYPE,
  F38_STATE_TABLE,
  F38CreateRequestSchema,
  F38UpdateRequestSchema,
} from './standalone_web_application_schema.ts'

export interface F38ServiceResult {
  ok: boolean
  statusCode: number
  record?: PersistedStateRecord
  records?: PersistedStateRecord[]
  payload?: Record<string, unknown>
  bootstrap?: Record<string, unknown>
  event?: CloudEventEnvelope<Record<string, unknown>>
  replayed?: boolean
  deleted?: boolean
  error?: ErrorEnvelope
}

const GENESIS = '0'.repeat(64)

function signSessionBootstrap(claims: Record<string, unknown>): { claims_sha256: string; bootstrap_signature_hex: string } {
  const env = getValidatedEnv()
  const canonical = canonicalJson(claims)
  return {
    claims_sha256: sha256Hex(canonical),
    bootstrap_signature_hex: hmacSha256Hex(canonical, env.TERA_RJ_AUTH_SIGNING_SECRET),
  }
}

export function verifySessionBootstrapSignature(claims: Record<string, unknown>, sigHex: string): boolean {
  const env = getValidatedEnv()
  const expected = Buffer.from(hmacSha256Hex(canonicalJson(claims), env.TERA_RJ_AUTH_SIGNING_SECRET), 'hex')
  const provided = Buffer.from(sigHex, 'hex')
  if (expected.length === 0 || expected.length !== provided.length) return false
  return timingSafeEqual(expected, provided)
}

export class StandaloneWebAppService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
  private readonly limiter = new TenantTokenBucketLimiter(100, 20)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F38_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F38ServiceResult {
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
    const parsed = F38CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid standalone web workspace session payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }),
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
          error: createErrorEnvelope({ code: 'IDEMPOTENCY_CONFLICT', message: 'Idempotency-Key already used with different payload', retryable: false, correlation_id: correlationId }),
        }
      }
      return {
        ok: true,
        statusCode: 200,
        record: existing,
        payload: JSON.parse(existing.payload_json) as Record<string, unknown>,
        replayed: true,
      }
    }

    const degraded = input.sibling_services_offline || this.breaker.getState(principal.tenantId) === 'OPEN'
    if (input.sibling_services_offline) {
      this.breaker.recordFailure(principal.tenantId)
    } else {
      this.breaker.recordSuccess(principal.tenantId)
    }

    const coreWebVitals = {
      lcp_ms: input.lcp_ms,
      cls: input.cls,
      inp_ms: input.inp_ms,
      sla_lcp_under_1200ms: input.lcp_ms < 1200,
      sla_cls_under_0_05: input.cls < 0.05,
      sla_inp_under_100ms: input.inp_ms < 100,
    }

    const claims = {
      tenant_id: principal.tenantId,
      user_id: input.user_id,
      workspace_route: input.workspace_route,
      plan_tier: input.plan_tier,
      standalone_mode: true,
    }
    const signed = signSessionBootstrap(claims)

    const payload: Record<string, unknown> = {
      contract: F38_CONTRACT,
      user_id: input.user_id,
      workspace_route: input.workspace_route,
      available_routes: ['/player', '/downloader', '/pairdrop', '/remove-bg', '/slop-spector', '/skillspector'],
      onboarding_steps_completed: input.onboarding_steps_completed,
      command_palette_shortcuts: input.command_palette_shortcuts,
      wcag_high_contrast: input.wcag_high_contrast,
      wcag_level: '2.2-AA',
      plan_tier: input.plan_tier,
      standalone_mode: true,
      degraded_fallback_used: degraded,
      core_web_vitals: coreWebVitals,
      bootstrap_claims: claims,
      claims_sha256: signed.claims_sha256,
      bootstrap_signature_hex: signed.bootstrap_signature_hex,
      metadata: input.metadata ?? {},
    }

    const now = new Date().toISOString()
    const id = `f38_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const payloadJson = canonicalJson(payload)
    const status = degraded ? 'DEGRADED_FALLBACK' : 'COMPLETED'
    const c1 = computeAuditChecksum(GENESIS, 'RECEIVED', payloadJson)
    const c2 = computeAuditChecksum(c1, status, payloadJson)
    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: now, previous_checksum: GENESIS, checksum: c1 },
      { from: 'RECEIVED', to: status, timestamp: now, previous_checksum: c1, checksum: c2, reason: degraded ? 'sibling_services_offline_standalone_fallback' : 'web_session_bootstrapped' },
    ]

    const record: PersistedStateRecord = {
      id,
      tenant_id: principal.tenantId,
      idempotency_key: cleanKey,
      request_hash: requestHash,
      status,
      version: 1,
      payload_json: payloadJson,
      audit_checksum: c2,
      transitions,
      deleted_at: null,
      created_at: now,
      updated_at: now,
    }
    this.repo.insert(record)

    const event = createCloudEvent({
      source: '/tera-rj/apps/web/shell',
      type: F38_EVENT_TYPE,
      subject: id,
      tenantId: principal.tenantId,
      correlationId,
      data: { id, user_id: input.user_id, workspace_route: input.workspace_route, status, degraded_fallback_used: degraded },
    })

    this.spans.emit({ name: 'f38.createOrReplay', tenant_id: principal.tenantId, duration_ms: performance.now() - started, status: 'ok', attributes: { status } })
    return { ok: true, statusCode: 201, record, payload, event, replayed: false }
  }

  bootstrapSession(principal: VerifiedPrincipal, correlationId: string = randomUUID()): F38ServiceResult {
    const rl = this.limiter.consume(principal.tenantId)
    if (!rl.allowed) {
      return {
        ok: false,
        statusCode: 429,
        error: createErrorEnvelope({ code: 'RATE_LIMITED', message: 'Tenant rate limit exceeded', retryable: true, correlation_id: correlationId }),
      }
    }
    const records = this.repo.listByTenant(principal.tenantId, 1)
    const latest = records[0]
    const prefs = latest ? (JSON.parse(latest.payload_json) as Record<string, unknown>) : null
    const claims = {
      tenant_id: principal.tenantId,
      actor_id: principal.actorId,
      roles: principal.roles,
      standalone_mode: true,
    }
    const signed = signSessionBootstrap(claims)
    return {
      ok: true,
      statusCode: 200,
      bootstrap: {
        contract: F38_CONTRACT,
        tenant_id: principal.tenantId,
        actor_id: principal.actorId,
        roles: principal.roles,
        routes: ['/player', '/downloader', '/pairdrop', '/remove-bg', '/slop-spector', '/skillspector'],
        active_session_id: latest?.id ?? null,
        prefs,
        standalone_mode: true,
        degraded_fallback_used: this.breaker.getState(principal.tenantId) === 'OPEN',
        bootstrap_claims: claims,
        claims_sha256: signed.claims_sha256,
        bootstrap_signature_hex: signed.bootstrap_signature_hex,
      },
    }
  }

  listRecords(principal: VerifiedPrincipal): F38ServiceResult {
    const records = this.repo.listByTenant(principal.tenantId, 50)
    return { ok: true, statusCode: 200, records }
  }

  getRecord(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F38ServiceResult {
    const record = this.repo.findById(principal.tenantId, id)
    if (!record || record.deleted_at) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Standalone web session not found', retryable: false, correlation_id: correlationId }),
      }
    }
    return { ok: true, statusCode: 200, record, payload: JSON.parse(record.payload_json) as Record<string, unknown> }
  }

  updateRecord(
    principal: VerifiedPrincipal,
    id: string,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F38ServiceResult {
    const parsed = F38UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid update payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }),
      }
    }
    const existing = this.repo.findById(principal.tenantId, id)
    if (!existing || existing.deleted_at) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Standalone web session not found', retryable: false, correlation_id: correlationId }),
      }
    }
    const prevPayload = JSON.parse(existing.payload_json) as Record<string, unknown>
    const input = parsed.data
    const lcpMs = input.lcp_ms ?? Number((prevPayload.core_web_vitals as Record<string, unknown> | undefined)?.lcp_ms ?? 780)
    const cls = input.cls ?? Number((prevPayload.core_web_vitals as Record<string, unknown> | undefined)?.cls ?? 0.02)
    const inpMs = input.inp_ms ?? Number((prevPayload.core_web_vitals as Record<string, unknown> | undefined)?.inp_ms ?? 48)
    const degraded = input.sibling_services_offline ?? Boolean(prevPayload.degraded_fallback_used)
    const nextRoute = input.workspace_route ?? String(prevPayload.workspace_route ?? '/player')
    const nextPlan = input.plan_tier ?? String(prevPayload.plan_tier ?? 'pro')

    const claims = {
      tenant_id: principal.tenantId,
      user_id: String(prevPayload.user_id ?? principal.actorId),
      workspace_route: nextRoute,
      plan_tier: nextPlan,
      standalone_mode: true,
    }
    const signed = signSessionBootstrap(claims)

    const nextPayload: Record<string, unknown> = {
      ...prevPayload,
      workspace_route: nextRoute,
      onboarding_steps_completed: input.onboarding_steps_completed ?? prevPayload.onboarding_steps_completed,
      command_palette_shortcuts: input.command_palette_shortcuts ?? prevPayload.command_palette_shortcuts,
      wcag_high_contrast: input.wcag_high_contrast ?? prevPayload.wcag_high_contrast,
      plan_tier: nextPlan,
      degraded_fallback_used: degraded,
      core_web_vitals: {
        lcp_ms: lcpMs,
        cls,
        inp_ms: inpMs,
        sla_lcp_under_1200ms: lcpMs < 1200,
        sla_cls_under_0_05: cls < 0.05,
        sla_inp_under_100ms: inpMs < 100,
      },
      bootstrap_claims: claims,
      claims_sha256: signed.claims_sha256,
      bootstrap_signature_hex: signed.bootstrap_signature_hex,
      metadata: input.metadata ?? prevPayload.metadata ?? {},
    }

    const now = new Date().toISOString()
    const nextJson = canonicalJson(nextPayload)
    const nextStatus = degraded ? 'DEGRADED_FALLBACK' : 'COMPLETED'
    const checksum = computeAuditChecksum(existing.audit_checksum, nextStatus, nextJson)
    const nextTransitions: StateTransition[] = [
      ...existing.transitions,
      { from: existing.status, to: nextStatus, timestamp: now, previous_checksum: existing.audit_checksum, checksum, reason: 'web_session_updated' },
    ]

    const updated = this.repo.updateOptimistic(
      principal.tenantId,
      id,
      input.expected_version,
      {
        status: nextStatus,
        payload_json: nextJson,
        audit_checksum: checksum,
        transitions: nextTransitions,
        updated_at: now,
      },
    )
    if (!updated.ok) {
      if (updated.reason === 'VERSION_CONFLICT') {
        return {
          ok: false,
          statusCode: 409,
          error: createErrorEnvelope({ code: 'OPTIMISTIC_LOCK_CONFLICT', message: 'Version mismatch during update', retryable: true, correlation_id: correlationId }),
        }
      }
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Standalone web session not found', retryable: false, correlation_id: correlationId }),
      }
    }
    return { ok: true, statusCode: 200, record: updated.record, payload: nextPayload }
  }

  deleteRecord(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F38ServiceResult {
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Standalone web session not found or already deleted', retryable: false, correlation_id: correlationId }),
      }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
