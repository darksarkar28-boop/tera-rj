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
  F28_CONTRACT,
  F28_EVENT_TYPE,
  F28_STATE_TABLE,
  F28CreateRequestSchema,
  F28UpdateRequestSchema,
  type F28Edge,
  type F28Entity,
} from './r42_lightrag_multi_hop_context_enrichment_schema.ts'

export interface F28ServiceResult {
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

export function checkKahnDag(entities: F28Entity[], edges: F28Edge[]): { acyclic: boolean; topological_order: string[]; cycle_nodes: string[] } {
  const inDegree = new Map<string, number>()
  const adj = new Map<string, string[]>()
  for (const ent of entities) {
    inDegree.set(ent.id, 0)
    adj.set(ent.id, [])
  }
  for (const edge of edges) {
    if (!inDegree.has(edge.source) || !inDegree.has(edge.target)) continue
    adj.get(edge.source)!.push(edge.target)
    inDegree.set(edge.target, (inDegree.get(edge.target) ?? 0) + 1)
  }
  const queue: string[] = []
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id)
  }
  queue.sort((a, b) => a.localeCompare(b))
  const order: string[] = []
  while (queue.length > 0) {
    const node = queue.shift()!
    order.push(node)
    for (const next of adj.get(node) ?? []) {
      const nextDeg = (inDegree.get(next) ?? 0) - 1
      inDegree.set(next, nextDeg)
      if (nextDeg === 0) queue.push(next)
    }
  }
  const cycle_nodes = Array.from(inDegree.entries())
    .filter(([, deg]) => deg > 0)
    .map(([id]) => id)
  return { acyclic: cycle_nodes.length === 0, topological_order: order, cycle_nodes }
}

function runMultiHopEnrichment(
  entities: F28Entity[],
  edges: F28Edge[],
  queryText: string,
  maxHops: number,
): { matched_entity_ids: string[]; enriched_paths: Array<{ from: string; to: string; relation: string; hop: number }>; subgraph_sha256: string } {
  const tokens = queryText
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2)
  const seeds = entities
    .filter((e) => tokens.some((t) => e.label.toLowerCase().includes(t) || e.kind.toLowerCase().includes(t)))
    .map((e) => e.id)
  const startSet = new Set<string>(seeds.length > 0 ? seeds : [entities[0]!.id])
  const visited = new Set<string>(startSet)
  let frontier = Array.from(startSet)
  const enriched_paths: Array<{ from: string; to: string; relation: string; hop: number }> = []

  for (let hop = 1; hop <= maxHops; hop++) {
    const nextFrontier: string[] = []
    for (const src of frontier) {
      for (const edge of edges) {
        if (edge.source === src) {
          enriched_paths.push({ from: edge.source, to: edge.target, relation: edge.relation, hop })
          if (!visited.has(edge.target)) {
            visited.add(edge.target)
            nextFrontier.push(edge.target)
          }
        }
      }
    }
    frontier = nextFrontier
    if (frontier.length === 0) break
  }

  const matched_entity_ids = Array.from(visited).sort((a, b) => a.localeCompare(b))
  const subgraph_sha256 = sha256Hex(canonicalJson({ matched_entity_ids, enriched_paths }))
  return { matched_entity_ids, enriched_paths, subgraph_sha256 }
}

