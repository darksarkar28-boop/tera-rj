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
  F35_CONTRACT,
  F35_EVENT_TYPE,
  F35_STATE_TABLE,
  F35CreateRequestSchema,
  F35UpdateRequestSchema,
  type F35PlanNode,
} from './self_optimizing_autonomous_domain_agent_v2_schema.ts'

export interface F35ServiceResult {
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

export function validateAgentPlanDag(nodes: F35PlanNode[]): { acyclic: boolean; execution_order: string[]; cycle_nodes: string[] } {
  const inDegree = new Map<string, number>()
  const adj = new Map<string, string[]>()
  for (const n of nodes) {
    inDegree.set(n.id, 0)
    adj.set(n.id, [])
  }
  for (const n of nodes) {
    for (const dep of n.depends_on) {
      if (!inDegree.has(dep)) continue
      adj.get(dep)!.push(n.id)
      inDegree.set(n.id, (inDegree.get(n.id) ?? 0) + 1)
    }
  }
  const queue: string[] = []
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id)
  }
  queue.sort((a, b) => a.localeCompare(b))
  const execution_order: string[] = []
  while (queue.length > 0) {
    const curr = queue.shift()!
    execution_order.push(curr)
    for (const nxt of adj.get(curr) ?? []) {
      const deg = (inDegree.get(nxt) ?? 0) - 1
      inDegree.set(nxt, deg)
      if (deg === 0) queue.push(nxt)
    }
  }
  const cycle_nodes = Array.from(inDegree.entries())
    .filter(([, deg]) => deg > 0)
    .map(([id]) => id)
  return { acyclic: cycle_nodes.length === 0, execution_order, cycle_nodes }
}

