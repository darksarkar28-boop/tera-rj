import { z } from 'zod'
import { SCHEMA_VERSION } from '../../core/shared/r31_prod_kernel.ts'

export const F09_CONTRACT = 'contracts.auth.rebac.grpc.v1' as const
export const F09_EVENT_TYPE = 'com.aether.r31.r22_authzed_rebac_tenant_isolation.v1' as const
export const F09_TABLE_NAME = 'tera_rj_reliability_incidents_f09' as const
export const F09_TUPLES_TABLE = 'tera_rj_f09_rebac_tuples' as const
export const F09_OUTBOX_TABLE = 'tera_rj_f09_outbox_events' as const

export const F09RelationSchema = z.enum(['owner', 'editor', 'viewer', 'admin', 'member'])
export const F09SubjectTypeSchema = z.enum(['user', 'service', 'group'])

export const F09CreateRequestSchema = z.object({
  schema_version: z.literal(SCHEMA_VERSION),
  contract: z.literal(F09_CONTRACT).default(F09_CONTRACT),
  resource_type: z.string().min(1).max(64),
  resource_id: z.string().min(1).max(128),
  relation: F09RelationSchema,
  subject_type: F09SubjectTypeSchema.default('user'),
  subject_id: z.string().min(1).max(128),
  simulate_pool_degraded: z.boolean().default(false),
})

export const F09UpdateRequestSchema = z.object({
  expected_version: z.number().int().positive(),
  relation: F09RelationSchema.optional(),
  replay_outbox: z.boolean().default(false),
})

export type F09Relation = z.infer<typeof F09RelationSchema>
export type F09SubjectType = z.infer<typeof F09SubjectTypeSchema>
export type F09CreateRequest = z.infer<typeof F09CreateRequestSchema>
export type F09UpdateRequest = z.infer<typeof F09UpdateRequestSchema>

export interface F09RecordPayload {
  schema_version: typeof SCHEMA_VERSION
  contract: typeof F09_CONTRACT
  tuple_id: string | null
  outbox_event_id: string
  resource_type: string
  resource_id: string
  relation: F09Relation
  subject_type: F09SubjectType
  subject_id: string
  tenant_id: string
  actor_id: string
  outbox_dispatched_at: string | null
  degraded_fallback_used: boolean
  fail_closed_denied: boolean
  fallback_code?: string
}

export interface F09PermissionCheckResult {
  allowed: boolean
  reason: string
}
