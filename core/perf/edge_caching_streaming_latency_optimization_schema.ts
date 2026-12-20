import { z } from 'zod'

export const F21_STATE_TABLE = 'tera_rj_perf_benchmark_runs_f21' as const
export const F21_EVENT_TYPE = 'com.aether.r31.edge_caching_streaming_latency_optimization.v1' as const
export const F21_CONTRACT = 'internal.core.v1' as const

export const F21CreateRequestSchema = z.object({
  schema_version: z.literal('internal.core.v1'),
  cache_namespace: z.string().regex(/^[a-z0-9_-]{3,64}$/),
  singleflight_enabled: z.boolean().default(true),
  lru_max_entries: z.number().int().min(64).max(1_000_000).default(4096),
  ttl_seconds: z.number().int().min(5).max(86_400).default(300),
  baseline_p95_ms: z.number().positive().max(30_000),
  optimized_p95_ms: z.number().positive().max(30_000),
  simulate_pool_degraded: z.boolean().default(false),
})

export const F21UpdateRequestSchema = z.object({
  expected_version: z.number().int().positive(),
  optimized_p95_ms: z.number().positive().max(30_000).optional(),
  ttl_seconds: z.number().int().min(5).max(86_400).optional(),
  invalidate_cache_epoch: z.boolean().optional(),
  status: z.enum(['PROCESSED', 'COMPLETED']).optional(),
})

export type F21CreateRequest = z.infer<typeof F21CreateRequestSchema>
export type F21UpdateRequest = z.infer<typeof F21UpdateRequestSchema>
