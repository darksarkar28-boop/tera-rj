import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { VerifiedPrincipal } from '../../server/utils/authGuard.ts'
import { isTrustedTeraBoxHost, validateSafeUrl } from '../../server/utils/security.ts'
import {
  canonicalJson,
  compileBoundedDag,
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
  type PipelineStatus,
  type StateTransition,
} from '../shared/r31_prod_kernel.ts'
import {
  DEFAULT_F01_DAG,
  F01_ENTITY,
  F01_EVENT_TYPE,
  F01CreateRequestSchema,
  F01UpdateRequestSchema,
} from './unified_cloud_link_resolver_preview_schema.ts'

export interface F01ExecutionResult {
  ok: boolean
  statusCode: number
  replayed?: boolean
  record?: PersistedStateRecord
  payload?: Record<string, unknown>
  events?: CloudEventEnvelope<Record<string, unknown>>[]
  error?: ErrorEnvelope
}

export class UnifiedCloudLinkResolverPreviewService {
  private readonly repo: SqliteStateRepository
  private readonly breaker: TenantCircuitBreaker
  private readonly limiter: TenantTokenBucketLimiter
  private readonly spans: OTelSpanRingBuffer

  constructor(
    db: DatabaseSync,
    options: { breaker?: TenantCircuitBreaker; limiter?: TenantTokenBucketLimiter; spans?: OTelSpanRingBuffer } = {},
  ) {
    this.repo = new SqliteStateRepository(db, F01_ENTITY)
    this.breaker = options.breaker ?? new TenantCircuitBreaker(5, 30_000, 15_000)
    this.limiter = options.limiter ?? new TenantTokenBucketLimiter(60, 10)
    this.spans = options.spans ?? new OTelSpanRingBuffer(1000)
  }

