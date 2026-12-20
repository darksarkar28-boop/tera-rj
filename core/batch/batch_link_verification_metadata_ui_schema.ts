import { z } from 'zod'

export const F08_SCHEMA_VERSION = 'internal.core.v1' as const

export const F08CreateRequestSchema = z.object({
  schema_version: z.literal('internal.core.v1'),
  links: z.array(z.string().url().max(4096)).min(1).max(100),
  extract_metadata: z.boolean().default(true),
  abi_version: z.enum(['wasm.abi.v1', 'v8.isolate.v1']).default('wasm.abi.v1'),
  cpu_quota_ms: z.number().int().min(5).max(5000).default(200),
  memory_quota_mb: z.number().int().min(16).max(512).default(128),
  simulate_pool_degraded: z.boolean().default(false),
})

export const F08UpdateRequestSchema = z.object({
  expected_version: z.number().int().positive(),
  status: z.enum(['PROCESSED', 'COMPLETED']).optional(),
  recheck_failed_only: z.boolean().default(false),
})

export type F08CreateRequest = z.infer<typeof F08CreateRequestSchema>
export type F08UpdateRequest = z.infer<typeof F08UpdateRequestSchema>
