import { randomUUID, timingSafeEqual } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  SCHEMA_VERSION,
  canonicalJson,
  sha256Hex,
  hmacSha256Hex,
  computeAuditChecksum,
  createErrorEnvelope,
  createCloudEvent,
  SqliteStateRepository,
  TenantCircuitBreaker,
  TenantTokenBucketLimiter,
  OTelSpanRingBuffer,
  type PersistedStateRecord,
  type StateTransition,
  type CloudEventEnvelope,
  type ErrorEnvelope,
  type PipelineStatus,
} from '../../core/shared/r31_prod_kernel.ts'
import { getValidatedEnv } from '../../server/utils/env.ts'
import {
  F47_CONTRACT_VERSION,
  F47_EVENT_TYPE,
  F47_STATE_TABLE,
  F47CreateRequestSchema,
  F47UpdateRequestSchema,
  type F47ArchiveFormat,
} from './remote_archive_selective_peek_schema.ts'

export interface F47RequestContext {
  tenantId: string
  actorId: string
  idempotencyKey?: string
  correlationId?: string
}

export interface F47ArchivePeekPayload {
  schema_version: typeof SCHEMA_VERSION
  archive_url: string
  archive_format: F47ArchiveFormat
  total_archive_bytes: number
  solid_archive: boolean
  selected_paths: string[]
  central_dir_latency_ms: number
  manifest_digest: string
  manifest_signature: string
  degraded_fallback_used: boolean
  warning: string | null
  metadata: Record<string, unknown>
}

export interface F47RecordView {
  id: string
  tenant_id: string
  idempotency_key: string
  status: PipelineStatus
  version: number
  audit_checksum: string
  transitions: StateTransition[]
  payload: F47ArchivePeekPayload
  created_at: string
  updated_at: string
}

export interface F47ServiceSuccess<T = Record<string, unknown>> {
  ok: true
  statusCode: 200 | 201
  data: T
  event?: CloudEventEnvelope<Record<string, unknown>>
  correlationId: string
}

export interface F47ServiceFailure {
  ok: false
  statusCode: 400 | 403 | 404 | 409 | 429 | 503
  error: ErrorEnvelope
  correlationId: string
}

export type F47ServiceResult<T = Record<string, unknown>> = F47ServiceSuccess<T> | F47ServiceFailure

export interface RemoteArchivePeekOptions {
  rateLimitCapacity?: number
  rateLimitRefillPerSec?: number
  circuitThreshold?: number
  circuitWindowMs?: number
  circuitCooldownMs?: number
}

const SOLID_7Z_WARNING = 'SOLID_7Z_STREAM_FALLBACK'
const BLOCKED_HOST_PREFIXES = ['127.', '10.', '192.168.', '169.254.']
const HEX_SHA256_REGEX = /^[0-9a-f]{64}$/i

export function validateArchiveUrl(rawUrl: string): { ok: true; hostname: string } | { ok: false; reason: string } {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return { ok: false, reason: 'Invalid archive_url format' }
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, reason: 'Only https:// archive URLs are allowed' }
  }
  const host = parsed.hostname.toLowerCase()
  if (host === 'localhost' || host === '::1' || host === '[::1]') {
    return { ok: false, reason: `Blocked loopback host: ${host}` }
  }
  for (const prefix of BLOCKED_HOST_PREFIXES) {
    if (host.startsWith(prefix)) {
      return { ok: false, reason: `Blocked private or link-local host: ${host}` }
    }
  }
  return { ok: true, hostname: host }
}

function signArchiveManifest(digest: string): string {
  const secret = getValidatedEnv().TERA_RJ_AUTH_SIGNING_SECRET
  return hmacSha256Hex(digest, secret)
}

