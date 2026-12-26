import { z } from 'zod'

export const F25_STATE_TABLE = 'tera_rj_experiment_assignments_f25' as const
export const F25_EVENT_TYPE = 'com.aether.r31.r16_feature_flags_controlled_rollout_sdk.v1' as const
export const F25_CONTRACT = 'contracts.telemetry.otel.v1' as const

export const F25CreateRequestSchema = z.object({
  schema_version: z.literal('internal.core.v1'),
  flag_key: z.string().regex(/^[a-z0-9_.-]{3,64}$/),
  subject_key: z.string().min(1).max(128),
  rollout_pct: z.number().int().min(0).max(100),
  variants: z.array(z.string().min(1).max(64)).min(2).max(8).default(['control', 'treatment']),
  kill_switch: z.boolean().default(false),
  simulate_pool_degraded: z.boolean().default(false),
})

export const F25UpdateRequestSchema = z.object({
  expected_version: z.number().int().positive(),
  rollout_pct: z.number().int().min(0).max(100).optional(),
  kill_switch: z.boolean().optional(),
  status: z.enum(['PROCESSED', 'COMPLETED']).optional(),
})

export type F25CreateRequest = z.infer<typeof F25CreateRequestSchema>
export type F25UpdateRequest = z.infer<typeof F25UpdateRequestSchema>
