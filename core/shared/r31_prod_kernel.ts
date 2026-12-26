import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { deriveAes256Key, type ValidatedEnv } from '../../server/utils/env.ts'

export const SCHEMA_VERSION = 'internal.core.v1' as const
export const CANONICAL_OWNER = 'R31' as const

export type PipelineStatus =
  | 'RECEIVED'
  | 'VALIDATED'
  | 'PROCESSED'
  | 'COMPLETED'
  | 'DEGRADED_FALLBACK'
  | 'FAILED'

export interface StateTransition {
  from: PipelineStatus | null
  to: PipelineStatus
  timestamp: string
  previous_checksum: string
  checksum: string
  reason?: string
}

export interface PersistedStateRecord {
  id: string
  tenant_id: string
  idempotency_key: string
  request_hash: string
  status: PipelineStatus
  version: number
  payload_json: string
  audit_checksum: string
  transitions: StateTransition[]
  deleted_at: string | null
  created_at: string
  updated_at: string
}

export interface ErrorEnvelope {
  code: string
  message: string
  retryable: boolean
  degraded_fallback_used: boolean
  correlation_id: string
  details?: Record<string, unknown>
}

export interface CloudEventEnvelope<T = Record<string, unknown>> {
  specversion: '1.0'
  id: string
  source: string
  type: string
  time: string
  datacontenttype: 'application/json'
  subject: string
  tenantid: string
  correlationid: string
  data: T
}

export interface DagNodeInput {
  id: string
  op: string
  depends_on: string[]
  params?: Record<string, unknown>
}

const ALLOWED_TABLES = new Set([
  'tera_rj_core_f01_state_f01',
  'tera_rj_core_f02_state_f02',
  'tera_rj_core_f03_state_f03',
  'tera_rj_core_f04_state_f04',
  'tera_rj_core_f05_state_f05',
  'tera_rj_core_f06_state_f06',
  'tera_rj_core_f07_state_f07',
  'tera_rj_core_f08_state_f08',
  'tera_rj_reliability_incidents_f09',
  'tera_rj_ai_routing_traces_f10',
  'tera_rj_telemetry_slo_windows_f11',
  'tera_rj_mcp_tool_invocations_f12',
  'tera_rj_cloudevents_outbox_f13',
  'tera_rj_search_sync_checkpoints_f14',
  'tera_rj_ci_quality_snapshots_f15',
  'tera_rj_api_key_grants_f16',
  'tera_rj_storage_partition_catalog_f17',
  'tera_rj_security_audit_ledger_f18',
  'tera_rj_onboarding_progress_f19',
  'tera_rj_billing_entitlements_f20',
  'tera_rj_perf_benchmark_runs_f21',
  'tera_rj_collab_crdt_snapshots_f22',
  'tera_rj_report_schedules_f23',
  'tera_rj_document_export_jobs_f24',
  'tera_rj_experiment_assignments_f25',
  'tera_rj_comms_delivery_log_f26',
  'tera_rj_enterprise_scim_sync_f27',
  'tera_rj_graph_sync_entities_f28',
  'tera_rj_audio_media_sessions_f29',
  'tera_rj_ocr_extraction_jobs_f30',
  'tera_rj_deployment_release_meta_f31',
  'tera_rj_installed_extensions_f32',
  'tera_rj_i18n_override_bundles_f33',
  'tera_rj_mobile_sync_cursors_f34',
  'tera_rj_autonomous_agent_runs_f35',
  'tera_rj_regional_shard_directory_f36',
  'tera_rj_ecosystem_federation_links_f37',
  'tera_rj_web_workspace_sessions_f38',
  'tera_rj_desktop_sync_state_f39',
  'tera_rj_platform_integration_bindings_f40',
  'tera_rj_e2ee_transfers_f41',
  'tera_rj_webrtc_overflow_relays_f42',
  'tera_rj_tus_v2_uploads_f43',
  'tera_rj_ephemeral_burn_policies_f44',
  'tera_rj_byo_buckets_f45',
  'tera_rj_wasm_transcode_jobs_f46',
  'tera_rj_remote_archive_peeks_f47',
  'tera_rj_image_exif_scrub_jobs_f48',
  'tera_rj_cloud_burst_conversions_f49',
  'tera_rj_subtitle_stem_jobs_f50',
  'tera_rj_oauth_drive_accel_f51',
  'tera_rj_multicloud_s2s_copy_f52',
  'tera_rj_signed_ephemeral_links_f53',
  'tera_rj_regional_edge_cache_f54',
  'tera_rj_r13_deeplink_handoff_f55',
  'tera_rj_branded_portals_f56',
  'tera_rj_embedded_upload_widgets_f57',
  'tera_rj_frame_review_comments_f58',
  'tera_rj_pay_to_download_gates_f59',
  'tera_rj_download_audit_receipts_f60',
  'tera_rj_hls_cmaf_proxy_f61',
  'tera_rj_forensic_watermark_f62',
  'tera_rj_archive_gallery_viewer_f63',
  'tera_rj_privacy_link_unfurler_f64',
  'tera_rj_dmca_safeharbor_ledger_f65',
  'tera_rj_malware_hash_guard_f66',
  'tera_rj_drm_tos_blocker_f67',
  'tera_rj_enterprise_sso_policy_f68',
  'tera_rj_siem_gdpr_autopurge_f69',
  'tera_rj_edge_transfer_api_f70',
  'tera_rj_mcp_file_utility_f71',
  'tera_rj_r03_event_triggers_f72',
  'tera_rj_ai_manifest_summarizer_f73',
  'tera_rj_sovereign_selfhost_kit_f74',
  'tera_rj_egress_cost_optimizer_f75',
  'tera_rj_pwa_offline_suite_f76',
  'tera_rj_r43_r01_handoff_f77',
  'tera_rj_airgapped_lan_drop_f78',
  'tera_rj_open_weight_model_registry_f79',
  'tera_rj_autonomous_nl_execution_f80',
])

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`
}

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex')
}

export function hmacSha256Hex(input: string, secret: string): string {
  return createHmac('sha256', secret).update(input, 'utf8').digest('hex')
}

export function encryptAes256Gcm(plaintext: string, env: ValidatedEnv): string {
  const key = deriveAes256Key(env)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`
}

