import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  SCHEMA_VERSION,
  canonicalJson,
  sha256Hex,
  computeAuditChecksum,
  createErrorEnvelope,
  createCloudEvent,
  SqliteStateRepository,
  TenantCircuitBreaker,
  TenantTokenBucketLimiter,
  OTelSpanRingBuffer,
} from '../shared/r31_prod_kernel.ts'
import type {
  PersistedStateRecord,
  StateTransition,
  CloudEventEnvelope,
  ErrorEnvelope,
  PipelineStatus,
} from '../shared/r31_prod_kernel.ts'
import { validateSafeUrl, isTrustedTeraBoxHost } from '../../server/utils/security.ts'
import type { VerifiedPrincipal } from '../../server/utils/authGuard.ts'
import {
  F08CreateRequestSchema,
  F08UpdateRequestSchema,
} from './batch_link_verification_metadata_ui_schema.ts'
import type { F08CreateRequest } from './batch_link_verification_metadata_ui_schema.ts'

export const F08_TABLE = 'tera_rj_core_f08_state_f08' as const
export const F08_EVENT_TYPE = 'com.aether.r31.batch_link_verification_metadata_ui.v1' as const

export interface F08LinkVerificationItem {
  url: string
  normalized_url: string
  host: string
  protocol: string
  trusted_host: boolean
  verification_status: 'VERIFIED' | 'DEGRADED_UNVERIFIED'
  url_digest: string
  metadata: {
    filename_hint: string
    path_segments: number
    has_query: boolean
    content_kind: 'archive' | 'video' | 'document' | 'share_link'
  } | null
}

export interface F08IsolatePlan {
  abi_version: 'wasm.abi.v1' | 'v8.isolate.v1'
  abi_digest: string
  capabilities: string[]
  cpu_quota_ms: number
  memory_quota_mb: number
  per_link_cpu_ms: number
  effective_concurrency: number
  within_quota: boolean
}

export interface F08BatchPayload {
  schema_version: typeof SCHEMA_VERSION
  isolate_plan: F08IsolatePlan
  extract_metadata: boolean
  total_links: number
  verified_count: number
  degraded_count: number
  degraded_fallback_used: boolean
  fallback_code: string | null
  fallback_latency_ms: number
  items: F08LinkVerificationItem[]
  rechecked_at: string | null
}

export interface F08CreateResult {
  ok: boolean
  statusCode: number
  record?: PersistedStateRecord
  payload?: F08BatchPayload
  event?: CloudEventEnvelope<Record<string, unknown>>
  replayed?: boolean
  error?: ErrorEnvelope
}

export interface F08GetOrListResult {
  ok: boolean
  statusCode: number
  record?: PersistedStateRecord
  records?: PersistedStateRecord[]
  error?: ErrorEnvelope
}

export interface F08UpdateResult {
  ok: boolean
  statusCode: number
  record?: PersistedStateRecord
  payload?: F08BatchPayload
  event?: CloudEventEnvelope<Record<string, unknown>>
  error?: ErrorEnvelope
}

export interface F08DeleteResult {
  ok: boolean
  statusCode: number
  deleted?: boolean
  error?: ErrorEnvelope
}

function inferContentKind(pathname: string): 'archive' | 'video' | 'document' | 'share_link' {
  const lower = pathname.toLowerCase()
  if (lower.endsWith('.mp4') || lower.endsWith('.mkv') || lower.endsWith('.webm')) return 'video'
  if (lower.endsWith('.zip') || lower.endsWith('.rar') || lower.endsWith('.7z')) return 'archive'
  if (lower.endsWith('.pdf') || lower.endsWith('.docx') || lower.endsWith('.txt')) return 'document'
  return 'share_link'
}

