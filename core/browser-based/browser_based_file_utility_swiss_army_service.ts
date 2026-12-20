import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  SCHEMA_VERSION,
  canonicalJson,
  sha256Hex,
  encryptAes256Gcm,
  decryptAes256Gcm,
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
} from '../shared/r31_prod_kernel.ts'
import { validateSafeUrl } from '../../server/utils/security.ts'
import { getValidatedEnv, type ValidatedEnv } from '../../server/utils/env.ts'
import {
  F04CreateRequestSchema,
  F04UpdateRequestSchema,
  type F04Operation,
  type SourceSpan,
  type HeuristicExtractionOutput,
  type StoredF04Payload,
} from './browser_based_file_utility_swiss_army_schema.ts'

export const F04_STATE_TABLE = 'tera_rj_core_f04_state_f04' as const
export const F04_EVENT_TYPE = 'com.aether.r31.browser_based_file_utility_swiss_army.v1' as const

export interface F04RequestContext {
  tenantId: string
  actorId: string
  correlationId?: string
  idempotencyKey?: string
}

export interface F04RecordView {
  id: string
  tenant_id: string
  status: PersistedStateRecord['status']
  version: number
  audit_checksum: string
  transitions: StateTransition[]
  payload: StoredF04Payload
  created_at: string
  updated_at: string
}

export type F04ServiceResult<T = Record<string, unknown>> =
  | { ok: true; statusCode: 200 | 201; data: T }
  | { ok: false; statusCode: 400 | 401 | 403 | 404 | 409 | 429; error: ErrorEnvelope }

function clampConfidence(value: number): number {
  const bounded = Math.max(0, Math.min(1, value))
  return Math.round(bounded * 10000) / 10000
}

function makeSpan(content: string, field: string, start: number, end: number): SourceSpan {
  const safeStart = Math.max(0, Math.min(start, content.length))
  const safeEnd = Math.max(safeStart, Math.min(end, content.length))
  const slice = content.slice(safeStart, safeEnd)
  return {
    field,
    start: safeStart,
    end: safeEnd,
    sha256: sha256Hex(slice),
  }
}

function runFallbackExtraction(
  operation: F04Operation,
  filename: string,
  mimeType: string,
  content: string,
): HeuristicExtractionOutput {
  const firstBreak = content.indexOf('\n')
  const headEnd = firstBreak === -1 ? Math.min(content.length, 256) : Math.min(firstBreak, 256)
  const spans: SourceSpan[] = [makeSpan(content, 'fallback_head', 0, headEnd)]
  const lines = content.split('\n')

  return {
    operation,
    filename,
    mime_type: mimeType,
    byte_length: Buffer.byteLength(content, 'utf8'),
    line_count: lines.length,
    content_sha256: sha256Hex(content),
    extracted_fields: {
      mode: 'deterministic_fallback',
      preview_length: headEnd,
    },
    confidence: 0.52,
    source_spans: spans,
    degraded_fallback_used: true,
    fallback_code: 'OWN18_PROVIDER_UNAVAILABLE',
  }
}