export function decryptAes256Gcm(ciphertext: string, env: ValidatedEnv): string {
  const [ivB64, tagB64, dataB64] = ciphertext.split('.')
  if (!ivB64 || !tagB64 || !dataB64) throw new Error('Malformed AES-256-GCM payload')
  const key = deriveAes256Key(env)
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64url'))
  decipher.setAuthTag(Buffer.from(tagB64, 'base64url'))
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataB64, 'base64url')),
    decipher.final(),
  ])
  return decrypted.toString('utf8')
}

export function computeAuditChecksum(prevChecksum: string, transition: string, payloadJson: string): string {
  return sha256Hex(`${prevChecksum}|${transition}|${payloadJson}`)
}

export function createErrorEnvelope(input: {
  code: string
  message: string
  retryable: boolean
  degraded_fallback_used?: boolean
  correlation_id?: string
  details?: Record<string, unknown>
}): ErrorEnvelope {
  return {
    code: input.code,
    message: input.message,
    retryable: input.retryable,
    degraded_fallback_used: input.degraded_fallback_used ?? false,
    correlation_id: input.correlation_id || randomUUID(),
    ...(input.details ? { details: input.details } : {}),
  }
}

export function createCloudEvent<T>(input: {
  type: string
  subject: string
  tenantId: string
  correlationId: string
  data: T
  source?: string
}): CloudEventEnvelope<T> {
  return {
    specversion: '1.0',
    id: randomUUID(),
    source: input.source ?? '/tera-rj/core/r31',
    type: input.type,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    subject: input.subject,
    tenantid: input.tenantId,
    correlationid: input.correlationId,
    data: input.data,
  }
}

