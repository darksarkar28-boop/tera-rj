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
  F30_CONTRACT,
  F30_EVENT_TYPE,
  F30_STATE_TABLE,
  F30CreateRequestSchema,
  F30UpdateRequestSchema,
  type F30OcrEngine,
} from './r34_neural_ocr_r43_attachment_ingestion_schema.ts'

export interface OcrWordBox {
  word: string
  bbox: [number, number, number, number]
  confidence: number
}

export interface F30ServiceResult {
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

export function selectOcrEngine(confidenceScore: number): F30OcrEngine {
  if (confidenceScore >= 0.92) return 'tesseract'
  if (confidenceScore >= 0.80) return 'surya'
  if (confidenceScore >= 0.65) return 'paddle'
  return 'minicpm-v'
}

function buildDeterministicWordBoxes(rawText: string, baseConfidence: number): OcrWordBox[] {
  const words = rawText.trim().split(/\s+/).filter(Boolean)
  const boxes: OcrWordBox[] = []
  let xCursor = 0.05
  let yCursor = 0.08
  const lineHeight = 0.045
  const wordHeight = 0.032

  for (let i = 0; i < words.length; i += 1) {
    const word = words[i] ?? ''
    const width = Math.min(0.35, Math.max(0.04, word.length * 0.014))
    if (xCursor + width > 0.95) {
      xCursor = 0.05
      yCursor = Number(Math.min(0.92, yCursor + lineHeight).toFixed(4))
    }
    const x1 = Number(xCursor.toFixed(4))
    const y1 = Number(yCursor.toFixed(4))
    const x2 = Number(Math.min(0.98, x1 + width).toFixed(4))
    const y2 = Number(Math.min(0.98, y1 + wordHeight).toFixed(4))
    const jitter = ((i % 5) - 2) * 0.004
    const confidence = Number(Math.max(0, Math.min(1, baseConfidence + jitter)).toFixed(4))
    boxes.push({ word, bbox: [x1, y1, x2, y2], confidence })
    xCursor = Number((x2 + 0.015).toFixed(4))
  }

  return boxes
}

function buildMarkdownTable(attachmentName: string, boxes: OcrWordBox[], extractTables: boolean): string | null {
  if (!extractTables) return null
  const header = [
    `### Extracted Table: ${attachmentName}`,
    '| Index | Word | BBox [x1, y1, x2, y2] | Confidence |',
    '| --- | --- | --- | --- |',
  ]
  const rows = boxes.slice(0, 20).map((b, idx) => (
    `| ${idx + 1} | ${b.word.replace(/\|/g, '\\|')} | [${b.bbox.join(', ')}] | ${b.confidence.toFixed(4)} |`
  ))
  return [...header, ...rows].join('\n')
}

export class NeuralOcrIngestionService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
  private readonly limiter = new TenantTokenBucketLimiter(100, 20)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F30_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F30ServiceResult {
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
    const parsed = F30CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid OCR ingestion payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }),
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
        event: createCloudEvent({ type: F30_EVENT_TYPE, subject: existing.id, tenantId: principal.tenantId, correlationId, data: { id: existing.id, replayed: true } }),
      }
    }

    const degraded = input.simulate_ocr_degraded || this.breaker.getState(principal.tenantId) === 'OPEN'
    if (input.simulate_ocr_degraded) this.breaker.recordFailure(principal.tenantId)
    else if (!degraded) this.breaker.recordSuccess(principal.tenantId)

    const engine = degraded ? 'tesseract' : selectOcrEngine(input.confidence_score)
    const fastPath = engine === 'tesseract'
    const wordBoxes = buildDeterministicWordBoxes(input.raw_text_hint, input.confidence_score)
    const markdownTable = buildMarkdownTable(input.attachment_name, wordBoxes, input.extract_tables)
    const extractionDigest = sha256Hex(canonicalJson({
      attachment_name: input.attachment_name,
      mime_type: input.mime_type,
      page_count: input.page_count,
      engine,
      word_boxes: wordBoxes,
      markdown_table: markdownTable,
    }))
    const elapsedMs = performance.now() - started
    const msPerPage = Number((elapsedMs / input.page_count).toFixed(3))

    const payload: Record<string, unknown> = {
      schema_version: SCHEMA_VERSION,
      contract: F30_CONTRACT,
      attachment_name: input.attachment_name,
      mime_type: input.mime_type,
      page_count: input.page_count,
      confidence_score: input.confidence_score,
      selected_engine: engine,
      cpu_fast_path: fastPath,
      extract_tables: input.extract_tables,
      word_boxes: wordBoxes,
      markdown_table: markdownTable,
      verified_markdown: null,
      extraction_digest_sha256: extractionDigest,
      ms_per_page: msPerPage,
      sla_p95_target_ms_per_page: 180,
      degraded_fallback_used: degraded,
      fallback_code: degraded ? 'R34_OCR_ENGINE_DEGRADED' : null,
    }

    const id = randomUUID()
    const now = new Date().toISOString()
    const status = degraded ? 'DEGRADED_FALLBACK' : 'PROCESSED'
    const c1 = computeAuditChecksum(GENESIS, 'null->RECEIVED', canonicalJson({ id, status: 'RECEIVED' }))
    const c2 = computeAuditChecksum(c1, `RECEIVED->${status}`, canonicalJson({ id, status, engine, extractionDigest }))
    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: now, previous_checksum: GENESIS, checksum: c1 },
      { from: 'RECEIVED', to: status, timestamp: now, previous_checksum: c1, checksum: c2, reason: degraded ? 'R34_OCR_ENGINE_DEGRADED' : 'OCR_EXTRACTION_COMPLETED' },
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
    this.spans.emit({ name: 'f30.ocr.extract', tenantId: principal.tenantId, durationMs: msPerPage, status: degraded ? 'DEGRADED' : 'OK', engine })

    return {
      ok: true,
      statusCode: 201,
      replayed: false,
      record,
      payload,
      event: createCloudEvent({ type: F30_EVENT_TYPE, subject: id, tenantId: principal.tenantId, correlationId, data: { id, attachment_name: input.attachment_name, selected_engine: engine, extraction_digest_sha256: extractionDigest } }),
    }
  }

  getOrList(principal: VerifiedPrincipal, id?: string, correlationId: string = randomUUID()): F30ServiceResult {
    if (!id) {
      return { ok: true, statusCode: 200, records: this.repo.listByTenant(principal.tenantId, 50) }
    }
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const rec = this.repo.findById(principal.tenantId, id)
    if (!rec || rec.deleted_at) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'OCR extraction job not found', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, record: rec, payload: JSON.parse(rec.payload_json) as Record<string, unknown> }
  }

  updateJob(principal: VerifiedPrincipal, id: string, rawBody: unknown, correlationId: string = randomUUID()): F30ServiceResult {
    const parsed = F30UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid OCR job update payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }) }
    }
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const current = this.repo.findById(principal.tenantId, id)
    if (!current || current.deleted_at) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'OCR extraction job not found or deleted', retryable: false, correlation_id: correlationId }) }
    }
    const prev = JSON.parse(current.payload_json) as Record<string, unknown>
    const nextEngine = parsed.data.engine_override ?? prev.selected_engine
    const nextVerifiedMarkdown = parsed.data.verified_markdown ?? prev.verified_markdown
    const nextDigest = sha256Hex(canonicalJson({
      attachment_name: prev.attachment_name,
      mime_type: prev.mime_type,
      page_count: prev.page_count,
      engine: nextEngine,
      word_boxes: prev.word_boxes,
      markdown_table: prev.markdown_table,
      verified_markdown: nextVerifiedMarkdown,
    }))
    const nextPayload: Record<string, unknown> = {
      ...prev,
      selected_engine: nextEngine,
      cpu_fast_path: nextEngine === 'tesseract',
      verified_markdown: nextVerifiedMarkdown,
      extraction_digest_sha256: nextDigest,
    }
    const nextStatus = parsed.data.status ?? current.status
    const now = new Date().toISOString()
    const payloadJson = JSON.stringify(nextPayload)
    const nextChecksum = computeAuditChecksum(current.audit_checksum, `${current.status}->${nextStatus}`, payloadJson)
    const transitions: StateTransition[] = [
      ...current.transitions,
      { from: current.status, to: nextStatus, timestamp: now, previous_checksum: current.audit_checksum, checksum: nextChecksum, reason: parsed.data.engine_override ? 'OCR_ENGINE_OVERRIDDEN' : 'OCR_JOB_UPDATED' },
    ]
    const updated = this.repo.updateOptimistic(principal.tenantId, id, parsed.data.expected_version, {
      status: nextStatus,
      payload_json: payloadJson,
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
      payload: nextPayload,
      event: createCloudEvent({ type: F30_EVENT_TYPE, subject: id, tenantId: principal.tenantId, correlationId, data: { id, version: updated.record.version, selected_engine: nextEngine, extraction_digest_sha256: nextDigest } }),
    }
  }

  softDelete(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F30ServiceResult {
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'OCR extraction job not found or already deleted', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
