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
  type PersistedStateRecord,
  type StateTransition,
  type CloudEventEnvelope,
  type ErrorEnvelope,
  type PipelineStatus,
} from '../../core/shared/r31_prod_kernel.ts'
import type { VerifiedPrincipal } from '../../server/utils/authGuard.ts'
import {
  F09CreateRequestSchema,
  F09UpdateRequestSchema,
  F09_EVENT_TYPE,
  F09_TABLE_NAME,
  F09_TUPLES_TABLE,
  F09_OUTBOX_TABLE,
  type F09RecordPayload,
  type F09PermissionCheckResult,
} from './r22_authzed_rebac_tenant_isolation_schema.ts'

export interface F09MutationResult {
  ok: boolean
  statusCode: number
  record?: PersistedStateRecord
  payload?: F09RecordPayload
  event?: CloudEventEnvelope<F09RecordPayload>
  replayed?: boolean
  error?: ErrorEnvelope
}

export interface F09ReadResult {
  ok: boolean
  statusCode: number
  record?: PersistedStateRecord
  records?: PersistedStateRecord[]
  error?: ErrorEnvelope
}

export interface F09DeleteResult {
  ok: boolean
  statusCode: number
  deleted?: boolean
  error?: ErrorEnvelope
}

const EVENT_SOURCE = '/tera-rj/auth/rebac/r22'

export class R22RebacIsolationService {
  private readonly db: DatabaseSync
  private readonly repo: SqliteStateRepository
  private readonly breaker: TenantCircuitBreaker
  private readonly limiter: TenantTokenBucketLimiter
  private readonly spans: OTelSpanRingBuffer

  constructor(db: DatabaseSync) {
    this.db = db
    this.repo = new SqliteStateRepository(db, F09_TABLE_NAME)
    this.breaker = new TenantCircuitBreaker(5, 30_000, 15_000)
    this.limiter = new TenantTokenBucketLimiter(60, 10)
    this.spans = new OTelSpanRingBuffer(1000)
  }

  private buildTransitions(
    steps: Array<{ from: PipelineStatus | null; to: PipelineStatus; reason?: string }>,
    payloadJson: string,
    seedChecksum = 'GENESIS',
  ): { transitions: StateTransition[]; checksum: string } {
    const transitions: StateTransition[] = []
    let prev = seedChecksum
    for (const step of steps) {
      const label = `${step.from ?? 'INIT'}->${step.to}`
      const next = computeAuditChecksum(prev, label, payloadJson)
      transitions.push({
        from: step.from,
        to: step.to,
        timestamp: new Date().toISOString(),
        previous_checksum: prev,
        checksum: next,
        ...(step.reason ? { reason: step.reason } : {}),
      })
      prev = next
    }
    return { transitions, checksum: prev }
  }

  private insertOutboxEvent(
    eventId: string,
    tenantId: string,
    event: CloudEventEnvelope<F09RecordPayload>,
    createdAt: string,
  ): void {
    this.db.prepare(`
      INSERT INTO ${F09_OUTBOX_TABLE} (
        event_id, tenant_id, event_type, payload_json, dispatched_at, created_at
      ) VALUES (?, ?, ?, ?, NULL, ?)
    `).run(eventId, tenantId, F09_EVENT_TYPE, JSON.stringify(event), createdAt)
  }