function runHybridExtraction(
  operation: F04Operation,
  filename: string,
  mimeType: string,
  content: string,
): HeuristicExtractionOutput {
  const spans: SourceSpan[] = []
  const lines = content.split('\n')
  const byteLength = Buffer.byteLength(content, 'utf8')
  const contentSha256 = sha256Hex(content)
  let score = 0.65
  const extractedFields: Record<string, unknown> = {}

  if (operation === 'pdf_extract') {
    const hasHeader = content.startsWith('%PDF-')
    const pageMatches = content.match(/\/Type\s*\/Page\b/g) ?? []
    const titleMatch = /\/Title\s*\(([^)]+)\)/.exec(content)
    extractedFields.pdf_header_detected = hasHeader
    extractedFields.estimated_pages = Math.max(1, pageMatches.length)
    if (hasHeader) {
      spans.push(makeSpan(content, 'pdf_header', 0, Math.min(16, content.length)))
      score += 0.15
    }
    if (titleMatch && titleMatch.index !== undefined) {
      extractedFields.title = titleMatch[1]
      spans.push(makeSpan(content, 'pdf_title', titleMatch.index, titleMatch.index + titleMatch[0].length))
      score += 0.1
    }
    if (mimeType.toLowerCase().includes('pdf')) score += 0.05
  } else if (operation === 'svg_optimize') {
    const svgStart = content.indexOf('<svg')
    const viewBoxMatch = /viewBox="([^"]+)"/.exec(content)
    const stripped = content.replace(/<!--[\s\S]*?-->/g, '').replace(/>\s+</g, '><').trim()
    extractedFields.svg_root_detected = svgStart >= 0
    extractedFields.original_bytes = byteLength
    extractedFields.optimized_bytes = Buffer.byteLength(stripped, 'utf8')
    extractedFields.bytes_saved = Math.max(0, byteLength - Buffer.byteLength(stripped, 'utf8'))
    if (svgStart >= 0) {
      spans.push(makeSpan(content, 'svg_root', svgStart, Math.min(svgStart + 64, content.length)))
      score += 0.15
    }
    if (viewBoxMatch && viewBoxMatch.index !== undefined) {
      extractedFields.view_box = viewBoxMatch[1]
      spans.push(makeSpan(content, 'svg_viewbox', viewBoxMatch.index, viewBoxMatch.index + viewBoxMatch[0].length))
      score += 0.1
    }
    if (mimeType.toLowerCase().includes('svg')) score += 0.05
  } else if (operation === 'image_inspect') {
    const dimMatch = /(\d{2,5})\s*[xX]\s*(\d{2,5})/.exec(content)
    const dataUriMatch = /^data:(image\/[a-zA-Z0-9.+-]+);base64,/.exec(content)
    extractedFields.declared_mime = mimeType
    if (dataUriMatch) {
      extractedFields.detected_mime = dataUriMatch[1]
      spans.push(makeSpan(content, 'image_header', 0, dataUriMatch[0].length))
      score += 0.18
    }
    if (dimMatch && dimMatch.index !== undefined) {
      extractedFields.width = Number(dimMatch[1])
      extractedFields.height = Number(dimMatch[2])
      spans.push(makeSpan(content, 'image_dimensions', dimMatch.index, dimMatch.index + dimMatch[0].length))
      score += 0.12
    }
    if (mimeType.toLowerCase().startsWith('image/')) score += 0.05
  } else if (operation === 'json_transform') {
    try {
      const parsed: unknown = JSON.parse(content)
      const canonical = canonicalJson(parsed)
      const topKeys = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? Object.keys(parsed as Record<string, unknown>).sort()
        : []
      extractedFields.valid_json = true
      extractedFields.root_type = Array.isArray(parsed) ? 'array' : typeof parsed
      extractedFields.top_level_keys = topKeys
      extractedFields.canonical_sha256 = sha256Hex(canonical)
      spans.push(makeSpan(content, 'json_root', 0, content.length))
      score += 0.25
    } catch {
      extractedFields.valid_json = false
      score -= 0.25
    }
    if (mimeType.toLowerCase().includes('json')) score += 0.05
  } else {
    const hashMatch = /\b[a-fA-F0-9]{64}\b/.exec(content)
    extractedFields.computed_sha256 = contentSha256
    if (hashMatch && hashMatch.index !== undefined) {
      const embedded = hashMatch[0].toLowerCase()
      extractedFields.embedded_sha256 = embedded
      extractedFields.hash_matches_content = embedded === contentSha256
      spans.push(makeSpan(content, 'embedded_sha256', hashMatch.index, hashMatch.index + hashMatch[0].length))
      score += 0.22
    } else {
      extractedFields.embedded_sha256 = null
      extractedFields.hash_matches_content = false
    }
  }

  if (spans.length === 0) {
    const end = Math.min(content.length, 128)
    spans.push(makeSpan(content, 'content_sample', 0, end))
  }

  return {
    operation,
    filename,
    mime_type: mimeType,
    byte_length: byteLength,
    line_count: lines.length,
    content_sha256: contentSha256,
    extracted_fields: extractedFields,
    confidence: clampConfidence(score),
    source_spans: spans,
    degraded_fallback_used: false,
  }
}

