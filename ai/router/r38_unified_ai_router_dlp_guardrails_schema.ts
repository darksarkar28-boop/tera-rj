import { z } from 'zod'

export const F10_STATE_TABLE = 'tera_rj_ai_routing_traces_f10' as const
export const F10_EVENT_TYPE = 'com.aether.r31.r38_unified_ai_router_dlp_guardrails.v1' as const
export const F10_CONTRACT = 'contracts.ai.router.openai.v1' as const

export const F10CreateRequestSchema = z.object({
  schema_version: z.literal('internal.core.v1'),
  contract: z.literal(F10_CONTRACT).default(F10_CONTRACT),
  prompt: z.string().min(1).max(32768),
  task_tier: z.enum(['fast', 'balanced', 'reasoning']).default('balanced'),
  max_cost_usd: z.number().positive().max(10).default(0.05),
  max_latency_ms: z.number().int().min(50).max(60000).default(3000),
  dlp_redact: z.boolean().default(true),
  simulate_pool_degraded: z.boolean().default(false),
})

export const F10UpdateRequestSchema = z.object({
  expected_version: z.number().int().positive(),
  task_tier: z.enum(['fast', 'balanced', 'reasoning']).optional(),
  override_model: z.string().min(1).max(128).optional(),
  status: z.enum(['PROCESSED', 'COMPLETED']).optional(),
})

export type F10CreateRequest = z.infer<typeof F10CreateRequestSchema>
export type F10UpdateRequest = z.infer<typeof F10UpdateRequestSchema>