  createOrReplay(
    principal: VerifiedPrincipal,
    idempotencyKey: string,
    rawBody: unknown,
    correlationId?: string,
  ): F09MutationResult {
    const corrId = correlationId || randomUUID()
    const trimmedKey = idempotencyKey.trim()
    if (!trimmedKey) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'INVALID_IDEMPOTENCY_KEY',
          message: 'Idempotency-Key header is required',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    const rate = this.limiter.consume(principal.tenantId)
    if (!rate.allowed) {
      this.spans.emit({ op: 'f09.create', tenant_id: principal.tenantId, status: 429, correlation_id: corrId })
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

    const parsed = F09CreateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid ReBAC isolation request payload',
          retryable: false,
          correlation_id: corrId,
          details: { issues: parsed.error.issues },
        }),
      }
    }

    const input = parsed.data
    const requestHash = sha256Hex(canonicalJson(input))
    const existing = this.repo.findByIdempotencyKey(principal.tenantId, trimmedKey)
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
      const existingPayload = JSON.parse(existing.payload_json) as F09RecordPayload
      const replayEvent = createCloudEvent({
        type: F09_EVENT_TYPE,
        subject: existing.id,
        tenantId: principal.tenantId,
        correlationId: corrId,
        data: existingPayload,
        source: EVENT_SOURCE,
      })
      this.spans.emit({ op: 'f09.create.replay', tenant_id: principal.tenantId, record_id: existing.id, correlation_id: corrId })
      return {
        ok: true,
        statusCode: 200,
        record: existing,
        payload: existingPayload,
        event: replayEvent,
        replayed: true,
      }
    }

    const now = new Date().toISOString()
    const recordId = randomUUID()
    const outboxEventId = randomUUID()
    const breakerState = this.breaker.getState(principal.tenantId)

    // Deterministic fail-closed degraded fallback path
    if (input.simulate_pool_degraded || breakerState === 'OPEN') {
      const nextBreakerState = input.simulate_pool_degraded
        ? this.breaker.recordFailure(principal.tenantId)
        : breakerState
      const fallbackPayload: F09RecordPayload = {
        schema_version: SCHEMA_VERSION,
        contract: input.contract,
        tuple_id: null,
        outbox_event_id: outboxEventId,
        resource_type: input.resource_type,
        resource_id: input.resource_id,
        relation: input.relation,
        subject_type: input.subject_type,
        subject_id: input.subject_id,
        tenant_id: principal.tenantId,
        actor_id: principal.actorId,
        outbox_dispatched_at: null,
        degraded_fallback_used: true,
        fail_closed_denied: true,
        fallback_code: 'OWN18_PROVIDER_UNAVAILABLE',
      }
      const payloadJson = canonicalJson(fallbackPayload)
      const { transitions, checksum } = this.buildTransitions(
        [
          { from: null, to: 'RECEIVED' },
          { from: 'RECEIVED', to: 'VALIDATED' },
          { from: 'VALIDATED', to: 'DEGRADED_FALLBACK', reason: 'OWN18_PROVIDER_UNAVAILABLE' },
        ],
        payloadJson,
      )
      const record: PersistedStateRecord = {
        id: recordId,
        tenant_id: principal.tenantId,
        idempotency_key: trimmedKey,
        request_hash: requestHash,
        status: 'DEGRADED_FALLBACK',
        version: 1,
        payload_json: payloadJson,
        audit_checksum: checksum,
        transitions,
        deleted_at: null,
        created_at: now,
        updated_at: now,
      }
      this.repo.insert(record)
      const event = createCloudEvent({
        type: F09_EVENT_TYPE,
        subject: recordId,
        tenantId: principal.tenantId,
        correlationId: corrId,
        data: fallbackPayload,
        source: EVENT_SOURCE,
      })
      this.insertOutboxEvent(outboxEventId, principal.tenantId, event, now)
      this.spans.emit({
        op: 'f09.create.degraded',
        tenant_id: principal.tenantId,
        record_id: recordId,
        circuit_state: nextBreakerState,
        correlation_id: corrId,
      })
      return {
        ok: false,
        statusCode: 503,
        record,
        payload: fallbackPayload,
        event,
        replayed: false,
        error: createErrorEnvelope({
          code: 'OWN18_PROVIDER_UNAVAILABLE',
          message: 'Authzed ReBAC pool unavailable; fail-closed deny applied',
          retryable: true,
          degraded_fallback_used: true,
          correlation_id: corrId,
          details: { circuit_state: nextBreakerState, fail_closed_denied: true },
        }),
      }
    }

    // Persist tenant-scoped ReBAC tuple
    const candidateTupleId = randomUUID()
    this.db.prepare(`
      INSERT INTO ${F09_TUPLES_TABLE} (
        tuple_id, tenant_id, resource_type, resource_id, relation, subject_type, subject_id, created_at, deleted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(tenant_id, resource_type, resource_id, relation, subject_type, subject_id)
      DO UPDATE SET deleted_at = NULL, created_at = excluded.created_at
    `).run(
      candidateTupleId,
      principal.tenantId,
      input.resource_type,
      input.resource_id,
      input.relation,
      input.subject_type,
      input.subject_id,
      now,
    )

    const tupleRow = this.db.prepare(`
      SELECT tuple_id FROM ${F09_TUPLES_TABLE}
      WHERE tenant_id = ? AND resource_type = ? AND resource_id = ? AND relation = ? AND subject_type = ? AND subject_id = ?
      LIMIT 1
    `).get(
      principal.tenantId,
      input.resource_type,
      input.resource_id,
      input.relation,
      input.subject_type,
      input.subject_id,
    ) as { tuple_id: string } | undefined

    const resolvedTupleId = tupleRow ? tupleRow.tuple_id : candidateTupleId

    const payload: F09RecordPayload = {
      schema_version: SCHEMA_VERSION,
      contract: input.contract,
      tuple_id: resolvedTupleId,
      outbox_event_id: outboxEventId,
      resource_type: input.resource_type,
      resource_id: input.resource_id,
      relation: input.relation,
      subject_type: input.subject_type,
      subject_id: input.subject_id,
      tenant_id: principal.tenantId,
      actor_id: principal.actorId,
      outbox_dispatched_at: null,
      degraded_fallback_used: false,
      fail_closed_denied: false,
    }
    const payloadJson = canonicalJson(payload)
    const { transitions, checksum } = this.buildTransitions(
      [
        { from: null, to: 'RECEIVED' },
        { from: 'RECEIVED', to: 'VALIDATED' },
        { from: 'VALIDATED', to: 'PROCESSED' },
        { from: 'PROCESSED', to: 'COMPLETED' },
      ],
      payloadJson,
    )

    const record: PersistedStateRecord = {
      id: recordId,
      tenant_id: principal.tenantId,
      idempotency_key: trimmedKey,
      request_hash: requestHash,
      status: 'COMPLETED',
      version: 1,
      payload_json: payloadJson,
      audit_checksum: checksum,
      transitions,
      deleted_at: null,
      created_at: now,
      updated_at: now,
    }
    this.repo.insert(record)

    const event = createCloudEvent({
      type: F09_EVENT_TYPE,
      subject: recordId,
      tenantId: principal.tenantId,
      correlationId: corrId,
      data: payload,
      source: EVENT_SOURCE,
    })
    this.insertOutboxEvent(outboxEventId, principal.tenantId, event, now)
    this.breaker.recordSuccess(principal.tenantId)
    this.spans.emit({ op: 'f09.create', tenant_id: principal.tenantId, record_id: recordId, status: 201, correlation_id: corrId })

    return {
      ok: true,
      statusCode: 201,
      record,
      payload,
      event,
      replayed: false,
    }
  }

  getOrList(principal: VerifiedPrincipal, id?: string): F09ReadResult {
    const rate = this.limiter.consume(principal.tenantId)
    if (!rate.allowed) {
      return {
        ok: false,
        statusCode: 429,
        error: createErrorEnvelope({
          code: 'RATE_LIMITED',
          message: 'Tenant token bucket exhausted',
          retryable: true,
        }),
      }
    }

    if (id) {
      const ownerTenant = this.repo.findOwnerTenant(id)
      if (ownerTenant && ownerTenant !== principal.tenantId) {
        this.spans.emit({ op: 'f09.get.idor_blocked', tenant_id: principal.tenantId, record_id: id })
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
      const record = this.repo.findById(principal.tenantId, id)
      if (!record) {
        return {
          ok: false,
          statusCode: 404,
          error: createErrorEnvelope({
            code: 'NOT_FOUND',
            message: 'ReBAC record not found',
            retryable: false,
          }),
        }
      }
      return { ok: true, statusCode: 200, record }
    }

    const records = this.repo.listByTenant(principal.tenantId)
    return { ok: true, statusCode: 200, records }
  }

  checkPermission(
    principal: VerifiedPrincipal,
    resourceType: string,
    resourceId: string,
    relation: string,
    subjectId: string,
  ): F09PermissionCheckResult {
    if (this.breaker.getState(principal.tenantId) === 'OPEN') {
      this.spans.emit({ op: 'f09.check.degraded_deny', tenant_id: principal.tenantId })
      return { allowed: false, reason: 'OWN18_PROVIDER_UNAVAILABLE' }
    }

    const row = this.db.prepare(`
      SELECT tuple_id FROM ${F09_TUPLES_TABLE}
      WHERE tenant_id = ?
        AND resource_type = ?
        AND resource_id = ?
        AND relation = ?
        AND subject_id = ?
        AND deleted_at IS NULL
      LIMIT 1
    `).get(principal.tenantId, resourceType, resourceId, relation, subjectId) as { tuple_id: string } | undefined

    if (row) {
      this.spans.emit({ op: 'f09.check.allow', tenant_id: principal.tenantId, tuple_id: row.tuple_id })
      return { allowed: true, reason: 'TUPLE_MATCHED' }
    }

    this.spans.emit({ op: 'f09.check.deny', tenant_id: principal.tenantId })
    return { allowed: false, reason: 'NO_TENANT_TUPLE_MATCH' }
  }

  updateOptimistic(
    principal: VerifiedPrincipal,
    id: string,
    rawBody: unknown,
    correlationId?: string,
  ): F09MutationResult {
    const corrId = correlationId || randomUUID()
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

    const parsed = F09UpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        error: createErrorEnvelope({
          code: 'VALIDATION_ERROR',
          message: 'Invalid ReBAC update payload',
          retryable: false,
          correlation_id: corrId,
          details: { issues: parsed.error.issues },
        }),
      }
    }

    const ownerTenant = this.repo.findOwnerTenant(id)
    if (ownerTenant && ownerTenant !== principal.tenantId) {
      this.spans.emit({ op: 'f09.update.idor_blocked', tenant_id: principal.tenantId, record_id: id, correlation_id: corrId })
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

    const existing = this.repo.findById(principal.tenantId, id, true)
    if (!existing) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'ReBAC record not found',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }
    if (existing.deleted_at) {
      return {
        ok: false,
        statusCode: 410,
        error: createErrorEnvelope({
          code: 'RECORD_DELETED',
          message: 'ReBAC record has been soft-deleted',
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
          details: { expected_version: parsed.data.expected_version, current_version: existing.version },
        }),
      }
    }

    const currentPayload = JSON.parse(existing.payload_json) as F09RecordPayload
    const now = new Date().toISOString()
    const nextRelation = parsed.data.relation ?? currentPayload.relation

    if (parsed.data.relation && parsed.data.relation !== currentPayload.relation && currentPayload.tuple_id) {
      this.db.prepare(`
        UPDATE ${F09_TUPLES_TABLE}
        SET relation = ?
        WHERE tenant_id = ? AND tuple_id = ? AND deleted_at IS NULL
      `).run(nextRelation, principal.tenantId, currentPayload.tuple_id)
    }

    let dispatchedAt = currentPayload.outbox_dispatched_at
    if (parsed.data.replay_outbox) {
      this.db.prepare(`
        UPDATE ${F09_OUTBOX_TABLE}
        SET dispatched_at = ?
        WHERE tenant_id = ? AND event_id = ? AND dispatched_at IS NULL
      `).run(now, principal.tenantId, currentPayload.outbox_event_id)
      dispatchedAt = now
    }

    const nextPayload: F09RecordPayload = {
      ...currentPayload,
      relation: nextRelation,
      outbox_dispatched_at: dispatchedAt,
    }
    const nextPayloadJson = canonicalJson(nextPayload)
    const reason = parsed.data.replay_outbox ? 'outbox_replayed' : 'relation_updated'
    const { transitions: appended, checksum } = this.buildTransitions(
      [{ from: existing.status, to: 'COMPLETED', reason }],
      nextPayloadJson,
      existing.audit_checksum,
    )

    const updated = this.repo.updateOptimistic(principal.tenantId, id, parsed.data.expected_version, {
      status: 'COMPLETED',
      payload_json: nextPayloadJson,
      audit_checksum: checksum,
      transitions: [...existing.transitions, ...appended],
      updated_at: now,
    })

    if (!updated.ok) {
      const code = updated.reason === 'VERSION_CONFLICT' ? 'VERSION_CONFLICT' : updated.reason === 'DELETED' ? 'RECORD_DELETED' : 'NOT_FOUND'
      const statusCode = updated.reason === 'VERSION_CONFLICT' ? 409 : updated.reason === 'DELETED' ? 410 : 404
      return {
        ok: false,
        statusCode,
        error: createErrorEnvelope({
          code,
          message: `Optimistic update failed: ${updated.reason}`,
          retryable: updated.reason === 'VERSION_CONFLICT',
          correlation_id: corrId,
        }),
      }
    }

    const event = createCloudEvent({
      type: F09_EVENT_TYPE,
      subject: id,
      tenantId: principal.tenantId,
      correlationId: corrId,
      data: nextPayload,
      source: EVENT_SOURCE,
    })
    this.spans.emit({ op: 'f09.update', tenant_id: principal.tenantId, record_id: id, correlation_id: corrId })

    return {
      ok: true,
      statusCode: 200,
      record: updated.record,
      payload: nextPayload,
      event,
    }
  }

  softDelete(principal: VerifiedPrincipal, id: string, correlationId?: string): F09DeleteResult {
    const corrId = correlationId || randomUUID()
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

    const ownerTenant = this.repo.findOwnerTenant(id)
    if (ownerTenant && ownerTenant !== principal.tenantId) {
      this.spans.emit({ op: 'f09.delete.idor_blocked', tenant_id: principal.tenantId, record_id: id, correlation_id: corrId })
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

    const existing = this.repo.findById(principal.tenantId, id)
    if (!existing) {
      return {
        ok: false,
        statusCode: 404,
        error: createErrorEnvelope({
          code: 'NOT_FOUND',
          message: 'ReBAC record not found',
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
          message: 'ReBAC record already deleted',
          retryable: false,
          correlation_id: corrId,
        }),
      }
    }

    // Cascade soft-delete to ReBAC tuple
    const payload = JSON.parse(existing.payload_json) as F09RecordPayload
    const now = new Date().toISOString()
    if (payload.tuple_id) {
      this.db.prepare(`
        UPDATE ${F09_TUPLES_TABLE}
        SET deleted_at = ?
        WHERE tenant_id = ? AND tuple_id = ? AND deleted_at IS NULL
      `).run(now, principal.tenantId, payload.tuple_id)
    } else {
      this.db.prepare(`
        UPDATE ${F09_TUPLES_TABLE}
        SET deleted_at = ?
        WHERE tenant_id = ?
          AND resource_type = ?
          AND resource_id = ?
          AND relation = ?
          AND subject_type = ?
          AND subject_id = ?
          AND deleted_at IS NULL
      `).run(
        now,
        principal.tenantId,
        payload.resource_type,
        payload.resource_id,
        payload.relation,
        payload.subject_type,
        payload.subject_id,
      )
    }

    this.spans.emit({ op: 'f09.delete', tenant_id: principal.tenantId, record_id: id, correlation_id: corrId })
    return { ok: true, statusCode: 200, deleted: true }
  }

  getSpans(): Array<Record<string, unknown>> {
    return this.spans.list()
  }
}
