import { randomUUID } from 'node:crypto'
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
  F10_CONTRACT,
  F10_EVENT_TYPE,
  F10_STATE_TABLE,
  F10CreateRequestSchema,
  F10UpdateRequestSchema,
} from './r38_unified_ai_router_dlp_guardrails_schema.ts'

export interface F10ServiceResult {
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

interface ModelCandidate {
  id: string
  tier: 'fast' | 'balanced' | 'reasoning'
  cost_per_1k_usd: number
  latency_p95_ms: number
  quality_score: number
}

const MODEL_CATALOG: ModelCandidate[] = [
  { id: 'r38-flash-lite', tier: 'fast', cost_per_1k_usd: 0.0004, latency_p95_ms: 280, quality_score: 0.78 },
  { id: 'r38-balanced-pro', tier: 'balanced', cost_per_1k_usd: 0.002, latency_p95_ms: 750, quality_score: 0.89 },
  { id: 'r38-reasoning-max', tier: 'reasoning', cost_per_1k_usd: 0.012, latency_p95_ms: 2100, quality_score: 0.96 },
]

export function applyDlpRedaction(input: string): { redacted: string; findings: Array<{ type: string; count: number }> } {
  const rules: Array<{ type: string; regex: RegExp; replacement: string }> = [
    { type: 'EMAIL', regex: /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, replacement: '[REDACTED_EMAIL]' },
    { type: 'API_KEY', regex: /\b(?:sk-|ghp_|AIza|trj_)[A-Za-z0-9_-]{16,}\b/g, replacement: '[REDACTED_SECRET]' },
    { type: 'PHONE', regex: /\b(?:\+?\d{1,3}[\s-]?)?(?:\d{10}|\d{3}[\s-]\d{3}[\s-]\d{4})\b/g, replacement: '[REDACTED_PHONE]' },
    { type: 'IPV4', regex: /\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b/g, replacement: '[REDACTED_IP]' },
  ]
  let redacted = input
  const findings: Array<{ type: string; count: number }> = []
  for (const rule of rules) {
    const matches = redacted.match(rule.regex)
    if (matches && matches.length > 0) {
      findings.push({ type: rule.type, count: matches.length })
      redacted = redacted.replace(rule.regex, rule.replacement)
    }
  }
  return { redacted, findings }
}

function selectParetoModel(taskTier: 'fast' | 'balanced' | 'reasoning', maxCostUsd: number, maxLatencyMs: number, degraded: boolean): ModelCandidate {
  if (degraded) return MODEL_CATALOG[0]
  const eligible = MODEL_CATALOG.filter((m) => m.cost_per_1k_usd <= maxCostUsd && m.latency_p95_ms <= maxLatencyMs)
  if (eligible.length === 0) return MODEL_CATALOG[0]
  const exact = eligible.find((m) => m.tier === taskTier)
  if (exact) return exact
  return [...eligible].sort((a, b) => b.quality_score - a.quality_score || a.cost_per_1k_usd - b.cost_per_1k_usd)[0]
}

export class R38UnifiedAiRouterService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
  private readonly limiter = new TenantTokenBucketLimiter(120, 20)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F10_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F10ServiceResult {
    const started = performance.now()
    const cleanKey = (idempotencyKey ?? '').trim()
    if (!cleanKey) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'MISSING_IDEMPOTENCY_KEY', message: 'Idempotency-Key header is required', retryable: false, correlation_id: correlationId }) }
    }
    const rl = this.limiter.consume(principal.tenantId)
    if (!rl.allowed) {
      return { ok: false, statusCode: 429, error: createErrorEnvelope({ code: 'RATE_LIMITED', message: 'Tenant rate limit exceeded', retryable: true, correlation_id: correlationId }) }
    }
    const parsed = F10CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid AI router request payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }) }
    }
    const input = parsed.data
    const requestHash = sha256Hex(canonicalJson(input))
    const existing = this.repo.findByIdempotencyKey(principal.tenantId, cleanKey)
    if (existing) {
      if (existing.request_hash !== requestHash) {
        return { ok: false, statusCode: 409, error: createErrorEnvelope({ code: 'IDEMPOTENCY_CONFLICT', message: 'Idempotency-Key reused with different payload', retryable: false, correlation_id: correlationId }) }
      }
      return {
        ok: true,
        statusCode: 200,
        replayed: true,
        record: existing,
        payload: JSON.parse(existing.payload_json) as Record<string, unknown>,
        event: createCloudEvent({ type: F10_EVENT_TYPE, subject: existing.id, tenantId: principal.tenantId, correlationId, data: { id: existing.id, replayed: true } }),
      }
    }

    const degraded = input.simulate_pool_degraded || this.breaker.getState(principal.tenantId) === 'OPEN'
    if (input.simulate_pool_degraded) this.breaker.recordFailure(principal.tenantId)
    else if (!degraded) this.breaker.recordSuccess(principal.tenantId)

    const dlp = input.dlp_redact ? applyDlpRedaction(input.prompt) : { redacted: input.prompt, findings: [] }
    const selected = selectParetoModel(input.task_tier, input.max_cost_usd, input.max_latency_ms, degraded)
    const promptDigest = sha256Hex(dlp.redacted)
    const routerOverheadMs = Number((performance.now() - started).toFixed(3))

    const payload: Record<string, unknown> = {
      schema_version: SCHEMA_VERSION,
      contract: F10_CONTRACT,
      selected_model: selected.id,
      task_tier: input.task_tier,
      estimated_cost_usd: selected.cost_per_1k_usd,
      estimated_latency_ms: selected.latency_p95_ms,
      quality_score: selected.quality_score,
      dlp_redacted: input.dlp_redact,
      dlp_findings: dlp.findings,
      sanitized_prompt_preview: dlp.redacted.slice(0, 240),
      prompt_sha256: promptDigest,
      router_overhead_ms: routerOverheadMs,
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
      { from: 'RECEIVED', to: status, timestamp: ts, previous_checksum: c1, checksum: c2, ...(degraded ? { reason: 'OWN18_PROVIDER_UNAVAILABLE' } : {}) },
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
    this.spans.emit({ op: 'f10.route', tenant_id: principal.tenantId, model: selected.id, dlp_hits: dlp.findings.length })
    return {
      ok: true,
      statusCode: 201,
      replayed: false,
      record,
      payload,
      event: createCloudEvent({ type: F10_EVENT_TYPE, subject: record.id, tenantId: principal.tenantId, correlationId, data: { id: record.id, model: selected.id, status } }),
    }
  }

  getOrList(principal: VerifiedPrincipal, id?: string): F10ServiceResult {
    if (id) {
      const found = this.repo.findById(principal.tenantId, id, false)
      if (!found) {
        const owner = this.repo.findOwnerTenant(id)
        if (owner && owner !== principal.tenantId) {
          return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Cross-tenant access denied', retryable: false, correlation_id: randomUUID() }) }
        }
        return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'AI routing trace not found', retryable: false, correlation_id: randomUUID() }) }
      }
      return { ok: true, statusCode: 200, record: found, payload: JSON.parse(found.payload_json) as Record<string, unknown> }
    }
    return { ok: true, statusCode: 200, records: this.repo.listByTenant(principal.tenantId, 50) }
  }

  updateOptimistic(principal: VerifiedPrincipal, id: string, rawBody: unknown, correlationId: string = randomUUID()): F10ServiceResult {
    const parsed = F10UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid AI router update payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }) }
    }
    const existing = this.repo.findById(principal.tenantId, id, false)
    if (!existing) {
      const owner = this.repo.findOwnerTenant(id)
      if (owner && owner !== principal.tenantId) {
        return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Cross-tenant access denied', retryable: false, correlation_id: correlationId }) }
      }
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'AI routing trace not found', retryable: false, correlation_id: correlationId }) }
    }
    const input = parsed.data
    if (existing.version !== input.expected_version) {
      return { ok: false, statusCode: 409, error: createErrorEnvelope({ code: 'VERSION_CONFLICT', message: `Expected version ${input.expected_version} but current is ${existing.version}`, retryable: true, correlation_id: correlationId }) }
    }
    const current = JSON.parse(existing.payload_json) as Record<string, unknown>
    const nextPayload: Record<string, unknown> = {
      ...current,
      ...(input.task_tier ? { task_tier: input.task_tier } : {}),
      ...(input.override_model ? { selected_model: input.override_model } : {}),
    }
    const payloadJson = canonicalJson(nextPayload)
    const now = new Date().toISOString()
    const nextStatus = input.status ?? existing.status
    const nextChecksum = computeAuditChecksum(existing.audit_checksum, `${existing.status}->${nextStatus}`, payloadJson)
    const updated = this.repo.updateOptimistic(principal.tenantId, id, input.expected_version, {
      status: nextStatus,
      payload_json: payloadJson,
      audit_checksum: nextChecksum,
      transitions: [...existing.transitions, { from: existing.status, to: nextStatus, timestamp: now, previous_checksum: existing.audit_checksum, checksum: nextChecksum }],
      updated_at: now,
    })
    if (!updated.ok) {
      return { ok: false, statusCode: updated.reason === 'NOT_FOUND' ? 404 : 409, error: createErrorEnvelope({ code: updated.reason, message: 'Concurrent modification detected', retryable: true, correlation_id: correlationId }) }
    }
    return {
      ok: true,
      statusCode: 200,
      record: updated.record,
      payload: nextPayload,
      event: createCloudEvent({ type: F10_EVENT_TYPE, subject: id, tenantId: principal.tenantId, correlationId, data: { id, version: updated.record.version, status: nextStatus } }),
    }
  }

  softDelete(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F10ServiceResult {
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Cross-tenant access denied', retryable: false, correlation_id: correlationId }) }
    }
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'AI routing trace not found', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
