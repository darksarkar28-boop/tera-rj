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
  F12_CONTRACT,
  F12_EVENT_TYPE,
  F12_STATE_TABLE,
  F12CreateRequestSchema,
  F12UpdateRequestSchema,
  type F12ToolParamRule,
} from './typed_mcp_server_tool_schema_contract_schema.ts'

export interface F12ServiceResult {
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

function validateToolArguments(rules: F12ToolParamRule[], args: Record<string, unknown>): string[] {
  const errors: string[] = []
  for (const rule of rules) {
    const val = args[rule.name]
    if (val === undefined || val === null) {
      if (rule.required) errors.push(`Missing required parameter: ${rule.name}`)
      continue
    }
    if (typeof val !== rule.type) {
      errors.push(`Parameter ${rule.name} expected ${rule.type} but got ${typeof val}`)
    }
  }
  return errors
}

export class TypedMcpServerService {
  private readonly repo: SqliteStateRepository
  private readonly breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
  private readonly limiter = new TenantTokenBucketLimiter(100, 20)
  private readonly spans = new OTelSpanRingBuffer(1000)

  constructor(db: DatabaseSync) {
    this.repo = new SqliteStateRepository(db, F12_STATE_TABLE)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string | undefined,
    rawBody: unknown,
    correlationId: string = randomUUID(),
  ): F12ServiceResult {
    const started = performance.now()
    const cleanKey = (idempotencyKey ?? '').trim()
    if (!cleanKey) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'MISSING_IDEMPOTENCY_KEY', message: 'Idempotency-Key header is required', retryable: false, correlation_id: correlationId }) }
    }
    const rl = this.limiter.consume(principal.tenantId)
    if (!rl.allowed) {
      return { ok: false, statusCode: 429, error: createErrorEnvelope({ code: 'RATE_LIMITED', message: 'Tenant rate limit exceeded', retryable: true, correlation_id: correlationId }) }
    }
    const parsed = F12CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid MCP tool invocation payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }) }
    }
    const input = parsed.data
    const argErrors = validateToolArguments(input.param_schema, input.arguments)
    if (argErrors.length > 0) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'MCP_SCHEMA_MISMATCH', message: 'Tool arguments failed JSON-Schema validation', retryable: false, correlation_id: correlationId, details: { errors: argErrors } }) }
    }
    if (input.capability_scope.startsWith('admin:') && !principal.roles.includes('admin')) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'CAPABILITY_DENIED', message: `Principal lacks admin capability for ${input.capability_scope}`, retryable: false, correlation_id: correlationId }) }
    }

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
        event: createCloudEvent({ type: F12_EVENT_TYPE, subject: existing.id, tenantId: principal.tenantId, correlationId, data: { id: existing.id, replayed: true } }),
      }
    }

    const degraded = input.simulate_pool_degraded || this.breaker.getState(principal.tenantId) === 'OPEN'
    if (input.simulate_pool_degraded) this.breaker.recordFailure(principal.tenantId)
    else if (!degraded) this.breaker.recordSuccess(principal.tenantId)

    const approvalState = degraded ? 'DENIED_DEGRADED' : input.requires_hitl_approval ? 'PENDING_APPROVAL' : 'AUTO_APPROVED'
    const proxyOverheadMs = Number((performance.now() - started).toFixed(3))
    const payload: Record<string, unknown> = {
      schema_version: SCHEMA_VERSION,
      contract: F12_CONTRACT,
      tool_name: input.tool_name,
      capability_scope: input.capability_scope,
      approval_state: approvalState,
      requires_hitl_approval: input.requires_hitl_approval,
      argument_digest_sha256: sha256Hex(canonicalJson(input.arguments)),
      proxy_overhead_ms: proxyOverheadMs,
      degraded_fallback_used: degraded,
      ...(degraded ? { fallback_code: 'OWN18_PROVIDER_UNAVAILABLE' } : {}),
    }

    const payloadJson = canonicalJson(payload)
    const status = degraded ? 'DEGRADED_FALLBACK' : input.requires_hitl_approval ? 'VALIDATED' : 'PROCESSED'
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
    this.spans.emit({ op: 'f12.mcp.invoke', tenant_id: principal.tenantId, tool: input.tool_name, approval_state: approvalState })
    return {
      ok: true,
      statusCode: 201,
      replayed: false,
      record,
      payload,
      event: createCloudEvent({ type: F12_EVENT_TYPE, subject: record.id, tenantId: principal.tenantId, correlationId, data: { id: record.id, tool: input.tool_name, approval_state: approvalState } }),
    }
  }

  getOrList(principal: VerifiedPrincipal, id?: string): F12ServiceResult {
    if (id) {
      const found = this.repo.findById(principal.tenantId, id, false)
      if (!found) {
        const owner = this.repo.findOwnerTenant(id)
        if (owner && owner !== principal.tenantId) {
          return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Cross-tenant access denied', retryable: false, correlation_id: randomUUID() }) }
        }
        return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'MCP invocation not found', retryable: false, correlation_id: randomUUID() }) }
      }
      return { ok: true, statusCode: 200, record: found, payload: JSON.parse(found.payload_json) as Record<string, unknown> }
    }
    return { ok: true, statusCode: 200, records: this.repo.listByTenant(principal.tenantId, 50) }
  }

  updateOptimistic(principal: VerifiedPrincipal, id: string, rawBody: unknown, correlationId: string = randomUUID()): F12ServiceResult {
    const parsed = F12UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return { ok: false, statusCode: 400, error: createErrorEnvelope({ code: 'VALIDATION_ERROR', message: 'Invalid HITL decision payload', retryable: false, correlation_id: correlationId, details: { issues: parsed.error.issues } }) }
    }
    const existing = this.repo.findById(principal.tenantId, id, false)
    if (!existing) {
      const owner = this.repo.findOwnerTenant(id)
      if (owner && owner !== principal.tenantId) {
        return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Cross-tenant access denied', retryable: false, correlation_id: correlationId }) }
      }
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'MCP invocation not found', retryable: false, correlation_id: correlationId }) }
    }
    const input = parsed.data
    if (existing.version !== input.expected_version) {
      return { ok: false, statusCode: 409, error: createErrorEnvelope({ code: 'VERSION_CONFLICT', message: `Expected version ${input.expected_version} but current is ${existing.version}`, retryable: true, correlation_id: correlationId }) }
    }
    const current = JSON.parse(existing.payload_json) as Record<string, unknown>
    const nextPayload: Record<string, unknown> = {
      ...current,
      approval_state: input.approval_decision,
      reviewed_by: principal.actorId,
      ...(input.reviewer_note ? { reviewer_note: input.reviewer_note } : {}),
    }
    const payloadJson = canonicalJson(nextPayload)
    const now = new Date().toISOString()
    const nextStatus = input.approval_decision === 'APPROVED' ? 'COMPLETED' : 'FAILED'
    const nextChecksum = computeAuditChecksum(existing.audit_checksum, `${existing.status}->${nextStatus}`, payloadJson)
    const updated = this.repo.updateOptimistic(principal.tenantId, id, input.expected_version, {
      status: nextStatus,
      payload_json: payloadJson,
      audit_checksum: nextChecksum,
      transitions: [...existing.transitions, { from: existing.status, to: nextStatus, timestamp: now, previous_checksum: existing.audit_checksum, checksum: nextChecksum, reason: input.approval_decision }],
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
      event: createCloudEvent({ type: F12_EVENT_TYPE, subject: id, tenantId: principal.tenantId, correlationId, data: { id, approval_state: input.approval_decision, version: updated.record.version } }),
    }
  }

  softDelete(principal: VerifiedPrincipal, id: string, correlationId: string = randomUUID()): F12ServiceResult {
    const owner = this.repo.findOwnerTenant(id)
    if (owner && owner !== principal.tenantId) {
      return { ok: false, statusCode: 403, error: createErrorEnvelope({ code: 'TENANT_MISMATCH', message: 'Cross-tenant access denied', retryable: false, correlation_id: correlationId }) }
    }
    const deleted = this.repo.softDelete(principal.tenantId, id)
    if (!deleted) {
      return { ok: false, statusCode: 404, error: createErrorEnvelope({ code: 'NOT_FOUND', message: 'MCP invocation not found', retryable: false, correlation_id: correlationId }) }
    }
    return { ok: true, statusCode: 200, deleted: true }
  }
}
