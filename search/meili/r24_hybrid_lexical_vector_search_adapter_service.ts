import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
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
  type PersistedStateRecord,
  type StateTransition,
  type CloudEventEnvelope,
  type ErrorEnvelope,
  type PipelineStatus,
} from '../../core/shared/r31_prod_kernel.ts'
import type { VerifiedPrincipal } from '../../server/utils/authGuard.ts'
import {
  F14CreateRequestSchema,
  F14UpdateRequestSchema,
  type F14Doc,
  type F14Payload,
  type F14SearchHit,
} from './r24_hybrid_lexical_vector_search_adapter_schema.ts'

export const F14_TABLE_NAME = 'tera_rj_search_sync_checkpoints_f14' as const
export const F14_EVENT_TYPE = 'com.aether.r31.r24_hybrid_lexical_vector_search_adapter.v1' as const
export const F14_CONTRACT = 'contracts.search.hybrid.http.v1' as const

const RRF_K = 60
const BM25_K1 = 1.5
const BM25_B = 0.75

export interface F14ServiceOptions {
  limiter?: TenantTokenBucketLimiter
  circuitBreaker?: TenantCircuitBreaker
  spanBuffer?: OTelSpanRingBuffer
}

export interface F14CreateResult {
  ok: boolean
  statusCode: number
  record?: PersistedStateRecord
  payload?: F14Payload
  event?: CloudEventEnvelope<F14Payload>
  replayed?: boolean
  error?: ErrorEnvelope
}

export interface F14GetListResult {
  ok: boolean
  statusCode: number
  record?: PersistedStateRecord
  records?: PersistedStateRecord[]
  error?: ErrorEnvelope
}

export interface F14UpdateResult {
  ok: boolean
  statusCode: number
  record?: PersistedStateRecord
  payload?: F14Payload
  event?: CloudEventEnvelope<F14Payload>
  error?: ErrorEnvelope
}

export interface F14DeleteResult {
  ok: boolean
  statusCode: number
  deleted?: boolean
  error?: ErrorEnvelope
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000
}

function tokenize(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9]+/g) ?? []
}

function quantizeInt8(vec: number[]): Int8Array {
  let maxAbs = 0
  for (let i = 0; i < vec.length; i += 1) {
    const absVal = Math.abs(vec[i] ?? 0)
    if (absVal > maxAbs) maxAbs = absVal
  }
  const out = new Int8Array(vec.length)
  if (maxAbs === 0) return out
  for (let i = 0; i < vec.length; i += 1) {
    const scaled = Math.round(((vec[i] ?? 0) / maxAbs) * 127)
    out[i] = Math.max(-127, Math.min(127, scaled))
  }
  return out
}

function quantizedCosineSimilarity(a: Int8Array, b: Int8Array): number {
  const len = Math.min(a.length, b.length)
  if (len === 0) return 0
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < len; i += 1) {
    const va = a[i] ?? 0
    const vb = b[i] ?? 0
    dot += va * vb
    normA += va * va
    normB += vb * vb
  }
  if (normA === 0 || normB === 0) return 0
  return round6(dot / (Math.sqrt(normA) * Math.sqrt(normB)))
}

function computeBm25Scores(query: string, documents: F14Doc[]): Map<string, number> {
  const queryTerms = tokenize(query)
  const docTokensList = documents.map((doc) => ({
    docId: doc.doc_id,
    tokens: tokenize(`${doc.title} ${doc.body}`),
  }))

  const docCount = documents.length
  const totalLen = docTokensList.reduce((acc, item) => acc + item.tokens.length, 0)
  const avgDocLen = totalLen > 0 ? totalLen / docCount : 1

  const docFreq = new Map<string, number>()
  const termFreqs = new Map<string, Map<string, number>>()

  for (const item of docTokensList) {
    const tfMap = new Map<string, number>()
    for (const token of item.tokens) {
      tfMap.set(token, (tfMap.get(token) ?? 0) + 1)
    }
    termFreqs.set(item.docId, tfMap)
    for (const uniqueTerm of tfMap.keys()) {
      docFreq.set(uniqueTerm, (docFreq.get(uniqueTerm) ?? 0) + 1)
    }
  }

  const scores = new Map<string, number>()
  for (const item of docTokensList) {
    const tfMap = termFreqs.get(item.docId) ?? new Map<string, number>()
    const dl = item.tokens.length
    let score = 0
    for (const term of queryTerms) {
      const tf = tfMap.get(term) ?? 0
      if (tf === 0) continue
      const df = docFreq.get(term) ?? 0
      const idf = Math.log(1 + (docCount - df + 0.5) / (df + 0.5))
      const denom = tf + BM25_K1 * (1 - BM25_B + BM25_B * (dl / avgDocLen))
      score += idf * ((tf * (BM25_K1 + 1)) / denom)
    }
    scores.set(item.docId, round6(score))
  }
  return scores
}

