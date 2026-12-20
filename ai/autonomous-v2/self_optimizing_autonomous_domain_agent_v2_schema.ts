import { z } from 'zod'

export const F35_STATE_TABLE = 'tera_rj_autonomous_agent_runs_f35' as const
export const F35_CONTRACT = 'internal.core.v1' as const
export const F35_EVENT_TYPE = 'com.aether.r31.self_optimizing_autonomous_domain_agent_v2.v1' as const

export const F35PlanNodeSchema = z.object({
  id: z.string().min(1).max(64),
  action: z.string().min(1).max(128),
  depends_on: z.array(z.string().min(1).max(64)).default([]),
  estimated_tokens: z.number().int().min(1).max(100_000).default(250),
})

export const F35CreateRequestSchema = z.object({
  goal: z.string().min(3).max(2000),
  max_steps: z.number().int().min(1).max(64).default(8),
  max_tokens: z.number().int().min(100).max(200_000).default(16_000),
  plan_nodes: z.array(F35PlanNodeSchema).min(1).max(64),
  simulate_sandbox_degraded: z.boolean().default(false),
})

export const F35UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  completed_node_ids: z.array(z.string().min(1).max(64)).max(64).optional(),
  tokens_used_delta: z.number().int().min(0).max(200_000).optional(),
  reward_score: z.number().min(0).max(1).optional(),
  status: z.enum(['RECEIVED', 'VALIDATED', 'PROCESSED', 'COMPLETED', 'DEGRADED_FALLBACK', 'FAILED']).optional(),
})

export type F35PlanNode = z.infer<typeof F35PlanNodeSchema>
export type F35CreateRequest = z.infer<typeof F35CreateRequestSchema>
export type F35UpdateRequest = z.infer<typeof F35UpdateRequestSchema>
