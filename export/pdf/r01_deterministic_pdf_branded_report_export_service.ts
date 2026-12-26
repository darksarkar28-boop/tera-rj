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
  F24_CONTRACT,
  F24_EVENT_TYPE,
  F24_STATE_TABLE,
  F24CreateRequestSchema,
  F24UpdateRequestSchema,
  type F24Section,
} from './r01_deterministic_pdf_branded_report_export_schema.ts'

export interface F24ServiceResult {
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
const SLA_P95_BUDGET_MS = 900

interface PdfRenderArtifact {
  ast_json: string
  content_sha256: string
  byte_length: number
  page_count: number
}

function buildDeterministicPdfArtifact(input: {
  template_id: string
  pdf_profile: string
  brand_title: string
  page_size: string
  sections: F24Section[]
}): PdfRenderArtifact {
  const ast = {
    page_size: input.page_size,
    pdf_profile: input.pdf_profile,
    template_id: input.template_id,
    brand_title: input.brand_title,
    sections: input.sections.map((section, index) => ({
      index,
      heading: section.heading,
      body: section.body,
    })),
  }
  const astJson = canonicalJson(ast)
  const contentSha256 = sha256Hex(`%PDF-1.7|${input.pdf_profile}|${astJson}`)
  const estimatedPages = Math.max(1, Math.ceil(input.sections.length / 4))
  return {
    ast_json: astJson,
    content_sha256: contentSha256,
    byte_length: Buffer.byteLength(astJson, 'utf8') + estimatedPages * 512,
    page_count: estimatedPages,
  }
}

export class DeterministicPdfExportService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
  private readonly limiter = new TenantTokenBucketLimiter(60, 10)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F24_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F24ServiceResult {
    const started = performance.now()
    const cleanKey = (idempotencyKey ?? '').trim()
    if (!cleanKey) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'MISSING_IDEMPOTENCY_KEY',
          message: 'Idempotency-Key header is required',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const rl = this.limiter.consume(principal.tenantId)
    if (!rl.allowed) {
      return {
        ok: false,
        statusCode: 429,
        error: createErrorEnvelope({
          code: 'RATE_LIMITED',
          message: 'Tenant rate limit exceeded',
          retryable: true,
          correlation_id: correlationId,
        }),
      }
    }

    const parsed = F24CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid PDF export request payload',
          retryable: false,
          correlation_id: correlationId,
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
            message: 'Idempotency-Key reused with different payload',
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
        event: createCloudEvent({
          type: F24_EVENT_TYPE,
          subject: existing.id,
          tenantId: principal.tenantId,
          correlationId,
          data: { id: existing.id, replayed: true },
        }),
      }
    }

    const degraded = input.simulate_pool_degraded || this.breaker.getState(principal.tenantId) === 'OPEN'
    if (input.simulate_pool_degraded) this.breaker.recordFailure(principal.tenantId)
    else if (!degraded) this.breaker.recordSuccess(principal.tenantId)

    const renderStart = performance.now()
    const artifact = buildDeterministicPdfArtifact({
      template_id: input.template_id,
      pdf_profile: input.pdf_profile,
      brand_title: input.brand_title,
      page_size: input.page_size,
      sections: input.sections,
    })
    const renderLatencyMs = Number((performance.now() - renderStart).toFixed(3))
    const totalLatencyMs = Number((performance.now() - started).toFixed(3))

    const payload: Record<string, unknown> = {
      schema_version: SCHEMA_VERSION,
      contract: F24_CONTRACT,
      template_id: input.template_id,
      pdf_profile: input.pdf_profile,
      brand_title: input.brand_title,
      page_size: input.page_size,
      sections: input.sections,
      render_count: 1,
      content_sha256: artifact.content_sha256,
      byte_length: artifact.byte_length,
      page_count: artifact.page_count,
      render_latency_ms: renderLatencyMs,
      sla_p95_budget_ms: SLA_P95_BUDGET_MS,
      sla_met: totalLatencyMs < SLA_P95_BUDGET_MS,
      degraded_fallback_used: degraded,
      fallback_code: degraded ? 'OWN18_PROVIDER_UNAVAILABLE' : null,
    }

    const id = randomUUID()
    const now = new Date().toISOString()
    const status = degraded ? 'DEGRADED_FALLBACK' : 'PROCESSED'
    const c1 = computeAuditChecksum(GENESIS, 'null->RECEIVED', canonicalJson({ id, status: 'RECEIVED' }))
    const c2 = computeAuditChecksum(
      c1,
      `RECEIVED->${status}`,
      canonicalJson({ id, status, template_id: input.template_id, content_sha256: artifact.content_sha256 }),
    )
    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: now, previous_checksum: GENESIS, checksum: c1 },
      {
        from: 'RECEIVED',
        to: status,
        timestamp: now,
        previous_checksum: c1,
        checksum: c2,
        reason: degraded ? 'OWN18_PROVIDER_UNAVAILABLE' : 'PDF_RENDERED',
      },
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

    this.spans.emit({
      name: 'f24.pdf.render',
      tenantId: principal.tenantId,
      durationMs: totalLatencyMs,
      status: degraded ? 'DEGRADED' : 'OK',
      attributes: {
        template_id: input.template_id,
        pdf_profile: input.pdf_profile,
        page_count: artifact.page_count,
        render_ms: renderLatencyMs,
      },
    })

    return {
      ok: true,
      statusCode: 201,
      replayed: false,
      record,
      payload,
      event: createCloudEvent({
        type: F24_EVENT_TYPE,
        subject: id,
        tenantId: principal.tenantId,
        correlationId,
        data: {
          id,
          template_id: input.template_id,
          pdf_profile: input.pdf_profile,
          content_sha256: artifact.content_sha256,
          page_count: artifact.page_count,
          degraded_fallback_used: degraded,
        },
      }),
    }
  }

  getOrList(principal: VerifiedPrincipal, id?: string, correlationId: string = randomUUID()): F24ServiceResult {
    if (!id) {
      return { ok: true, statusCode: 200, records: this.repo.listByTenant(principal.tenantId, 50) }
    }
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return {
        ok: false,
        statusCode: 403,
        error: createErrorEnvelope({
          code: 'TENANT_MISMATCH',
          message: 'Record belongs to another tenant',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    const rec = this.repo.findById(principal.tenantId, id)
    if (!rec || rec.deleted_at) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'PDF export job not found',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    return { ok: true, statusCode: 200, record: rec, payload: JSON.parse(rec.payload_json) as Record<string, unknown> }
  }

  updateExportJob(
    principal: VerifiedPrincipal,
    id: string,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F24ServiceResult {
    const parsed = F24UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid PDF export update payload',
          retryable: false,
          correlation_id: correlationId,
          details: { issues: parsed.error.issues },
        }),
      }
    }
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return {
        ok: false,
        statusCode: 403,
        error: createErrorEnvelope({
          code: 'TENANT_MISMATCH',
          message: 'Record belongs to another tenant',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    const current = this.repo.findById(principal.tenantId, id)
    if (!current || current.deleted_at) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'PDF export job not found or deleted',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    const prev = JSON.parse(current.payload_json) as Record<string, unknown>
    const templateId = String(prev.template_id ?? '')
    const pageSize = String(prev.page_size ?? 'A4')
    const sections = Array.isArray(prev.sections) ? (prev.sections as F24Section[]) : []
    const nextBrandTitle = parsed.data.brand_title ?? String(prev.brand_title ?? '')
    const nextPdfProfile = parsed.data.pdf_profile ?? String(prev.pdf_profile ?? 'PDF/A-2b')
    const shouldReRender =
      parsed.data.re_render === true ||
      parsed.data.brand_title !== undefined ||
      parsed.data.pdf_profile !== undefined

    const renderStart = performance.now()
    const artifact = shouldReRender
      ? buildDeterministicPdfArtifact({
        template_id: templateId,
        pdf_profile: nextPdfProfile,
        brand_title: nextBrandTitle,
        page_size: pageSize,
        sections,
      })
      : null
    const renderLatencyMs = artifact
      ? Number((performance.now() - renderStart).toFixed(3))
      : Number(prev.render_latency_ms ?? 0)
    const nextRenderCount = Number(prev.render_count ?? 1) + (shouldReRender ? 1 : 0)

    const nextPayload: Record<string, unknown> = {
      ...prev,
      brand_title: nextBrandTitle,
      pdf_profile: nextPdfProfile,
      render_count: nextRenderCount,
      content_sha256: artifact ? artifact.content_sha256 : String(prev.content_sha256 ?? ''),
      byte_length: artifact ? artifact.byte_length : Number(prev.byte_length ?? 0),
      page_count: artifact ? artifact.page_count : Number(prev.page_count ?? 1),
      render_latency_ms: renderLatencyMs,
      sla_p95_budget_ms: SLA_P95_BUDGET_MS,
      sla_met: renderLatencyMs < SLA_P95_BUDGET_MS,
    }

    const nextStatus = parsed.data.status ?? current.status
    const now = new Date().toISOString()
    const nextChecksum = computeAuditChecksum(
      current.audit_checksum,
      `${current.status}->${nextStatus}`,
      canonicalJson({
        id,
        version: current.version + 1,
        brand_title: nextBrandTitle,
        pdf_profile: nextPdfProfile,
        content_sha256: nextPayload.content_sha256,
      }),
    )
    const transitions: StateTransition[] = [
      ...current.transitions,
      {
        from: current.status,
        to: nextStatus,
        timestamp: now,
        previous_checksum: current.audit_checksum,
        checksum: nextChecksum,
        reason: shouldReRender ? 'PDF_RE_RENDERED' : 'EXPORT_JOB_UPDATED',
      },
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
      return {
        ok: false,
        statusCode: code,
        error: createErrorEnvelope({
          code: updated.reason,
          message: `Update failed: ${updated.reason}`,
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }

    this.spans.emit({
      name: 'f24.pdf.update',
      tenantId: principal.tenantId,
      durationMs: renderLatencyMs,
      status: 'OK',
      attributes: {
        template_id: templateId,
        pdf_profile: nextPdfProfile,
        re_rendered: shouldReRender,
        render_count: nextRenderCount,
      },
    })

    return {
      ok: true,
      statusCode: 200,
      record: updated.record,
      payload: nextPayload,
      event: createCloudEvent({
        type: F24_EVENT_TYPE,
        subject: id,
        tenantId: principal.tenantId,
        correlationId,
        data: {
          id,
          version: updated.record.version,
          pdf_profile: nextPdfProfile,
          content_sha256: nextPayload.content_sha256,
          re_rendered: shouldReRender,
        },
      }),
    }
  }

  softDelete(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F24ServiceResult {
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return {
        ok: false,
        statusCode: 403,
        error: createErrorEnvelope({
          code: 'TENANT_MISMATCH',
          message: 'Record belongs to another tenant',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'PDF export job not found or already deleted',
          retryable: false,
          correlation_id: correlationId,
        }),
      }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