function executeHybridSearch(
  query: string,
  queryEmbedding: number[],
  documents: F14Doc[],
  topK: number,
  degraded: boolean,
): { hits: F14SearchHit[]; latencyMs: number } {
  const startMs = performance.now()
  const bm25Scores = computeBm25Scores(query, documents)

  const lexicalRanked = [...documents].sort((a, b) => {
    const diff = (bm25Scores.get(b.doc_id) ?? 0) - (bm25Scores.get(a.doc_id) ?? 0)
    return diff !== 0 ? diff : a.doc_id.localeCompare(b.doc_id)
  })
  const lexicalRankMap = new Map<string, number>()
  lexicalRanked.forEach((doc, idx) => {
    lexicalRankMap.set(doc.doc_id, idx + 1)
  })

  if (degraded) {
    const hits: F14SearchHit[] = lexicalRanked.slice(0, topK).map((doc) => {
      const bm25 = bm25Scores.get(doc.doc_id) ?? 0
      const lexRank = lexicalRankMap.get(doc.doc_id) ?? documents.length
      return {
        doc_id: doc.doc_id,
        title: doc.title,
        bm25_score: bm25,
        vector_score: 0,
        rrf_score: round6(1 / (RRF_K + lexRank)),
      }
    })
    return {
      hits,
      latencyMs: Number((performance.now() - startMs).toFixed(3)),
    }
  }

  const qQuery = quantizeInt8(queryEmbedding)
  const vectorScores = new Map<string, number>()
  for (const doc of documents) {
    const qDoc = quantizeInt8(doc.embedding)
    vectorScores.set(doc.doc_id, quantizedCosineSimilarity(qQuery, qDoc))
  }

  const vectorRanked = [...documents].sort((a, b) => {
    const diff = (vectorScores.get(b.doc_id) ?? 0) - (vectorScores.get(a.doc_id) ?? 0)
    return diff !== 0 ? diff : a.doc_id.localeCompare(b.doc_id)
  })
  const vectorRankMap = new Map<string, number>()
  vectorRanked.forEach((doc, idx) => {
    vectorRankMap.set(doc.doc_id, idx + 1)
  })

  const fused: F14SearchHit[] = documents.map((doc) => {
    const bm25 = bm25Scores.get(doc.doc_id) ?? 0
    const vec = vectorScores.get(doc.doc_id) ?? 0
    const lexRank = lexicalRankMap.get(doc.doc_id) ?? documents.length
    const vecRank = vectorRankMap.get(doc.doc_id) ?? documents.length
    const rrf = round6(1 / (RRF_K + lexRank) + 1 / (RRF_K + vecRank))
    return {
      doc_id: doc.doc_id,
      title: doc.title,
      bm25_score: bm25,
      vector_score: vec,
      rrf_score: rrf,
    }
  })

  fused.sort((a, b) => {
    if (b.rrf_score !== a.rrf_score) return b.rrf_score - a.rrf_score
    if (b.bm25_score !== a.bm25_score) return b.bm25_score - a.bm25_score
    return a.doc_id.localeCompare(b.doc_id)
  })

  return {
    hits: fused.slice(0, topK),
    latencyMs: Number((performance.now() - startMs).toFixed(3)),
  }
}

function buildInitialTransitions(
  finalStatus: PipelineStatus,
  payloadJson: string,
  now: string,
  reason?: string,
): StateTransition[] {
  const steps: Array<{ from: PipelineStatus | null; to: PipelineStatus; reason?: string }> = [
    { from: null, to: 'RECEIVED' },
    { from: 'RECEIVED', to: 'VALIDATED' },
    { from: 'VALIDATED', to: 'PROCESSED' },
    { from: 'PROCESSED', to: finalStatus, ...(reason ? { reason } : {}) },
  ]
  const transitions: StateTransition[] = []
  let prevChecksum = 'GENESIS'
  for (const step of steps) {
    const label = `${step.from ?? 'INIT'}->${step.to}`
    const checksum = computeAuditChecksum(prevChecksum, label, payloadJson)
    transitions.push({
      from: step.from,
      to: step.to,
      timestamp: now,
      previous_checksum: prevChecksum,
      checksum,
      ...(step.reason ? { reason: step.reason } : {}),
    })
    prevChecksum = checksum
  }
  return transitions
}

export class R24HybridSearchAdapterService {
  private readonly repo: SqliteStateRepository
  private readonly limiter: TenantTokenBucketLimiter
  private readonly circuitBreaker: TenantCircuitBreaker
  private readonly spanBuffer: OTelSpanRingBuffer