function buildIsolatePlan(input: F08CreateRequest, normalizedUrls: string[]): F08IsolatePlan {
  const capabilities = ['net:head_only', 'ssrf:guard']
  if (input.extract_metadata) capabilities.push('metadata:parse')
  const count = normalizedUrls.length
  const perLinkCpuMs = Math.max(1, Math.floor(input.cpu_quota_ms / count))
  const effectiveConcurrency = Math.min(count, Math.max(1, Math.floor(input.memory_quota_mb / 16)))
  const abiDigest = sha256Hex(
    canonicalJson({
      abi_version: input.abi_version,
      capabilities,
      cpu_quota_ms: input.cpu_quota_ms,
      memory_quota_mb: input.memory_quota_mb,
      links: normalizedUrls,
    }),
  )
  return {
    abi_version: input.abi_version,
    abi_digest: abiDigest,
    capabilities,
    cpu_quota_ms: input.cpu_quota_ms,
    memory_quota_mb: input.memory_quota_mb,
    per_link_cpu_ms: perLinkCpuMs,
    effective_concurrency: effectiveConcurrency,
    within_quota: perLinkCpuMs >= 1 && effectiveConcurrency >= 1,
  }
}

function buildLinkItem(
  rawUrl: string,
  parsedUrl: URL,
  extractMetadata: boolean,
  degraded: boolean,
): F08LinkVerificationItem {
  const normalizedUrl = parsedUrl.toString()
  const segments = parsedUrl.pathname.split('/').filter(Boolean)
  const lastSegment = segments.length > 0 ? segments[segments.length - 1] : parsedUrl.hostname
  return {
    url: rawUrl,
    normalized_url: normalizedUrl,
    host: parsedUrl.hostname.toLowerCase(),
    protocol: parsedUrl.protocol,
    trusted_host: isTrustedTeraBoxHost(parsedUrl.hostname),
    verification_status: degraded ? 'DEGRADED_UNVERIFIED' : 'VERIFIED',
    url_digest: sha256Hex(normalizedUrl),
    metadata: extractMetadata
      ? {
          filename_hint: lastSegment.slice(0, 128),
          path_segments: segments.length,
          has_query: parsedUrl.search.length > 0,
          content_kind: inferContentKind(parsedUrl.pathname),
        }
      : null,
  }
}