export function verifyArchiveManifest(digest: string, sigHex: string): boolean {
  if (!digest || !sigHex || !HEX_SHA256_REGEX.test(sigHex)) {
    return false
  }
  const expectedHex = signArchiveManifest(digest)
  const expectedBuf = Buffer.from(expectedHex, 'hex')
  const providedBuf = Buffer.from(sigHex, 'hex')
  if (expectedBuf.length !== providedBuf.length) {
    return false
  }
  return timingSafeEqual(expectedBuf, providedBuf)
}

function computeManifestDigest(input: {
  archive_url: string
  archive_format: F47ArchiveFormat
  total_archive_bytes: number
  solid_archive: boolean
  selected_paths: string[]
}): string {
  return sha256Hex(
    canonicalJson({
      contract: F47_CONTRACT_VERSION,
      archive_url: input.archive_url,
      archive_format: input.archive_format,
      total_archive_bytes: input.total_archive_bytes,
      solid_archive: input.solid_archive,
      selected_paths: input.selected_paths,
    }),
  )
}

function toRecordView(record: PersistedStateRecord): F47RecordView {
  return {
    id: record.id,
    tenant_id: record.tenant_id,
    idempotency_key: record.idempotency_key,
    status: record.status,
    version: record.version,
    audit_checksum: record.audit_checksum,
    transitions: record.transitions,
    payload: JSON.parse(record.payload_json) as F47ArchivePeekPayload,
    created_at: record.created_at,
    updated_at: record.updated_at,
  }
}

export class RemoteArchivePeekService {
  private readonly repo: SqliteStateRepository
  private readonly breaker: TenantCircuitBreaker
  private readonly limiter: TenantTokenBucketLimiter
  private readonly spans: OTelSpanRingBuffer

  constructor(db: DatabaseSync, options: RemoteArchivePeekOptions = {}) {
    this.repo = new SqliteStateRepository(db, F47_STATE_TABLE)
    this.breaker = new TenantCircuitBreaker(
      options.circuitThreshold ?? 5,
      options.circuitWindowMs ?? 30_000,
      options.circuitCooldownMs ?? 15_000,
    )
    this.limiter = new TenantTokenBucketLimiter(
      options.rateLimitCapacity ?? 60,
      options.rateLimitRefillPerSec ?? 10,
    )
    this.spans = new OTelSpanRingBuffer(1000)
  }

  private checkRateLimit(tenantId: string, correlationId: string, op: string): F47ServiceFailure | null {
    const rl = this.limiter.consume(tenantId)
    if (!rl.allowed) {
      this.spans.emit({ op, tenant_id: tenantId, correlation_id: correlationId, outcome: 'rate_limited' })
      return {
        ok: false,
        statusCode: 429,
        correlationId,
        error: createErrorEnvelope({
          code: 'RATE_LIMIT_EXCEEDED',
          message: 'Per-tenant rate limit exceeded',
          retryable: true,
          correlation_id: correlationId,
          details: { remaining: rl.remaining },
        }),
      }
    }
    return null
  }