  constructor(db: DatabaseSync, options: F14ServiceOptions = {}) {
    this.repo = new SqliteStateRepository(db, F14_TABLE_NAME)
    this.limiter = options.limiter ?? new TenantTokenBucketLimiter(60, 10)
    this.circuitBreaker = options.circuitBreaker ?? new TenantCircuitBreaker(5, 30_000, 15_000)
    this.spanBuffer = options.spanBuffer ?? new OTelSpanRingBuffer(1000)
  }

  getSpanBuffer(): OTelSpanRingBuffer {
    return this.spanBuffer
  }

  getCircuitBreaker(): TenantCircuitBreaker {
    return this.circuitBreaker
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string,
    rawBody: unknown,
    correlationId?: string,
  ): F14CreateResult {
    const corrId = correlationId || randomUUID()
    const rate = this.limiter.consume(principal.tenantId)
    if (!rate.allowed) {
      return {
        ok: false,
        statusCode: 429,
        error: createErrorEnvelope({
          code: 'RATE_LIMITED',
          message: 'Tenant rate limit exceeded',
          retryable: true,
          correlation_id: corrId,
        }),
      }
    }

    const cleanKey = idempotencyKey.trim()
    if (!cleanKey) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'INVALID_IDEMPOTENCY_KEY',
          message: 'Idempotency key is required',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    const parsed = F14CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid hybrid search request payload',
          retryable: false,
          correlation_id: corrId,
          details: { issues: parsed.error.issues },
        }),
      }
    }

    const req = parsed.data
    const requestHash = sha256Hex(canonicalJson(req))
    const existing = this.repo.findByIdempotencyKey(principal.tenantId, cleanKey)
    if (existing) {
      if (existing.request_hash !== requestHash) {
        return {
          ok: false,
          statusCode: 409,
          error: createErrorEnvelope({
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'Idempotency key reused with a different request payload',
            retryable: false,
            correlation_id: corrId,
          }),
        }
      }
      const existingPayload = JSON.parse(existing.payload_json) as F14Payload
      const event = createCloudEvent<F14Payload>({
        type: F14_EVENT_TYPE,
        subject: existing.id,
        tenantId: principal.tenantId,
        correlationId: corrId,
        data: existingPayload,
      })
      this.spanBuffer.emit({
        op: 'f14.createOrReplay',
        tenant_id: principal.tenantId,
        record_id: existing.id,
        replayed: true,
        correlation_id: corrId,
      })
      return {
        ok: true,
        statusCode: 200,
        record: existing,
        payload: existingPayload,
        event,
        replayed: true,
      }
    }

    const cbState = this.circuitBreaker.getState(principal.tenantId)
    const degraded = req.simulate_pool_degraded || cbState === 'OPEN'
    if (req.simulate_pool_degraded) {
      this.circuitBreaker.recordFailure(principal.tenantId)
    } else if (cbState !== 'OPEN') {
      this.circuitBreaker.recordSuccess(principal.tenantId)
    }

    const { hits, latencyMs } = executeHybridSearch(
      req.query,
      req.query_embedding,
      req.documents,
      req.top_k,
      degraded,
    )

    const id = randomUUID()
    const now = new Date().toISOString()
    const payload: F14Payload = {
      schema_version: SCHEMA_VERSION,
      contract: F14_CONTRACT,
      index_name: req.index_name,
      query: req.query,
      top_k: req.top_k,
      total_documents: req.documents.length,
      hits,
      search_latency_ms: latencyMs,
      degraded_fallback_used: degraded,
      ...(degraded ? { fallback_code: 'OWN18_PROVIDER_UNAVAILABLE' as const } : {}),
      checkpoint_cursor: `chk_${sha256Hex(`${req.index_name}|${id}`).slice(0, 16)}`,
    }

    const payloadJson = canonicalJson(payload)
    const finalStatus: PipelineStatus = degraded ? 'DEGRADED_FALLBACK' : 'COMPLETED'
    const transitions = buildInitialTransitions(
      finalStatus,
      payloadJson,
      now,
      degraded ? 'OWN18_PROVIDER_UNAVAILABLE' : undefined,
    )
    const auditChecksum = transitions[transitions.length - 1]!.checksum

    const record: PersistedStateRecord = {
      id,
      tenant_id: principal.tenantId,
      idempotency_key: cleanKey,
      request_hash: requestHash,
      status: finalStatus,
      version: 1,
      payload_json: payloadJson,
      audit_checksum: auditChecksum,
      transitions,
      deleted_at: null,
      created_at: now,
      updated_at: now,
    }

    this.repo.insert(record)

    const event = createCloudEvent<F14Payload>({
      type: F14_EVENT_TYPE,
      subject: id,
      tenantId: principal.tenantId,
      correlationId: corrId,
      data: payload,
    })

    this.spanBuffer.emit({
      op: 'f14.createOrReplay',
      tenant_id: principal.tenantId,
      record_id: id,
      degraded_fallback_used: degraded,
      search_latency_ms: latencyMs,
      hit_count: hits.length,
      correlation_id: corrId,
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

  getOrList(principal: VerifiedPrincipal, id?: string): F14GetListResult {
    const corrId = randomUUID()
    const rate = this.limiter.consume(principal.tenantId)
    if (!rate.allowed) {
      return {
        ok: false,
        statusCode: 429,
        error: createErrorEnvelope({
          code: 'RATE_LIMITED',
          message: 'Tenant rate limit exceeded',
          retryable: true,
          correlation_id: corrId,
        }),
      }
    }

    if (id) {
      const ownerTenant = this.repo.findOwnerTenant(id)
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
      const record = this.repo.findById(principal.tenantId, id, false)
      if (!record) {
        return {
          ok: false,
          statusCode: 404,
          error: createErrorEnvelope({
            code: 'NOT_FOUND',
            message: 'Search sync checkpoint not found',
            retryable: false,
            correlation_id: corrId,
          }),
        }
      }
      return { ok: true, statusCode: 200, record }
    }

    const records = this.repo.listByTenant(principal.tenantId)
    return { ok: true, statusCode: 200, records }
  }

  updateOptimistic(
    principal: VerifiedPrincipal,
    id: string,
    rawBody: unknown,
    correlationId?: string,
  ): F14UpdateResult {
    const corrId = correlationId || randomUUID()
    const rate = this.limiter.consume(principal.tenantId)
    if (!rate.allowed) {
      return {
        ok: false,
        statusCode: 429,
        error: createErrorEnvelope({
          code: 'RATE_LIMITED',
          message: 'Tenant rate limit exceeded',
          retryable: true,
          correlation_id: corrId,
        }),
      }
    }

    const ownerTenant = this.repo.findOwnerTenant(id)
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

    const parsed = F14UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid checkpoint update payload',
          retryable: false,
          correlation_id: corrId,
          details: { issues: parsed.error.issues },
        }),
      }
    }

    const existing = this.repo.findById(principal.tenantId, id, true)
    if (!existing || existing.deleted_at) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'Search sync checkpoint not found',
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
        }),
      }
    }

    const currentPayload = JSON.parse(existing.payload_json) as F14Payload
    const nextPayload: F14Payload = {
      ...currentPayload,
      ...(parsed.data.checkpoint_cursor ? { checkpoint_cursor: parsed.data.checkpoint_cursor } : {}),
    }
    const nextStatus: PipelineStatus = parsed.data.status ?? existing.status
    const nextPayloadJson = canonicalJson(nextPayload)
    const now = new Date().toISOString()
    const transitionLabel = `${existing.status}->${nextStatus}`
    const nextChecksum = computeAuditChecksum(existing.audit_checksum, transitionLabel, nextPayloadJson)
    const nextTransitions: StateTransition[] = [
      ...existing.transitions,
      {
        from: existing.status,
        to: nextStatus,
        timestamp: now,
        previous_checksum: existing.audit_checksum,
        checksum: nextChecksum,
      },
    ]

    const updated = this.repo.updateOptimistic(principal.tenantId, id, parsed.data.expected_version, {
      status: nextStatus,
      payload_json: nextPayloadJson,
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
          message: isConflict ? 'Optimistic lock version mismatch' : 'Search sync checkpoint not found',
          retryable: isConflict,
          correlation_id: corrId,
        }),
      }
    }

    const event = createCloudEvent<F14Payload>({
      type: F14_EVENT_TYPE,
      subject: id,
      tenantId: principal.tenantId,
      correlationId: corrId,
      data: nextPayload,
    })

    this.spanBuffer.emit({
      op: 'f14.updateOptimistic',
      tenant_id: principal.tenantId,
      record_id: id,
      version: updated.record.version,
      correlation_id: corrId,
    })

    return {
      ok: true,
      statusCode: 200,
      record: updated.record,
      payload: nextPayload,
      event,
    }
  }

  softDelete(principal: VerifiedPrincipal, id: string, correlationId?: string): F14DeleteResult {
    const corrId = correlationId || randomUUID()
    const rate = this.limiter.consume(principal.tenantId)
    if (!rate.allowed) {
      return {
        ok: false,
        statusCode: 429,
        error: createErrorEnvelope({
          code: 'RATE_LIMITED',
          message: 'Tenant rate limit exceeded',
          retryable: true,
          correlation_id: corrId,
        }),
      }
    }

    const ownerTenant = this.repo.findOwnerTenant(id)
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

    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'Search sync checkpoint not found',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    this.spanBuffer.emit({
      op: 'f14.softDelete',
      tenant_id: principal.tenantId,
      record_id: id,
      correlation_id: corrId,
    })

    return { ok: true, statusCode: 200, deleted: true }
  }
}
