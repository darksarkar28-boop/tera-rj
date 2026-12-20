import { z } from 'zod'

export const F75_CONTRACT = 'internal.core.v1' as const
export const F75_EVENT_TYPE = 'com.aether.r31.automated_egress_cost_optimizer_multi_bucket_tiering.v1' as const
export const F75_STATE_TABLE = 'tera_rj_egress_cost_optimizer_f75' as const

export const F75CreateRequestSchema = z.object({
  region_pin: z.enum(['eu-central', 'us-east', 'ap-south', 'global']).default('eu-central'),
  monthly_egress_gb: z.number().positive().max(1_000_000),
  r2_healthy: z.boolean().default(true),
  failover_provider: z.enum(['s3-b2-failover', 'backblaze-b2', 'aws-s3']).default('s3-b2-failover'),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F75UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  r2_healthy: z.boolean().optional(),
  status: z.enum(['PROCESSED', 'COMPLETED', 'DEGRADED_FALLBACK']).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F75CreateRequest = z.infer<typeof F75CreateRequestSchema>
export type F75UpdateRequest = z.infer<typeof F75UpdateRequestSchema>