export function compileBoundedDag(
  nodes: DagNodeInput[],
  maxNodes = 32,
  maxDepth = 8,
): { ok: true; order: string[]; depth: number } | { ok: false; message: string } {
  if (nodes.length === 0) return { ok: false, message: 'DAG must contain at least one node' }
  if (nodes.length > maxNodes) return { ok: false, message: `DAG exceeds max nodes (${maxNodes})` }

  const byId = new Map<string, DagNodeInput>()
  for (const node of nodes) {
    if (!node.id.trim()) return { ok: false, message: 'DAG node id cannot be empty' }
    if (byId.has(node.id)) return { ok: false, message: `Duplicate DAG node id: ${node.id}` }
    byId.set(node.id, node)
  }

  const inDegree = new Map<string, number>()
  const dependents = new Map<string, string[]>()
  for (const node of nodes) {
    inDegree.set(node.id, 0)
    dependents.set(node.id, [])
  }

  for (const node of nodes) {
    for (const dep of node.depends_on) {
      if (!byId.has(dep)) return { ok: false, message: `Unknown DAG dependency '${dep}' on '${node.id}'` }
      if (dep === node.id) return { ok: false, message: `Self-cycle on DAG node '${node.id}'` }
      inDegree.set(node.id, (inDegree.get(node.id) ?? 0) + 1)
      dependents.get(dep)!.push(node.id)
    }
  }

  const ready = [...inDegree.entries()].filter(([, d]) => d === 0).map(([id]) => id).sort()
  const order: string[] = []
  const depthMap = new Map<string, number>()
  let maxObservedDepth = 1

  while (ready.length > 0) {
    const id = ready.shift()!
    order.push(id)
    const node = byId.get(id)!
    const myDepth = node.depends_on.length === 0
      ? 1
      : Math.max(...node.depends_on.map((d) => (depthMap.get(d) ?? 1) + 1))
    depthMap.set(id, myDepth)
    if (myDepth > maxObservedDepth) maxObservedDepth = myDepth
    if (myDepth > maxDepth) return { ok: false, message: `DAG exceeds max depth (${maxDepth})` }

    for (const next of dependents.get(id) ?? []) {
      const rem = (inDegree.get(next) ?? 1) - 1
      inDegree.set(next, rem)
      if (rem === 0) {
        ready.push(next)
        ready.sort()
      }
    }
  }

  if (order.length !== nodes.length) return { ok: false, message: 'Cyclic dependency detected in DAG' }
  return { ok: true, order, depth: maxObservedDepth }
}

export class SqliteStateRepository {
  private readonly db: DatabaseSync
  private readonly table: string

  constructor(db: DatabaseSync, table: string) {
    if (!ALLOWED_TABLES.has(table)) throw new Error(`Unsupported state table: ${table}`)
    this.db = db
    this.table = table
  }

  private mapRow(row: Record<string, unknown> | undefined): PersistedStateRecord | null {
    if (!row) return null
    return {
      id: String(row.id),
      tenant_id: String(row.tenant_id),
      idempotency_key: String(row.idempotency_key),
      request_hash: String(row.request_hash),
      status: String(row.status) as PipelineStatus,
      version: Number(row.version),
      payload_json: String(row.payload_json),
      audit_checksum: String(row.audit_checksum),
      transitions: JSON.parse(String(row.transitions_json)) as StateTransition[],
      deleted_at: row.deleted_at ? String(row.deleted_at) : null,
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    }
  }

  findById(tenantId: string, id: string, includeDeleted = false): PersistedStateRecord | null {
    const sql = includeDeleted
      ? `SELECT * FROM ${this.table} WHERE tenant_id = ? AND id = ?`
      : `SELECT * FROM ${this.table} WHERE tenant_id = ? AND id = ? AND deleted_at IS NULL`
    return this.mapRow(this.db.prepare(sql).get(tenantId, id) as Record<string, unknown> | undefined)
  }

  findOwnerTenant(id: string): string | null {
    const row = this.db.prepare(`SELECT tenant_id FROM ${this.table} WHERE id = ?`).get(id) as
      | { tenant_id: string }
      | undefined
    return row ? row.tenant_id : null
  }

