import { z } from 'zod'
import { SCHEMA_VERSION } from '../shared/r31_prod_kernel.ts'

export const F05_ENTITY = 'tera_rj_core_f05_state_f05' as const
export const F05_EVENT_TYPE = 'com.aether.r31.quota_abuse_rate_guarded_public_api.v1' as const

export const F05PolicyRuleNodeSchema = z.object({
  id: z.string().min(1).max(64),
  op: z.enum(['quota_check', 'rate_check', 'signature_verify', 'boundary_enforce']),
  depends_on: z.array(z.string().min(1).max(64)).default([]),
  max_units: z.number().int().positive().max(100000).optional(),
})

export const F05CreateRequestSchema = z.object({
  schema_version: z.literal(SCHEMA_VERSION),
  action: z.string().min(1).max(128),
  units_requested: z.number().int().positive().max(10000),
  tenant_budget_limit: z.number().int().positive().max(1000000).default(1000),
  policy_dag: z.array(F05PolicyRuleNodeSchema).max(32).optional(),
  simulate_pool_degraded: z.boolean().default(false),
})

export const F05UpdateRequestSchema = z.object({
  expected_version: z.number().int().positive(),
  action: z.string().min(1).max(128).optional(),
  tenant_budget_limit: z.number().int().positive().max(1000000).optional(),
})

export const DEFAULT_F05_POLICY_DAG = [
  { id: 'quota_check', op: 'quota_check' as const, depends_on: [] },
  { id: 'rate_check', op: 'rate_check' as const, depends_on: ['quota_check'] },
  { id: 'signature_verify', op: 'signature_verify' as const, depends_on: ['rate_check'] },
  { id: 'boundary_enforce', op: 'boundary_enforce' as const, depends_on: ['signature_verify'] },
]