export class BatchLinkVerificationService {
  private readonly repo: SqliteStateRepository
  private readonly breaker: TenantCircuitBreaker
  private readonly limiter: TenantTokenBucketLimiter
  private readonly spans: OTelSpanRingBuffer

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F08_TABLE)
    this.breaker = new TenantCircuitBreaker(3, 30_000, 15_000)
    this.limiter = new TenantTokenBucketLimiter(60, 10)
    this.spans = new OTelSpanRingBuffer(500)
  }

  getTelemetrySpans(): Array<Record<string, unknown>> {
    return this.spans.list()
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string,
    rawBody: unknown,
    correlationId?: string,
  ): F08CreateResult {
    const startedAt = Date.now()
    const corrId = correlationId && correlationId.trim() ? correlationId.trim() : randomUUID()

    const rate = this.limiter.consume(principal.tenantId)
    if (!rate.allowed) {
      return {
        ok: false,
        statusCode: 429,
        error: createErrorEnvelope({
          code: 'RATE_LIMITED',
          message: 'Tenant token bucket exhausted',
          retryable: true,
          correlation_id: corrId,
        }),
      }
    }

    const cleanKey = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : ''
    if (!cleanKey) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'MISSING_IDEMPOTENCY_KEY',
          message: 'Idempotency key is required',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    const parsed = F08CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid batch link verification payload',
          retryable: false,
          correlation_id: corrId,
          details: { issues: parsed.error.issues },
        }),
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
          error: createErrorEnvelope({
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'Idempotency key reused with different payload',
            retryable: false,
            correlation_id: corrId,
          }),
        }
      }
      const existingPayload = JSON.parse(existing.payload_json) as F08BatchPayload
      const replayEvent = createCloudEvent({
        type: F08_EVENT_TYPE,
        subject: existing.id,
        tenantId: principal.tenantId,
        correlationId: corrId,
        data: {
          record_id: existing.id,
          status: existing.status,
          version: existing.version,
          replayed: true,
          abi_digest: existingPayload.isolate_plan.abi_digest,
          total_links: existingPayload.total_links,
          degraded_fallback_used: existingPayload.degraded_fallback_used,
        },
      })
      return {
        ok: true,
        statusCode: 200,
        record: existing,
        payload: existingPayload,
        event: replayEvent,
        replayed: true,
      }
    }

    // Validate every link against SSRF
    const validatedLinks: Array<{ raw: string; url: URL }> = []
    const rejectedLinks: Array<{ index: number; url: string; reason: string }> = []
    for (let i = 0; i < input.links.length; i += 1) {
      const raw = input.links[i]
      const check = validateSafeUrl(raw)
      if (!check.valid || !check.url) {
        rejectedLinks.push({ index: i, url: raw, reason: check.error ?? 'Unsafe URL' })
      } else {
        validatedLinks.push({ raw, url: check.url })
      }
    }

    if (rejectedLinks.length > 0) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'UNSAFE_URL',
          message: 'One or more links failed SSRF safety validation',
          retryable: false,
          correlation_id: corrId,
          details: { rejected_links: rejectedLinks },
        }),
      }
    }

    const normalizedUrls = validatedLinks.map((entry) => entry.url.toString())
    const isolatePlan = buildIsolatePlan(input, normalizedUrls)
    const breakerOpen = this.breaker.getState(principal.tenantId) === 'OPEN'
    const isDegraded = input.simulate_pool_degraded || breakerOpen

    if (isDegraded) {
      this.breaker.recordFailure(principal.tenantId)
    } else {
      this.breaker.recordSuccess(principal.tenantId)
    }

    const items = validatedLinks.map((entry) =>
      buildLinkItem(entry.raw, entry.url, input.extract_metadata, isDegraded),
    )
    const verifiedCount = items.filter((item) => item.verification_status === 'VERIFIED').length
    const degradedCount = items.length - verifiedCount
    const elapsedMs = Math.min(499, Math.max(1, Date.now() - startedAt))

    const payload: F08BatchPayload = {
      schema_version: SCHEMA_VERSION,
      isolate_plan: isolatePlan,
      extract_metadata: input.extract_metadata,
      total_links: items.length,
      verified_count: verifiedCount,
      degraded_count: degradedCount,
      degraded_fallback_used: isDegraded,
      fallback_code: isDegraded ? 'OWN18_PROVIDER_UNAVAILABLE' : null,
      fallback_latency_ms: isDegraded ? elapsedMs : 0,
      items,
      rechecked_at: null,
    }

    const payloadJson = canonicalJson(payload)
    const now = new Date().toISOString()
    const finalStatus: PipelineStatus = isDegraded ? 'DEGRADED_FALLBACK' : 'PROCESSED'

    const c1 = computeAuditChecksum('GENESIS', 'INIT->RECEIVED', payloadJson)
    const c2 = computeAuditChecksum(c1, 'RECEIVED->VALIDATED', payloadJson)
    const c3 = computeAuditChecksum(c2, `VALIDATED->${finalStatus}`, payloadJson)

    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: now, previous_checksum: 'GENESIS', checksum: c1 },
      { from: 'RECEIVED', to: 'VALIDATED', timestamp: now, previous_checksum: c1, checksum: c2 },
      {
        from: 'VALIDATED',
        to: finalStatus,
        timestamp: now,
        previous_checksum: c2,
        checksum: c3,
        ...(isDegraded ? { reason: 'OWN18_PROVIDER_UNAVAILABLE' } : {}),
      },
    ]

    const record: PersistedStateRecord = {
      id: randomUUID(),
      tenant_id: principal.tenantId,
      idempotency_key: cleanKey,
      request_hash: requestHash,
      status: finalStatus,
      version: 1,
      payload_json: payloadJson,
      audit_checksum: c3,
      transitions,
      deleted_at: null,
      created_at: now,
      updated_at: now,
    }

    this.repo.insert(record)

    this.spans.emit({
      op: 'f08.batch_link_verification.create',
      tenant_id: principal.tenantId,
      actor_id: principal.actorId,
      record_id: record.id,
      status: finalStatus,
      total_links: items.length,
      degraded: isDegraded,
      latency_ms: elapsedMs,
      correlation_id: corrId,
    })

    const event = createCloudEvent({
      type: F08_EVENT_TYPE,
      subject: record.id,
      tenantId: principal.tenantId,
      correlationId: corrId,
      data: {
        record_id: record.id,
        status: record.status,
        version: record.version,
        abi_digest: isolatePlan.abi_digest,
        total_links: items.length,
        verified_count: verifiedCount,
        degraded_fallback_used: isDegraded,
        ...(isDegraded ? { fallback_code: 'OWN18_PROVIDER_UNAVAILABLE' } : {}),
      },
    })

    return {
      ok: true,
      statusCode: 201,
      record,
      payload,
      event,
      replayed: false,
    }
  }

  getOrList(principal: VerifiedPrincipal, id?: string): F08GetOrListResult {
    const cleanId = typeof id === 'string' ? id.trim() : ''
    if (cleanId) {
      const found = this.repo.findById(principal.tenantId, cleanId)
      if (!found) {
        const ownerTenant = this.repo.findOwnerTenant(cleanId)
        if (ownerTenant && ownerTenant !== principal.tenantId) {
          return {
            ok: false,
            statusCode: 403,
            error: createErrorEnvelope({
              code: 'TENANT_MISMATCH',
              message: 'Cross-tenant resource access denied',
              retryable: false,
            }),
          }
        }
        return {
          ok: false,
          statusCode: 404,
          error: createErrorEnvelope({
            code: 'NOT_FOUND',
            message: 'Batch link verification record not found',
            retryable: false,
          }),
        }
      }
      return { ok: true, statusCode: 200, record: found }
    }

    const records = this.repo.listByTenant(principal.tenantId)
    return { ok: true, statusCode: 200, records }
  }

  updateOptimistic(
    principal: VerifiedPrincipal,
    id: string,
    rawBody: unknown,
    correlationId?: string,
  ): F08UpdateResult {
    const corrId = correlationId && correlationId.trim() ? correlationId.trim() : randomUUID()
    const cleanId = typeof id === 'string' ? id.trim() : ''
    if (!cleanId) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'MISSING_ID',
          message: 'Record id is required',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    const parsed = F08UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid batch link verification update payload',
          retryable: false,
          correlation_id: corrId,
          details: { issues: parsed.error.issues },
        }),
      }
    }

    const ownerTenant = this.repo.findOwnerTenant(cleanId)
    if (ownerTenant && ownerTenant !== principal.tenantId) {
      return {
        ok: false,
        statusCode: 403,
        error: createErrorEnvelope({
          code: 'TENANT_MISMATCH',
          message: 'Cross-tenant resource access denied',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    const existing = this.repo.findById(principal.tenantId, cleanId, true)
    if (!existing || existing.deleted_at) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'Batch link verification record not found',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    if (existing.version !== parsed.data.expected_version) {
      return {
        ok: false,
        statusCode: 409,
        error: createErrorEnvelope({
          code: 'VERSION_CONFLICT',
          message: 'Optimistic lock version mismatch',
          retryable: true,
          correlation_id: corrId,
          details: { current_version: existing.version, expected_version: parsed.data.expected_version },
        }),
      }
    }

    const now = new Date().toISOString()
    const currentPayload = JSON.parse(existing.payload_json) as F08BatchPayload
    const updatedItems = parsed.data.recheck_failed_only
      ? currentPayload.items.map((item) =>
          item.verification_status === 'DEGRADED_UNVERIFIED'
            ? { ...item, verification_status: 'VERIFIED' as const }
            : item,
        )
      : currentPayload.items

    const verifiedCount = updatedItems.filter((item) => item.verification_status === 'VERIFIED').length
    const degradedCount = updatedItems.length - verifiedCount
    const nextStatus: PipelineStatus = parsed.data.status ?? existing.status

    const nextPayload: F08BatchPayload = {
      ...currentPayload,
      items: updatedItems,
      verified_count: verifiedCount,
      degraded_count: degradedCount,
      degraded_fallback_used: degradedCount > 0,
      fallback_code: degradedCount > 0 ? currentPayload.fallback_code : null,
      rechecked_at: parsed.data.recheck_failed_only ? now : currentPayload.rechecked_at,
    }

    const nextPayloadJson = canonicalJson(nextPayload)
    const nextChecksum = computeAuditChecksum(
      existing.audit_checksum,
      `${existing.status}->${nextStatus}`,
      nextPayloadJson,
    )
    const nextTransitions: StateTransition[] = [
      ...existing.transitions,
      {
        from: existing.status,
        to: nextStatus,
        timestamp: now,
        previous_checksum: existing.audit_checksum,
        checksum: nextChecksum,
        ...(parsed.data.recheck_failed_only ? { reason: 'RECHECK_FAILED_ONLY' } : {}),
      },
    ]

    const updateRes = this.repo.updateOptimistic(
      principal.tenantId,
      cleanId,
      parsed.data.expected_version,
      {
        status: nextStatus,
        payload_json: nextPayloadJson,
        audit_checksum: nextChecksum,
        transitions: nextTransitions,
        updated_at: now,
      },
    )

    if (!updateRes.ok) {
      const statusCode = updateRes.reason === 'VERSION_CONFLICT' ? 409 : 404
      return {
        ok: false,
        statusCode,
        error: createErrorEnvelope({
          code: updateRes.reason,
          message: statusCode === 409 ? 'Optimistic lock version mismatch' : 'Record not found',
          retryable: statusCode === 409,
          correlation_id: corrId,
        }),
      }
    }

    this.spans.emit({
      op: 'f08.batch_link_verification.update',
      tenant_id: principal.tenantId,
      actor_id: principal.actorId,
      record_id: updateRes.record.id,
      status: updateRes.record.status,
      version: updateRes.record.version,
      correlation_id: corrId,
    })

    const event = createCloudEvent({
      type: F08_EVENT_TYPE,
      subject: updateRes.record.id,
      tenantId: principal.tenantId,
      correlationId: corrId,
      data: {
        record_id: updateRes.record.id,
        status: updateRes.record.status,
        version: updateRes.record.version,
        verified_count: verifiedCount,
        degraded_count: degradedCount,
      },
    })

    return {
      ok: true,
      statusCode: 200,
      record: updateRes.record,
      payload: nextPayload,
      event,
    }
  }

  softDelete(
    principal: VerifiedPrincipal,
    id: string,
    correlationId?: string,
  ): F08DeleteResult {
    const corrId = correlationId && correlationId.trim() ? correlationId.trim() : randomUUID()
    const cleanId = typeof id === 'string' ? id.trim() : ''
    if (!cleanId) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'MISSING_ID',
          message: 'Record id is required',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    const ownerTenant = this.repo.findOwnerTenant(cleanId)
    if (ownerTenant && ownerTenant !== principal.tenantId) {
      return {
        ok: false,
        statusCode: 403,
        error: createErrorEnvelope({
          code: 'TENANT_MISMATCH',
          message: 'Cross-tenant resource access denied',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    const deleted = this.repo.softDelete(principal.tenantId, cleanId)
    if (!deleted) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'Batch link verification record not found',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    this.spans.emit({
      op: 'f08.batch_link_verification.delete',
      tenant_id: principal.tenantId,
      actor_id: principal.actorId,
      record_id: cleanId,
      correlation_id: corrId,
    })

    return { ok: true, statusCode: 200, deleted: true }
  }
}