  findByIdempotencyKey(tenantId: string, idempotencyKey: string): PersistedStateRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM ${this.table} WHERE tenant_id = ? AND idempotency_key = ?`)
      .get(tenantId, idempotencyKey) as Record<string, unknown> | undefined
    return this.mapRow(row)
  }

  listByTenant(tenantId: string, limit = 50): PersistedStateRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM ${this.table} WHERE tenant_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT ?`)
      .all(tenantId, limit) as Record<string, unknown>[]
    return rows.map((r) => this.mapRow(r)!).filter(Boolean)
  }

  insert(record: PersistedStateRecord): void {
    this.db.prepare(`
      INSERT INTO ${this.table} (
        id, tenant_id, idempotency_key, request_hash, status, version,
        payload_json, audit_checksum, transitions_json, deleted_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.id,
      record.tenant_id,
      record.idempotency_key,
      record.request_hash,
      record.status,
      record.version,
      record.payload_json,
      record.audit_checksum,
      JSON.stringify(record.transitions),
      record.deleted_at,
      record.created_at,
      record.updated_at,
    )
  }

  updateOptimistic(
    tenantId: string,
    id: string,
    expectedVersion: number,
    patch: { status: PipelineStatus; payload_json: string; audit_checksum: string; transitions: StateTransition[]; updated_at: string },
  ): { ok: true; record: PersistedStateRecord } | { ok: false; reason: 'NOT_FOUND' | 'VERSION_CONFLICT' | 'DELETED' } {
    const existing = this.findById(tenantId, id, true)
    if (!existing) return { ok: false, reason: 'NOT_FOUND' }
    if (existing.deleted_at) return { ok: false, reason: 'DELETED' }
    if (existing.version !== expectedVersion) return { ok: false, reason: 'VERSION_CONFLICT' }

    const res = this.db.prepare(`
      UPDATE ${this.table}
      SET status = ?, version = version + 1, payload_json = ?, audit_checksum = ?, transitions_json = ?, updated_at = ?
      WHERE tenant_id = ? AND id = ? AND version = ? AND deleted_at IS NULL
    `).run(
      patch.status,
      patch.payload_json,
      patch.audit_checksum,
      JSON.stringify(patch.transitions),
      patch.updated_at,
      tenantId,
      id,
      expectedVersion,
    )
    if (Number(res.changes) === 0) return { ok: false, reason: 'VERSION_CONFLICT' }
    return { ok: true, record: this.findById(tenantId, id)! }
  }

  softDelete(tenantId: string, id: string): boolean {
    const now = new Date().toISOString()
    const res = this.db.prepare(`
      UPDATE ${this.table}
      SET deleted_at = ?, updated_at = ?
      WHERE tenant_id = ? AND id = ? AND deleted_at IS NULL
    `).run(now, now, tenantId, id)
    return Number(res.changes) > 0
  }
}

export class TenantCircuitBreaker {
  private readonly failures = new Map<string, number[]>()
  private readonly openedAt = new Map<string, number>()
  private readonly threshold: number
  private readonly windowMs: number
  private readonly cooldownMs: number

  constructor(threshold = 5, windowMs = 30_000, cooldownMs = 15_000) {
    this.threshold = threshold
    this.windowMs = windowMs
    this.cooldownMs = cooldownMs
  }

  getState(tenantId: string, now = Date.now()): 'CLOSED' | 'OPEN' | 'HALF_OPEN' {
    const opened = this.openedAt.get(tenantId)
    if (opened === undefined) return 'CLOSED'
    if (now - opened >= this.cooldownMs) return 'HALF_OPEN'
    return 'OPEN'
  }

  recordFailure(tenantId: string, now = Date.now()): 'CLOSED' | 'OPEN' {
    const list = (this.failures.get(tenantId) ?? []).filter((ts) => now - ts <= this.windowMs)
    list.push(now)
    this.failures.set(tenantId, list)
    if (list.length >= this.threshold) {
      this.openedAt.set(tenantId, now)
      return 'OPEN'
    }
    return 'CLOSED'
  }

  recordSuccess(tenantId: string): void {
    this.failures.delete(tenantId)
    this.openedAt.delete(tenantId)
  }
}

export class TenantTokenBucketLimiter {
  private readonly buckets = new Map<string, { tokens: number; lastRefill: number }>()
  private readonly capacity: number
  private readonly refillPerSec: number

  constructor(capacity = 60, refillPerSec = 10) {
    this.capacity = capacity
    this.refillPerSec = refillPerSec
  }

  consume(tenantId: string, cost = 1, now = Date.now()): { allowed: boolean; remaining: number } {
    const current = this.buckets.get(tenantId) ?? { tokens: this.capacity, lastRefill: now }
    const elapsedSec = Math.max(0, (now - current.lastRefill) / 1000)
    const refilled = Math.min(this.capacity, current.tokens + elapsedSec * this.refillPerSec)
    if (refilled < cost) {
      this.buckets.set(tenantId, { tokens: refilled, lastRefill: now })
      return { allowed: false, remaining: Math.floor(refilled) }
    }
    const next = refilled - cost
    this.buckets.set(tenantId, { tokens: next, lastRefill: now })
    return { allowed: true, remaining: Math.floor(next) }
  }
}

export class OTelSpanRingBuffer {
  private readonly maxSize: number
  private readonly spans: Array<Record<string, unknown>> = []
  private dropped = 0

  constructor(maxSize = 1000) {
    this.maxSize = maxSize
  }

  emit(span: Record<string, unknown>): void {
    if (this.spans.length >= this.maxSize) {
      this.spans.shift()
      this.dropped += 1
    }
    this.spans.push({ ...span, recorded_at: new Date().toISOString() })
  }

  list(): Array<Record<string, unknown>> {
    return [...this.spans]
  }

  droppedCount(): number {
    return this.dropped
  }
}