  private detectPlatform(url: URL): string {
    const host = url.hostname.toLowerCase()
    if (isTrustedTeraBoxHost(host)) return 'terabox'
    if (host.includes('youtube.com') || host === 'youtu.be') return 'youtube'
    if (host.includes('tiktok.com')) return 'tiktok'
    if (host.includes('instagram.com')) return 'instagram'
    return 'other'
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F01ExecutionResult {
    const started = performance.now()
    const rate = this.limiter.consume(principal.tenantId)
    if (!rate.allowed) {
      return {
        ok: false,
        statusCode: 429,
        error: createErrorEnvelope({
          code: 'OWN31_RATE_LIMITED',
          message: 'Tenant rate limit exceeded',
          retryable: true,
          correlation_id: correlationId,
        }),
      }
    }

    if (!idempotencyKey || !idempotencyKey.trim()) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'OWN31_MISSING_IDEMPOTENCY_KEY',
          message: 'Idempotency-Key header is required',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const parsed = F01CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'OWN31_INVALID_SCHEMA',
          message: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const req = parsed.data
    const safeCheck = validateSafeUrl(req.url)
    if (!safeCheck.valid || !safeCheck.url) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'OWN31_SSRF_BLOCKED',
          message: safeCheck.error || 'URL blocked by SSRF guard',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const dagNodes = req.dag && req.dag.length > 0 ? req.dag : DEFAULT_F01_DAG
    const compiled = compileBoundedDag(dagNodes, 32, 8)
    if (!compiled.ok) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'OWN31_INVALID_DAG',
          message: compiled.message,
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const requestHash = sha256Hex(canonicalJson(req))
    const existing = this.repo.findByIdempotencyKey(principal.tenantId, idempotencyKey)
    if (existing) {
      if (existing.request_hash !== requestHash) {
        return {
          ok: false,
          statusCode: 409,
          error: createErrorEnvelope({
            code: 'OWN31_IDEMPOTENCY_CONFLICT',
            message: 'Idempotency-Key reused with different request payload',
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
        events: [],
      }
    }

    const recordId = randomUUID()
    const now = new Date().toISOString()
    const platform = this.detectPlatform(safeCheck.url)
    const degraded = req.simulate_pool_degraded || this.breaker.getState(principal.tenantId) === 'OPEN'
    if (req.simulate_pool_degraded) {
      this.breaker.recordFailure(principal.tenantId)
    } else {
      this.breaker.recordSuccess(principal.tenantId)
    }

    const filename = safeCheck.url.pathname.split('/').filter(Boolean).pop() || `${platform}_media`
    const proxyUrl = `/api/proxy?url=${encodeURIComponent(safeCheck.url.toString())}`
    const fallbackError = degraded
      ? createErrorEnvelope({
          code: 'OWN18_PROVIDER_UNAVAILABLE',
          message: 'Upstream pool degraded; deterministic offline preview returned',
          retryable: true,
          degraded_fallback_used: true,
          correlation_id: correlationId,
        })
      : undefined

    const payload: Record<string, unknown> = {
      schema_version: SCHEMA_VERSION,
      url: req.url,
      canonical_url: safeCheck.url.toString(),
      platform,
      mode: req.mode,
      dag_order: compiled.order,
      dag_depth: compiled.depth,
      medias: [
        {
          filename,
          category: req.mode === 'media_pdf' ? 'document' : 'media',
          source: degraded ? 'deterministic-fallback' : 'unified-resolver',
          proxy_url: proxyUrl,
          preview_url: proxyUrl,
        },
      ],
      degraded_fallback_used: degraded,
      ...(fallbackError ? { error: fallbackError } : {}),
      correlation_id: correlationId,
      duration_ms: Number((performance.now() - started).toFixed(2)),
    }

    const payloadJson = canonicalJson(payload)
    const transitions: StateTransition[] = []
    const steps: PipelineStatus[] = degraded
      ? ['RECEIVED', 'VALIDATED', 'DEGRADED_FALLBACK']
      : ['RECEIVED', 'VALIDATED', 'PROCESSED', 'COMPLETED']
    let prevChecksum = 'GENESIS'
    let prevState: PipelineStatus | null = null
    const events: CloudEventEnvelope<Record<string, unknown>>[] = []

    for (const step of steps) {
      const checksum = computeAuditChecksum(prevChecksum, `${prevState ?? 'NONE'}->${step}`, payloadJson)
      transitions.push({
        from: prevState,
        to: step,
        timestamp: now,
        previous_checksum: prevChecksum,
        checksum,
      })
      events.push(
        createCloudEvent({
          type: F01_EVENT_TYPE,
          subject: recordId,
          tenantId: principal.tenantId,
          correlationId,
          data: { entity: F01_ENTITY, status: step, audit_checksum: checksum, degraded_fallback_used: degraded },
        }),
      )
      prevChecksum = checksum
      prevState = step
    }

    const record: PersistedStateRecord = {
      id: recordId,
      tenant_id: principal.tenantId,
      idempotency_key: idempotencyKey,
      request_hash: requestHash,
      status: steps[steps.length - 1],
      version: 1,
      payload_json: payloadJson,
      audit_checksum: prevChecksum,
      transitions,
      deleted_at: null,
      created_at: now,
      updated_at: now,
    }

    this.repo.insert(record)
    this.spans.emit({ feature: 'R31-F01', tenantId: principal.tenantId, recordId, status: record.status, durationMs: payload.duration_ms })

    return { ok: true, statusCode: 201, replayed: false, record, payload, events }
  }

  getOrList(principal: VerifiedPrincipal, id?: string): F01ExecutionResult {
    if (!id) {
      const items = this.repo.listByTenant(principal.tenantId)
      return { ok: true, statusCode: 200, payload: { items, count: items.length } }
    }
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return {
        ok: false,
        statusCode: 403,
        error: createErrorEnvelope({
          code: 'TENANT_MISMATCH',
          message: 'Cross-tenant access denied',
          retryable: false,
        }),
      }
    }
    const record = this.repo.findById(principal.tenantId, id)
    if (!record) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({ code: 'OWN31_NOT_FOUND', message: 'Record not found', retryable: false }),
      }
    }
    return { ok: true, statusCode: 200, record, payload: JSON.parse(record.payload_json) as Record<string, unknown> }
  }

  updateOptimistic(principal: VerifiedPrincipal, id: string, rawBody: unknown): F01ExecutionResult {
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return {
        ok: false,
        statusCode: 403,
        error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Cross-tenant access denied', retryable: false }),
      }
    }
    const parsed = F01UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'OWN31_INVALID_SCHEMA',
          message: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
          retryable: false,
        }),
      }
    }
    const current = this.repo.findById(principal.tenantId, id, true)
    if (!current) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'OWN31_NOT_FOUND', message: 'Record not found', retryable: false }) }
    }
    if (current.deleted_at) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'OWN31_DELETED', message: 'Deleted record cannot be updated', retryable: false }) }
    }

    const nextPayload = {
      ...(JSON.parse(current.payload_json) as Record<string, unknown>),
      ...(parsed.data.mode ? { mode: parsed.data.mode } : {}),
      ...(parsed.data.metadata ? { metadata: parsed.data.metadata } : {}),
    }
    const nextJson = canonicalJson(nextPayload)
    const now = new Date().toISOString()
    const nextChecksum = computeAuditChecksum(current.audit_checksum, `${current.status}->COMPLETED`, nextJson)
    const transitions: StateTransition[] = [
      ...current.transitions,
      { from: current.status, to: 'COMPLETED', timestamp: now, previous_checksum: current.audit_checksum, checksum: nextChecksum },
    ]
    const updated = this.repo.updateOptimistic(principal.tenantId, id, parsed.data.expected_version, {
      status: 'COMPLETED',
      payload_json: nextJson,
      audit_checksum: nextChecksum,
      transitions,
      updated_at: now,
    })
    if (!updated.ok) {
      return {
        ok: false,
        statusCode: updated.reason === 'VERSION_CONFLICT' ? 409 : 404,
        error: createErrorEnvelope({
          code: updated.reason === 'VERSION_CONFLICT' ? 'OWN31_VERSION_CONFLICT' : 'OWN31_NOT_FOUND',
          message: updated.reason === 'VERSION_CONFLICT' ? 'Optimistic version conflict' : 'Record not found',
          retryable: false,
        }),
      }
    }
    return { ok: true, statusCode: 200, record: updated.record, payload: nextPayload }
  }

  softDelete(principal: VerifiedPrincipal, id: string): F01ExecutionResult {
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return {
        ok: false,
        statusCode: 403,
        error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Cross-tenant access denied', retryable: false }),
      }
    }
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'OWN31_NOT_FOUND', message: 'Record not found', retryable: false }) }
    }
    return { ok: true, statusCode: 200, payload: { id, deleted: true } }
  }

  getHealth(tenantId = 'default'): Record<string, unknown> {
    return {
      status: this.breaker.getState(tenantId) === 'OPEN' ? 'degraded' : 'ok',
      entity: F01_ENTITY,
      schema_version: SCHEMA_VERSION,
      circuit_state: this.breaker.getState(tenantId),
      otel_spans: this.spans.list().length,
      otel_dropped: this.spans.droppedCount(),
    }
  }
}