export class LightRagEnrichmentService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
  private readonly limiter = new TenantTokenBucketLimiter(100, 20)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F28_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F28ServiceResult {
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
    const parsed = F28CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid LightRAG graph payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }),
      }
    }

    const input = parsed.data
    const dag = checkKahnDag(input.entities, input.edges)
    if (input.enforce_dag && !dag.acyclic) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({ code: 'GRAPH_CYCLE_DETECTED', message: 'Knowledge graph contains a cycle', retryable: false, correlation_id: correlationId, details: { cycle_nodes: dag.cycle_nodes } }),
      }
    }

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
        event: createCloudEvent({ type: F28_EVENT_TYPE, subject: existing.id, tenantId: principal.tenantId, correlationId, data: { id: existing.id, replayed: true } }),
      }
    }

    const degraded = input.simulate_graph_degraded || this.breaker.getState(principal.tenantId) === 'OPEN'
    if (input.simulate_graph_degraded) this.breaker.recordFailure(principal.tenantId)
    else if (!degraded) this.breaker.recordSuccess(principal.tenantId)

    const enrichment = runMultiHopEnrichment(input.entities, input.edges, input.query_text, input.max_hops)
    const queryMs = Number((performance.now() - started).toFixed(3))

    const payload: Record<string, unknown> = {
      schema_version: SCHEMA_VERSION,
      contract: F28_CONTRACT,
      corpus_id: input.corpus_id,
      query_text: input.query_text,
      max_hops: input.max_hops,
      entities: input.entities,
      edges: input.edges,
      topological_order: dag.topological_order,
      matched_entity_ids: enrichment.matched_entity_ids,
      enriched_paths: enrichment.enriched_paths,
      subgraph_sha256: enrichment.subgraph_sha256,
      query_latency_ms: queryMs,
      sla_p95_target_ms: 200,
      degraded_fallback_used: degraded,
      fallback_code: degraded ? 'OWN08_GRAPH_STORE_UNAVAILABLE' : null,
    }

    const id = randomUUID()
    const now = new Date().toISOString()
    const status = degraded ? 'DEGRADED_FALLBACK' : 'PROCESSED'
    const c1 = computeAuditChecksum(GENESIS, 'null->RECEIVED', canonicalJson({ id, status: 'RECEIVED' }))
    const c2 = computeAuditChecksum(c1, `RECEIVED->${status}`, canonicalJson({ id, status, subgraph: enrichment.subgraph_sha256 }))
    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: now, previous_checksum: GENESIS, checksum: c1 },
      { from: 'RECEIVED', to: status, timestamp: now, previous_checksum: c1, checksum: c2, reason: degraded ? 'OWN08_GRAPH_STORE_UNAVAILABLE' : 'LIGHTRAG_SUBGRAPH_ENRICHED' },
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
    this.spans.emit({ name: 'f28.lightrag.enrich', tenantId: principal.tenantId, durationMs: queryMs, status: degraded ? 'DEGRADED' : 'OK', hop_count: input.max_hops })

    return {
      ok: true,
      statusCode: 201,
      replayed: false,
      record,
      payload,
      event: createCloudEvent({ type: F28_EVENT_TYPE, subject: id, tenantId: principal.tenantId, correlationId, data: { id, corpus_id: input.corpus_id, subgraph_sha256: enrichment.subgraph_sha256 } }),
    }
  }

  getOrList(principal: VerifiedPrincipal, id?: string, correlationId: string = randomUUID()): F28ServiceResult {
    if (!id) {
      return { ok: true, statusCode: 200, records: this.repo.listByTenant(principal.tenantId, 50) }
    }
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const rec = this.repo.findById(principal.tenantId, id)
    if (!rec || rec.deleted_at) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Graph enrichment record not found', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, record: rec, payload: JSON.parse(rec.payload_json) as Record<string, unknown> }
  }

  updateGraph(principal: VerifiedPrincipal, id: string, rawBody: unknown, correlationId: string = randomUUID()): F28ServiceResult {
    const parsed = F28UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid LightRAG update payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }) }
    }
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const current = this.repo.findById(principal.tenantId, id)
    if (!current || current.deleted_at) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Graph enrichment record not found or deleted', retryable: false, correlation_id: correlationId }) }
    }

    const prev = JSON.parse(current.payload_json) as Record<string, unknown>
    const entities: F28Entity[] = [
      ...((prev.entities as F28Entity[]) ?? []),
      ...(parsed.data.add_entities ?? []),
    ]
    const edges: F28Edge[] = [
      ...((prev.edges as F28Edge[]) ?? []),
      ...(parsed.data.add_edges ?? []),
    ]
    const dag = checkKahnDag(entities, edges)
    if (!dag.acyclic) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({ code: 'GRAPH_CYCLE_DETECTED', message: 'Updated graph introduces a cycle', retryable: false, correlation_id: correlationId, details: { cycle_nodes: dag.cycle_nodes } }),
      }
    }

    const queryText = parsed.data.query_text ?? String(prev.query_text)
    const maxHops = parsed.data.max_hops ?? Number(prev.max_hops ?? 2)
    const enrichment = runMultiHopEnrichment(entities, edges, queryText, maxHops)

    const nextPayload: Record<string, unknown> = {
      ...prev,
      query_text: queryText,
      max_hops: maxHops,
      entities,
      edges,
      topological_order: dag.topological_order,
      matched_entity_ids: enrichment.matched_entity_ids,
      enriched_paths: enrichment.enriched_paths,
      subgraph_sha256: enrichment.subgraph_sha256,
    }
    const nextStatus = parsed.data.status ?? current.status
    const now = new Date().toISOString()
    const nextChecksum = computeAuditChecksum(
      current.audit_checksum,
      `${current.status}->${nextStatus}`,
      canonicalJson({ id, version: current.version + 1, subgraph: enrichment.subgraph_sha256 }),
    )
    const nextTransitions: StateTransition[] = [
      ...current.transitions,
      { from: current.status, to: nextStatus, timestamp: now, previous_checksum: current.audit_checksum, checksum: nextChecksum, reason: 'LIGHTRAG_GRAPH_UPDATED' },
    ]
    const updated = this.repo.updateOptimistic(principal.tenantId, id, parsed.data.expected_version, {
      status: nextStatus,
      payload_json: JSON.stringify(nextPayload),
      audit_checksum: nextChecksum,
      transitions: nextTransitions,
      updated_at: now,
    })
    if (!updated) {
      return { ok: false, statusCode: 409, error: createErrorEnvelope({ code: 'VERSION_CONFLICT', message: 'Optimistic lock version mismatch', retryable: true, correlation_id: correlationId }) }
    }
    const fresh = this.repo.findById(principal.tenantId, id) ?? undefined
    return {
      ok: true,
      statusCode: 200,
      record: fresh,
      payload: nextPayload,
      event: createCloudEvent({ type: F28_EVENT_TYPE, subject: id, tenantId: principal.tenantId, correlationId, data: { id, version: fresh?.version ?? current.version + 1, subgraph_sha256: enrichment.subgraph_sha256 } }),
    }
  }

  softDelete(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F28ServiceResult {
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Graph enrichment record not found or already deleted', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