export class BrowserFileUtilityService {
  private readonly repo: SqliteStateRepository
  private readonly env: ValidatedEnv
  private readonly circuitBreaker: TenantCircuitBreaker
  private readonly rateLimiter: TenantTokenBucketLimiter
  private readonly spans: OTelSpanRingBuffer

  constructor(db: DatabaseSync, env?: ValidatedEnv) {
    this.repo = new SqliteStateRepository(db, F04_STATE_TABLE)
    this.env = env ?? getValidatedEnv()
    this.circuitBreaker = new TenantCircuitBreaker(5, 30_000, 15_000)
    this.rateLimiter = new TenantTokenBucketLimiter(60, 10)
    this.spans = new OTelSpanRingBuffer(1000)
  }

  private toView(record: PersistedStateRecord): F04RecordView {
    const payload = JSON.parse(record.payload_json) as StoredF04Payload
    return {
      id: record.id,
      tenant_id: record.tenant_id,
      status: record.status,
      version: record.version,
      audit_checksum: record.audit_checksum,
      transitions: record.transitions,
      payload,
      created_at: record.created_at,
      updated_at: record.updated_at,
    }
  }

  private buildStoredPayload(
    input: {
      operation: F04Operation
      filename: string
      mime_type: string
      webhook_url?: string
      encrypt_output: boolean
    },
    extraction: HeuristicExtractionOutput,
  ): StoredF04Payload {
    const serialized = canonicalJson(extraction)
    const outputSha256 = sha256Hex(serialized)

    if (input.encrypt_output) {
      return {
        schema_version: SCHEMA_VERSION,
        operation: input.operation,
        filename: input.filename,
        mime_type: input.mime_type,
        ...(input.webhook_url ? { webhook_url: input.webhook_url } : {}),
        encrypt_output: true,
        confidence: extraction.confidence,
        source_spans: extraction.source_spans,
        output_sha256: outputSha256,
        degraded_fallback_used: extraction.degraded_fallback_used,
        ...(extraction.fallback_code ? { fallback_code: extraction.fallback_code } : {}),
        encryption: {
          algorithm: 'aes-256-gcm',
          encrypted: true,
        },
        encrypted_output: encryptAes256Gcm(serialized, this.env),
      }
    }

    return {
      schema_version: SCHEMA_VERSION,
      operation: input.operation,
      filename: input.filename,
      mime_type: input.mime_type,
      ...(input.webhook_url ? { webhook_url: input.webhook_url } : {}),
      encrypt_output: false,
      confidence: extraction.confidence,
      source_spans: extraction.source_spans,
      output_sha256: outputSha256,
      degraded_fallback_used: extraction.degraded_fallback_used,
      ...(extraction.fallback_code ? { fallback_code: extraction.fallback_code } : {}),
      encryption: {
        algorithm: 'none',
        encrypted: false,
      },
      extracted_output: extraction,
    }
  }

  decryptOutput(ciphertext: string): HeuristicExtractionOutput {
    return JSON.parse(decryptAes256Gcm(ciphertext, this.env)) as HeuristicExtractionOutput
  }

  getTelemetrySpans(): Array<Record<string, unknown>> {
    return this.spans.list()
  }