export class AutonomousDomainAgentService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
  private readonly limiter = new TenantTokenBucketLimiter(100, 20)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F35_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F35ServiceResult {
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
    const parsed = F35CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid autonomous agent run payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }),
      }
    }

    const input = parsed.data
    if (input.plan_nodes.length > input.max_steps) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({ code: 'STEP_BUDGET_EXCEEDED', message: 'Plan node count exceeds max_steps budget', retryable: false, correlation_id: correlationId }),
      }
    }
    const estimatedTotalTokens = input.plan_nodes.reduce((sum, n) => sum + n.estimated_tokens, 0)
    if (estimatedTotalTokens > input.max_tokens) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({ code: 'TOKEN_BUDGET_EXCEEDED', message: 'Estimated plan tokens exceed max_tokens budget', retryable: false, correlation_id: correlationId }),
      }
    }

    const dag = validateAgentPlanDag(input.plan_nodes)
    if (!dag.acyclic) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({ code: 'GRAPH_CYCLE_DETECTED', message: 'Agent plan state graph contains a cycle', retryable: false, correlation_id: correlationId, details: { cycle_nodes: dag.cycle_nodes } }),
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
        event: createCloudEvent({ type: F35_EVENT_TYPE, subject: existing.id, tenantId: principal.tenantId, correlationId, data: { id: existing.id, replayed: true } }),
      }
    }

    const degraded = input.simulate_sandbox_degraded || this.breaker.getState(principal.tenantId) === 'OPEN'
    if (input.simulate_sandbox_degraded) this.breaker.recordFailure(principal.tenantId)
    else if (!degraded) this.breaker.recordSuccess(principal.tenantId)

    const planDigest = sha256Hex(canonicalJson({ goal: input.goal, execution_order: dag.execution_order, plan_nodes: input.plan_nodes }))
    const spinupMs = Number((performance.now() - started).toFixed(3))

    const payload: Record<string, unknown> = {
      schema_version: SCHEMA_VERSION,
      contract: F35_CONTRACT,
      goal: input.goal,
      max_steps: input.max_steps,
      max_tokens: input.max_tokens,
      tokens_used: 0,
      estimated_total_tokens: estimatedTotalTokens,
      execution_order: dag.execution_order,
      completed_node_ids: [],
      reward_score: null,
      plan_sha256: planDigest,
      sandbox_spinup_ms: spinupMs,
      sla_spinup_target_ms: 1500,
      degraded_fallback_used: degraded,
      fallback_code: degraded ? 'AGENT_SANDBOX_UNAVAILABLE' : null,
    }

    const id = randomUUID()
    const now = new Date().toISOString()
    const status = degraded ? 'DEGRADED_FALLBACK' : 'PROCESSED'
    const c1 = computeAuditChecksum(GENESIS, 'null->RECEIVED', canonicalJson({ id, status: 'RECEIVED' }))
    const c2 = computeAuditChecksum(c1, `RECEIVED->${status}`, canonicalJson({ id, status, planDigest }))
    const transitions: StateTransition[] = [
      { from: null, to: 'RECEIVED', timestamp: now, previous_checksum: GENESIS, checksum: c1 },
      { from: 'RECEIVED', to: status, timestamp: now, previous_checksum: c1, checksum: c2, reason: degraded ? 'AGENT_SANDBOX_UNAVAILABLE' : 'AGENT_PLAN_SCHEDULED' },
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
    this.spans.emit({ name: 'f35.agent.schedule', tenantId: principal.tenantId, durationMs: spinupMs, status: degraded ? 'DEGRADED' : 'OK', steps: dag.execution_order.length })

    return {
      ok: true,
      statusCode: 201,
      replayed: false,
      record,
      payload,
      event: createCloudEvent({ type: F35_EVENT_TYPE, subject: id, tenantId: principal.tenantId, correlationId, data: { id, plan_sha256: planDigest, step_count: dag.execution_order.length } }),
    }
  }

  getOrList(principal: VerifiedPrincipal, id?: string, correlationId: string = randomUUID()): F35ServiceResult {
    if (!id) {
      return { ok: true, statusCode: 200, records: this.repo.listByTenant(principal.tenantId, 50) }
    }
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const rec = this.repo.findById(principal.tenantId, id)
    if (!rec || rec.deleted_at) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Autonomous agent run not found', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, record: rec, payload: JSON.parse(rec.payload_json) as Record<string, unknown> }
  }

  updateRun(principal: VerifiedPrincipal, id: string, rawBody: unknown, correlationId: string = randomUUID()): F35ServiceResult {
    const parsed = F35UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid agent run update payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }) }
    }
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const current = this.repo.findById(principal.tenantId, id)
    if (!current || current.deleted_at) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Autonomous agent run not found or deleted', retryable: false, correlation_id: correlationId }) }
    }

    const prev = JSON.parse(current.payload_json) as Record<string, unknown>
    const nextTokensUsed = Number(prev.tokens_used ?? 0) + (parsed.data.tokens_used_delta ?? 0)
    if (nextTokensUsed > Number(prev.max_tokens ?? 16_000)) {
      return {
        ok: false,
        statusCode: 429,
        error: createErrorEnvelope({ code: 'TOKEN_BUDGET_EXCEEDED', message: 'Run token budget exhausted', retryable: false, correlation_id: correlationId }),
      }
    }
    const completedSet = new Set<string>(Array.isArray(prev.completed_node_ids) ? (prev.completed_node_ids as string[]) : [])
    for (const cid of parsed.data.completed_node_ids ?? []) completedSet.add(cid)

    const nextPayload: Record<string, unknown> = {
      ...prev,
      tokens_used: nextTokensUsed,
      completed_node_ids: Array.from(completedSet),
      reward_score: parsed.data.reward_score ?? prev.reward_score,
    }
    const nextStatus = parsed.data.status ?? current.status
    const now = new Date().toISOString()
    const nextChecksum = computeAuditChecksum(
      current.audit_checksum,
      `${current.status}->${nextStatus}`,
      canonicalJson({ id, version: current.version + 1, tokens_used: nextTokensUsed, completed: Array.from(completedSet) }),
    )
    const nextTransitions: StateTransition[] = [
      ...current.transitions,
      { from: current.status, to: nextStatus, timestamp: now, previous_checksum: current.audit_checksum, checksum: nextChecksum, reason: 'AGENT_RUN_STEP_RECORDED' },
    ]
    const updated = this.repo.updateOptimistic(principal.tenantId, id, parsed.data.expected_version, {
      status: nextStatus,
      payload_json: JSON.stringify(nextPayload),
      audit_checksum: nextChecksum,
      transitions: nextTransitions,
      updated_at: now,
    })
    if (!updated.ok) {
      return { ok: false, statusCode: 409, error: createErrorEnvelope({ code: 'VERSION_CONFLICT', message: 'Optimistic lock version mismatch', retryable: true, correlation_id: correlationId }) }
    }
        return {
      ok: true,
      statusCode: 200,
      record: updated.record,
      payload: nextPayload,
      event: createCloudEvent({ type: F35_EVENT_TYPE, subject: id, tenantId: principal.tenantId, correlationId, data: { id, version: updated.record.version, tokens_used: nextTokensUsed } }),
    }
  }

  softDelete(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F35ServiceResult {
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Record belongs to another tenant', retryable: false, correlation_id: correlationId }) }
    }
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'Autonomous agent run not found or already deleted', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