  create(
    ctx: F47RequestContext,
    rawBody: unknown,
  ): F47ServiceResult<{
    record: F47RecordView
    replayed: boolean
    degraded_fallback_used: boolean
    warning: string | null
  }> {
    const correlationId: string = ctx.correlationId || randomUUID()
    const startedAt = Date.now()
    const rlErr = this.checkRateLimit(ctx.tenantId, correlationId, 'f47.create')
    if (rlErr) return rlErr

    const parsed = F47CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        correlationId,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid remote archive peek request payload',
          retryable: false,
          correlation_id: correlationId,
          details: { issues: parsed.error.issues },
        }),
      }
    }

    const input = parsed.data
    const urlCheck = validateArchiveUrl(input.archive_url)
    if (!urlCheck.ok) {
      this.spans.emit({
        op: 'f47.create',
        tenant_id: ctx.tenantId,
        correlation_id: correlationId,
        outcome: 'ssrf_blocked',
      })
      return {
        ok: false,
        statusCode: 400,
        correlationId,
        error: createErrorEnvelope({
          code: 'SSRF_BLOCKED',
          message: urlCheck.reason,
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const breakerState = this.breaker.getState(ctx.tenantId)
    if (breakerState === 'OPEN') {
      this.spans.emit({
        op: 'f47.create',
        tenant_id: ctx.tenantId,
        correlation_id: correlationId,
        outcome: 'circuit_open',
      })
      return {
        ok: false,
        statusCode: 503,
        correlationId,
        error: createErrorEnvelope({
          code: 'CIRCUIT_OPEN',
          message: 'Archive peek circuit breaker is temporarily open for tenant',
          retryable: true,
          correlation_id: correlationId,
        }),
      }
    }

    const requestHash = sha256Hex(canonicalJson(input))
    const idempotencyKey = ctx.idempotencyKey?.trim() || sha256Hex(`${ctx.tenantId}|${requestHash}`)
    const existing = this.repo.findByIdempotencyKey(ctx.tenantId, idempotencyKey)

    if (existing) {
      if (existing.request_hash !== requestHash) {
        return {
          ok: false,
          statusCode: 409,
          correlationId,
          error: createErrorEnvelope({
            code: 'IDEMPOTENCY_KEY_CONFLICT',
            message: 'Idempotency key reused with different payload',
            retryable: false,
            correlation_id: correlationId,
          }),
        }
      }
      if (existing.deleted_at !== null) {
        return {
          ok: false,
          statusCode: 409,
          correlationId,
          error: createErrorEnvelope({
            code: 'RECORD_DELETED',
            message: 'Deleted record cannot be resurrected',
            retryable: false,
            correlation_id: correlationId,
          }),
        }
      }
      const view = toRecordView(existing)
      this.spans.emit({
        op: 'f47.create',
        tenant_id: ctx.tenantId,
        correlation_id: correlationId,
        record_id: view.id,
        replayed: true,
        duration_ms: Date.now() - startedAt,
      })
      return {
        ok: true,
        statusCode: 200,
        correlationId,
        data: {
          record: view,
          replayed: true,
          degraded_fallback_used: view.payload.degraded_fallback_used,
          warning: view.payload.warning,
        },
        event: createCloudEvent({
          type: F47_EVENT_TYPE,
          subject: view.id,
          tenantId: ctx.tenantId,
          correlationId,
          data: {
            action: 'replayed',
            id: view.id,
            version: view.version,
            status: view.status,
            warning: view.payload.warning,
            degraded_fallback_used: view.payload.degraded_fallback_used,
          },
        }),
      }
    }

    const solid7zFallback = input.archive_format === '7z' && input.solid_archive === true
    const warning = solid7zFallback ? SOLID_7Z_WARNING : null
    const finalStatus: PipelineStatus = solid7zFallback ? 'DEGRADED_FALLBACK' : 'COMPLETED'
    const manifestDigest = computeManifestDigest({
      archive_url: input.archive_url,
      archive_format: input.archive_format,
      total_archive_bytes: input.total_archive_bytes,
      solid_archive: input.solid_archive,
      selected_paths: input.selected_paths,
    })
    const manifestSignature = signArchiveManifest(manifestDigest)

    const payload: F47ArchivePeekPayload = {
      schema_version: F47_CONTRACT_VERSION,
      archive_url: input.archive_url,
      archive_format: input.archive_format,
      total_archive_bytes: input.total_archive_bytes,
      solid_archive: input.solid_archive,
      selected_paths: input.selected_paths,
      central_dir_latency_ms: input.central_dir_latency_ms,
      manifest_digest: manifestDigest,
      manifest_signature: manifestSignature,
      degraded_fallback_used: solid7zFallback,
      warning,
      metadata: input.metadata ?? {},
    }

    const now = new Date().toISOString()
    const id = randomUUID()
    const payloadJson = canonicalJson(payload)
    const transitions: StateTransition[] = []
    let prevChecksum = 'GENESIS'
    const steps: Array<{ from: PipelineStatus | null; to: PipelineStatus; reason?: string }> = solid7zFallback
      ? [
          { from: null, to: 'RECEIVED' },
          { from: 'RECEIVED', to: 'VALIDATED' },
          { from: 'VALIDATED', to: 'DEGRADED_FALLBACK', reason: SOLID_7Z_WARNING },
        ]
      : [
          { from: null, to: 'RECEIVED' },
          { from: 'RECEIVED', to: 'VALIDATED' },
          { from: 'VALIDATED', to: 'PROCESSED' },
          { from: 'PROCESSED', to: 'COMPLETED' },
        ]

    for (const step of steps) {
      const nextChecksum = computeAuditChecksum(prevChecksum, `${step.from ?? 'NONE'}->${step.to}`, payloadJson)
      transitions.push({
        from: step.from,
        to: step.to,
        timestamp: now,
        previous_checksum: prevChecksum,
        checksum: nextChecksum,
        ...(step.reason ? { reason: step.reason } : {}),
      })
      prevChecksum = nextChecksum
    }

    const record: PersistedStateRecord = {
      id,
      tenant_id: ctx.tenantId,
      idempotency_key: idempotencyKey,
      request_hash: requestHash,
      status: finalStatus,
      version: 1,
      payload_json: payloadJson,
      audit_checksum: prevChecksum,
      transitions,
      deleted_at: null,
      created_at: now,
      updated_at: now,
    }

    this.repo.insert(record)
    this.breaker.recordSuccess(ctx.tenantId)
    const view = toRecordView(record)
    this.spans.emit({
      op: 'f47.create',
      tenant_id: ctx.tenantId,
      correlation_id: correlationId,
      record_id: id,
      archive_format: input.archive_format,
      degraded_fallback_used: solid7zFallback,
      duration_ms: Date.now() - startedAt,
    })

    return {
      ok: true,
      statusCode: 201,
      correlationId,
      data: {
        record: view,
        replayed: false,
        degraded_fallback_used: solid7zFallback,
        warning,
      },
      event: createCloudEvent({
        type: F47_EVENT_TYPE,
        subject: id,
        tenantId: ctx.tenantId,
        correlationId,
        data: {
          action: 'created',
          id,
          version: 1,
          status: finalStatus,
          archive_format: input.archive_format,
          warning,
          degraded_fallback_used: solid7zFallback,
        },
      }),
    }
  }

  getOrList(
    ctx: F47RequestContext,
    options: { id?: string; limit?: number } = {},
  ): F47ServiceResult<{ record?: F47RecordView; items?: F47RecordView[]; count?: number }> {
    const correlationId: string = ctx.correlationId || randomUUID()
    const rlErr = this.checkRateLimit(ctx.tenantId, correlationId, 'f47.read')
    if (rlErr) return rlErr

    if (options.id) {
      const found = this.repo.findById(ctx.tenantId, options.id, false)
      if (!found) {
        const owner = this.repo.findOwnerTenant(options.id)
        if (owner && owner !== ctx.tenantId) {
          return {
            ok: false,
            statusCode: 403,
            correlationId,
            error: createErrorEnvelope({
              code: 'TENANT_MISMATCH',
              message: 'Cross-tenant resource access denied',
              retryable: false,
              correlation_id: correlationId,
            }),
          }
        }
        return {
          ok: false,
          statusCode: 404,
          correlationId,
          error: createErrorEnvelope({
            code: 'NOT_FOUND',
            message: 'Remote archive peek record not found',
            retryable: false,
            correlation_id: correlationId,
          }),
        }
      }
      this.spans.emit({ op: 'f47.get', tenant_id: ctx.tenantId, correlation_id: correlationId, record_id: found.id })
      return {
        ok: true,
        statusCode: 200,
        correlationId,
        data: { record: toRecordView(found) },
      }
    }

    const limit = Math.max(1, Math.min(100, options.limit ?? 50))
    const items = this.repo.listByTenant(ctx.tenantId, limit).map(toRecordView)
    this.spans.emit({ op: 'f47.list', tenant_id: ctx.tenantId, correlation_id: correlationId, count: items.length })
    return {
      ok: true,
      statusCode: 200,
      correlationId,
      data: { items, count: items.length },
    }
  }

  update(
    ctx: F47RequestContext,
    id: string,
    rawBody: unknown,
  ): F47ServiceResult<{ record: F47RecordView; degraded_fallback_used: boolean; warning: string | null }> {
    const correlationId: string = ctx.correlationId || randomUUID()
    const rlErr = this.checkRateLimit(ctx.tenantId, correlationId, 'f47.patch')
    if (rlErr) return rlErr

    const parsed = F47UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        correlationId,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid remote archive peek update payload',
          retryable: false,
          correlation_id: correlationId,
          details: { issues: parsed.error.issues },
        }),
      }
    }

    const patch = parsed.data
    const existing = this.repo.findById(ctx.tenantId, id, true)
    if (!existing) {
      const owner = this.repo.findOwnerTenant(id)
      if (owner && owner !== ctx.tenantId) {
        return {
          ok: false,
          statusCode: 403,
          correlationId,
          error: createErrorEnvelope({
            code: 'TENANT_MISMATCH',
            message: 'Cross-tenant resource access denied',
            retryable: false,
            correlation_id: correlationId,
          }),
        }
      }
      return {
        ok: false,
        statusCode: 404,
        correlationId,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'Remote archive peek record not found',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    if (existing.deleted_at !== null) {
      return {
        ok: false,
        statusCode: 409,
        correlationId,
        error: createErrorEnvelope({
          code: 'RECORD_DELETED',
          message: 'Deleted record cannot be updated or resurrected',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    if (existing.version !== patch.expected_version) {
      return {
        ok: false,
        statusCode: 409,
        correlationId,
        error: createErrorEnvelope({
          code: 'VERSION_CONFLICT',
          message: 'Optimistic concurrency version mismatch',
          retryable: true,
          correlation_id: correlationId,
          details: { expected_version: patch.expected_version, actual_version: existing.version },
        }),
      }
    }

    const current = JSON.parse(existing.payload_json) as F47ArchivePeekPayload
    const nextSelectedPaths = patch.selected_paths ?? current.selected_paths
    const nextMetadata = patch.metadata !== undefined ? { ...current.metadata, ...patch.metadata } : current.metadata
    const solid7zFallback = current.archive_format === '7z' && current.solid_archive === true
    const nextStatus: PipelineStatus = solid7zFallback
      ? 'DEGRADED_FALLBACK'
      : (patch.status ?? existing.status)
    const nextWarning = solid7zFallback ? SOLID_7Z_WARNING : current.warning
    const nextDigest = computeManifestDigest({
      archive_url: current.archive_url,
      archive_format: current.archive_format,
      total_archive_bytes: current.total_archive_bytes,
      solid_archive: current.solid_archive,
      selected_paths: nextSelectedPaths,
    })
    const nextSignature = signArchiveManifest(nextDigest)

    const nextPayload: F47ArchivePeekPayload = {
      ...current,
      selected_paths: nextSelectedPaths,
      manifest_digest: nextDigest,
      manifest_signature: nextSignature,
      degraded_fallback_used: solid7zFallback || nextStatus === 'DEGRADED_FALLBACK',
      warning: nextWarning,
      metadata: nextMetadata,
    }

    const now = new Date().toISOString()
    const payloadJson = canonicalJson(nextPayload)
    const transitionChecksum = computeAuditChecksum(
      existing.audit_checksum,
      `${existing.status}->${nextStatus}:v${existing.version + 1}`,
      payloadJson,
    )
    const nextTransitions: StateTransition[] = [
      ...existing.transitions,
      {
        from: existing.status,
        to: nextStatus,
        timestamp: now,
        previous_checksum: existing.audit_checksum,
        checksum: transitionChecksum,
        reason: solid7zFallback ? SOLID_7Z_WARNING : 'PEEK_UPDATED',
      },
    ]

    const updated = this.repo.updateOptimistic(ctx.tenantId, id, patch.expected_version, {
      status: nextStatus,
      payload_json: payloadJson,
      audit_checksum: transitionChecksum,
      transitions: nextTransitions,
      updated_at: now,
    })

    if (!updated.ok) {
      const code = updated.reason === 'NOT_FOUND'
        ? 'NOT_FOUND'
        : updated.reason === 'DELETED'
          ? 'RECORD_DELETED'
          : 'VERSION_CONFLICT'
      return {
        ok: false,
        statusCode: updated.reason === 'NOT_FOUND' ? 404 : 409,
        correlationId,
        error: createErrorEnvelope({
          code,
          message: `Remote archive peek update failed: ${updated.reason}`,
          retryable: updated.reason === 'VERSION_CONFLICT',
          correlation_id: correlationId,
        }),
      }
    }

    const view = toRecordView(updated.record)
    this.spans.emit({
      op: 'f47.patch',
      tenant_id: ctx.tenantId,
      correlation_id: correlationId,
      record_id: id,
      version: view.version,
      degraded_fallback_used: nextPayload.degraded_fallback_used,
    })

    return {
      ok: true,
      statusCode: 200,
      correlationId,
      data: {
        record: view,
        degraded_fallback_used: nextPayload.degraded_fallback_used,
        warning: nextPayload.warning,
      },
      event: createCloudEvent({
        type: F47_EVENT_TYPE,
        subject: id,
        tenantId: ctx.tenantId,
        correlationId,
        data: {
          action: 'updated',
          id,
          version: view.version,
          status: nextStatus,
          warning: nextPayload.warning,
          degraded_fallback_used: nextPayload.degraded_fallback_used,
        },
      }),
    }
  }

  softDelete(
    ctx: F47RequestContext,
    id: string,
  ): F47ServiceResult<{ id: string; deleted: true }> {
    const correlationId: string = ctx.correlationId || randomUUID()
    const rlErr = this.checkRateLimit(ctx.tenantId, correlationId, 'f47.delete')
    if (rlErr) return rlErr

    const existing = this.repo.findById(ctx.tenantId, id, true)
    if (!existing) {
      const owner = this.repo.findOwnerTenant(id)
      if (owner && owner !== ctx.tenantId) {
        return {
          ok: false,
          statusCode: 403,
          correlationId,
          error: createErrorEnvelope({
            code: 'TENANT_MISMATCH',
            message: 'Cross-tenant resource access denied',
            retryable: false,
            correlation_id: correlationId,
          }),
        }
      }
      return {
        ok: false,
        statusCode: 404,
        correlationId,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'Remote archive peek record not found',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    if (existing.deleted_at !== null) {
      return {
        ok: false,
        statusCode: 409,
        correlationId,
        error: createErrorEnvelope({
          code: 'ALREADY_DELETED',
          message: 'Record already soft-deleted',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const deleted = this.repo.softDelete(ctx.tenantId, id)
    if (!deleted) {
      return {
        ok: false,
        statusCode: 409,
        correlationId,
        error: createErrorEnvelope({
          code: 'ALREADY_DELETED',
          message: 'Record already soft-deleted',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    this.spans.emit({ op: 'f47.delete', tenant_id: ctx.tenantId, correlation_id: correlationId, record_id: id })
    return {
      ok: true,
      statusCode: 200,
      correlationId,
      data: { id, deleted: true },
      event: createCloudEvent({
        type: F47_EVENT_TYPE,
        subject: id,
        tenantId: ctx.tenantId,
        correlationId,
        data: { action: 'soft_deleted', id },
      }),
    }
  }
}