  create(
    ctx: F04RequestContext,
    rawInput: unknown,
  ): F04ServiceResult<{
    record: F04RecordView
    event: CloudEventEnvelope<Record<string, unknown>>
    idempotent_replay: boolean
    degraded_fallback_used: boolean
    fallback_code?: 'OWN18_PROVIDER_UNAVAILABLE'
  }> {
    const startedMs = performance.now()
    const correlationId = ctx.correlationId || randomUUID()

    const rate = this.rateLimiter.consume(ctx.tenantId)
    if (!rate.allowed) {
      return {
        ok: false,
        statusCode: 429,
        error: createErrorEnvelope({
          code: 'RATE_LIMITED',
          message: 'Tenant request rate limit exceeded',
          retryable: true,
          correlation_id: correlationId,
        }),
      }
    }

    const parsed = F04CreateRequestSchema.safeParse(rawInput)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid F04 file utility request payload',
          retryable: false,
          correlation_id: correlationId,
          details: { issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) },
        }),
      }
    }

    const input = parsed.data
    if (input.webhook_url) {
      const safe = validateSafeUrl(input.webhook_url)
      if (!safe.valid) {
        return {
          ok: false,
          statusCode: 400,
          error: createErrorEnvelope({
            code: 'INVALID_WEBHOOK_URL',
            message: safe.error ?? 'Webhook URL failed SSRF validation',
            retryable: false,
            correlation_id: correlationId,
          }),
        }
      }
    }

    const idempotencyKey = ctx.idempotencyKey?.trim() || randomUUID()
    const requestHash = sha256Hex(canonicalJson(input))
    const existing = this.repo.findByIdempotencyKey(ctx.tenantId, idempotencyKey)

    if (existing) {
      if (existing.request_hash !== requestHash) {
        return {
          ok: false,
          statusCode: 409,
          error: createErrorEnvelope({
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'Idempotency key already used with a different payload',
            retryable: false,
            correlation_id: correlationId,
          }),
        }
      }
      const view = this.toView(existing)
      const replayEvent = createCloudEvent({
        type: F04_EVENT_TYPE,
        subject: existing.id,
        tenantId: ctx.tenantId,
        correlationId,
        data: {
          record_id: existing.id,
          operation: view.payload.operation,
          status: existing.status,
          version: existing.version,
          idempotent_replay: true,
        },
      })
      return {
        ok: true,
        statusCode: 200,
        data: {
          record: view,
          event: replayEvent,
          idempotent_replay: true,
          degraded_fallback_used: view.payload.degraded_fallback_used,
          ...(view.payload.fallback_code ? { fallback_code: view.payload.fallback_code } : {}),
        },
      }
    }

    const useFallback =
      input.simulate_pool_degraded || this.circuitBreaker.getState(ctx.tenantId) === 'OPEN'

    let extraction: HeuristicExtractionOutput
    if (useFallback) {
      if (input.simulate_pool_degraded) this.circuitBreaker.recordFailure(ctx.tenantId)
      extraction = runFallbackExtraction(
        input.operation,
        input.filename,
        input.mime_type,
        input.content_sample,
      )
    } else {
      extraction = runHybridExtraction(
        input.operation,
        input.filename,
        input.mime_type,
        input.content_sample,
      )
      this.circuitBreaker.recordSuccess(ctx.tenantId)
    }

    const storedPayload = this.buildStoredPayload(
      {
        operation: input.operation,
        filename: input.filename,
        mime_type: input.mime_type,
        webhook_url: input.webhook_url,
        encrypt_output: input.encrypt_output,
      },
      extraction,
    )

    const now = new Date().toISOString()
    const payloadJson = canonicalJson(storedPayload)
    const id = randomUUID()
    const genesis = 'GENESIS'
    const c1 = computeAuditChecksum(genesis, 'RECEIVED', payloadJson)
    const c2 = computeAuditChecksum(c1, 'VALIDATED', payloadJson)
    const finalStatus = extraction.degraded_fallback_used ? 'DEGRADED_FALLBACK' : 'COMPLETED'
    const c3 = computeAuditChecksum(c2, finalStatus, payloadJson)

    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: now, previous_checksum: genesis, checksum: c1 },
      { from: 'RECEIVED', to: 'VALIDATED', timestamp: now, previous_checksum: c1, checksum: c2 },
      {
        from: 'VALIDATED',
        to: finalStatus,
        timestamp: now,
        previous_checksum: c2,
        checksum: c3,
        ...(extraction.fallback_code ? { reason: extraction.fallback_code } : {}),
      },
    ]

    const record: PersistedStateRecord = {
      id,
      tenant_id: ctx.tenantId,
      idempotency_key: idempotencyKey,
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

    const event = createCloudEvent({
      type: F04_EVENT_TYPE,
      subject: id,
      tenantId: ctx.tenantId,
      correlationId,
      data: {
        record_id: id,
        operation: input.operation,
        status: finalStatus,
        version: 1,
        confidence: storedPayload.confidence,
        degraded_fallback_used: storedPayload.degraded_fallback_used,
      },
    })

    this.spans.emit({
      name: 'f04.create',
      tenant_id: ctx.tenantId,
      actor_id: ctx.actorId,
      correlation_id: correlationId,
      operation: input.operation,
      status: finalStatus,
      duration_ms: Math.round((performance.now() - startedMs) * 100) / 100,
    })

    return {
      ok: true,
      statusCode: 201,
      data: {
        record: this.toView(record),
        event,
        idempotent_replay: false,
        degraded_fallback_used: storedPayload.degraded_fallback_used,
        ...(storedPayload.fallback_code ? { fallback_code: storedPayload.fallback_code } : {}),
      },
    }
  }

  getOrList(
    ctx: F04RequestContext,
    id?: string,
    limit = 50,
  ): F04ServiceResult<
    | { record: F04RecordView }
    | { items: F04RecordView[]; count: number }
  > {
    const correlationId = ctx.correlationId || randomUUID()
    const rate = this.rateLimiter.consume(ctx.tenantId)
    if (!rate.allowed) {
      return {
        ok: false,
        statusCode: 429,
        error: createErrorEnvelope({
          code: 'RATE_LIMITED',
          message: 'Tenant request rate limit exceeded',
          retryable: true,
          correlation_id: correlationId,
        }),
      }
    }

    if (id && id.trim()) {
      const targetId = id.trim()
      const ownerTenant = this.repo.findOwnerTenant(targetId)
      if (ownerTenant && ownerTenant !== ctx.tenantId) {
        return {
          ok: false,
          statusCode: 403,
          error: createErrorEnvelope({
            code: 'TENANT_MISMATCH',
            message: 'Cross-tenant resource access denied',
            retryable: false,
            correlation_id: correlationId,
          }),
        }
      }
      const record = this.repo.findById(ctx.tenantId, targetId)
      if (!record) {
        return {
          ok: false,
          statusCode: 404,
          error: createErrorEnvelope({
            code: 'NOT_FOUND',
            message: 'File utility record not found',
            retryable: false,
            correlation_id: correlationId,
          }),
        }
      }
      this.spans.emit({
        name: 'f04.get',
        tenant_id: ctx.tenantId,
        correlation_id: correlationId,
        record_id: targetId,
      })
      return { ok: true, statusCode: 200, data: { record: this.toView(record) } }
    }

    const boundedLimit = Math.max(1, Math.min(100, Math.floor(limit)))
    const records = this.repo.listByTenant(ctx.tenantId, boundedLimit)
    this.spans.emit({
      name: 'f04.list',
      tenant_id: ctx.tenantId,
      correlation_id: correlationId,
      count: records.length,
    })
    return {
      ok: true,
      statusCode: 200,
      data: {
        items: records.map((r) => this.toView(r)),
        count: records.length,
      },
    }
  }

  update(
    ctx: F04RequestContext,
    id: string,
    rawInput: unknown,
  ): F04ServiceResult<{
    record: F04RecordView
    event: CloudEventEnvelope<Record<string, unknown>>
  }> {
    const correlationId = ctx.correlationId || randomUUID()
    const rate = this.rateLimiter.consume(ctx.tenantId)
    if (!rate.allowed) {
      return {
        ok: false,
        statusCode: 429,
        error: createErrorEnvelope({
          code: 'RATE_LIMITED',
          message: 'Tenant request rate limit exceeded',
          retryable: true,
          correlation_id: correlationId,
        }),
      }
    }

    const targetId = id.trim()
    if (!targetId) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'MISSING_ID',
          message: 'Record id is required for update',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const parsed = F04UpdateRequestSchema.safeParse(rawInput)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid F04 update request payload',
          retryable: false,
          correlation_id: correlationId,
          details: { issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) },
        }),
      }
    }

    const ownerTenant = this.repo.findOwnerTenant(targetId)
    if (ownerTenant && ownerTenant !== ctx.tenantId) {
      return {
        ok: false,
        statusCode: 403,
        error: createErrorEnvelope({
          code: 'TENANT_MISMATCH',
          message: 'Cross-tenant resource update denied',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const existing = this.repo.findById(ctx.tenantId, targetId, true)
    if (!existing || existing.deleted_at) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'File utility record not found',
          retryable: false,
          correlation_id: correlationId,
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
          correlation_id: correlationId,
          details: { expected_version: parsed.data.expected_version, current_version: existing.version },
        }),
      }
    }

    const prevPayload = JSON.parse(existing.payload_json) as StoredF04Payload
    const nextOperation = parsed.data.operation ?? prevPayload.operation
    const extraction = runHybridExtraction(
      nextOperation,
      prevPayload.filename,
      prevPayload.mime_type,
      parsed.data.content_sample,
    )
    const nextPayload = this.buildStoredPayload(
      {
        operation: nextOperation,
        filename: prevPayload.filename,
        mime_type: prevPayload.mime_type,
        webhook_url: prevPayload.webhook_url,
        encrypt_output: prevPayload.encrypt_output,
      },
      extraction,
    )

    const now = new Date().toISOString()
    const payloadJson = canonicalJson(nextPayload)
    const nextChecksum = computeAuditChecksum(existing.audit_checksum, 'COMPLETED', payloadJson)
    const nextTransitions: StateTransition[] = [
      ...existing.transitions,
      {
        from: existing.status,
        to: 'COMPLETED',
        timestamp: now,
        previous_checksum: existing.audit_checksum,
        checksum: nextChecksum,
        reason: 'PATCH_UPDATE',
      },
    ]

    const updated = this.repo.updateOptimistic(ctx.tenantId, targetId, parsed.data.expected_version, {
      status: 'COMPLETED',
      payload_json: payloadJson,
      audit_checksum: nextChecksum,
      transitions: nextTransitions,
      updated_at: now,
    })

    if (!updated.ok) {
      const isConflict = updated.reason === 'VERSION_CONFLICT'
      return {
        ok: false,
        statusCode: isConflict ? 409 : 404,
        error: createErrorEnvelope({
          code: isConflict ? 'VERSION_CONFLICT' : 'NOT_FOUND',
          message: isConflict ? 'Optimistic lock version mismatch' : 'File utility record not found',
          retryable: isConflict,
          correlation_id: correlationId,
        }),
      }
    }

    const event = createCloudEvent({
      type: F04_EVENT_TYPE,
      subject: updated.record.id,
      tenantId: ctx.tenantId,
      correlationId,
      data: {
        record_id: updated.record.id,
        operation: nextOperation,
        status: updated.record.status,
        version: updated.record.version,
      },
    })

    this.spans.emit({
      name: 'f04.update',
      tenant_id: ctx.tenantId,
      correlation_id: correlationId,
      record_id: updated.record.id,
      version: updated.record.version,
    })

    return {
      ok: true,
      statusCode: 200,
      data: {
        record: this.toView(updated.record),
        event,
      },
    }
  }

  softDelete(
    ctx: F04RequestContext,
    id: string,
  ): F04ServiceResult<{
    deleted: true
    id: string
    tenant_id: string
    correlation_id: string
  }> {
    const correlationId = ctx.correlationId || randomUUID()
    const rate = this.rateLimiter.consume(ctx.tenantId)
    if (!rate.allowed) {
      return {
        ok: false,
        statusCode: 429,
        error: createErrorEnvelope({
          code: 'RATE_LIMITED',
          message: 'Tenant request rate limit exceeded',
          retryable: true,
          correlation_id: correlationId,
        }),
      }
    }

    const targetId = id.trim()
    if (!targetId) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'MISSING_ID',
          message: 'Record id is required for delete',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const ownerTenant = this.repo.findOwnerTenant(targetId)
    if (ownerTenant && ownerTenant !== ctx.tenantId) {
      return {
        ok: false,
        statusCode: 403,
        error: createErrorEnvelope({
          code: 'TENANT_MISMATCH',
          message: 'Cross-tenant resource delete denied',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const deleted = this.repo.softDelete(ctx.tenantId, targetId)
    if (!deleted) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'File utility record not found',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    this.spans.emit({
      name: 'f04.delete',
      tenant_id: ctx.tenantId,
      correlation_id: correlationId,
      record_id: targetId,
    })

    return {
      ok: true,
      statusCode: 200,
      data: {
        deleted: true,
        id: targetId,
        tenant_id: ctx.tenantId,
        correlation_id: correlationId,
      },
    }
  }
}
