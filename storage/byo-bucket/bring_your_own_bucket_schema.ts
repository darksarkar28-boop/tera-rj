import { z } from 'zod'

export const F45_CONTRACT = 'internal.core.v1' as const
export const F45_EVENT_TYPE = 'com.aether.r31.bring_your_own_bucket_r2_s3_b2_minio.v1' as const
export const F45_STATE_TABLE = 'tera_rj_byo_buckets_f45' as const

export const F45ProviderSchema = z.enum(['r2', 's3', 'b2', 'minio'])

export const F45CreateRequestSchema = z.object({
  provider: F45ProviderSchema,
  bucket_name: z.string().min(3),
  region: z.string().min(2).default('auto'),
  endpoint_url: z.string().url(),
  access_key_id: z.string().min(8),
  secret_access_key: z.string().min(12),
  cors_verified: z.boolean().default(true),
  setup_seconds: z.number().min(0).default(45),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F45UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  cors_verified: z.boolean().optional(),
  region: z.string().min(2).optional(),
  secret_access_key: z.string().min(12).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F45Provider = z.infer<typeof F45ProviderSchema>
export type F45CreateRequest = z.infer<typeof F45CreateRequestSchema>
export type F45UpdateRequest = z.infer<typeof F45UpdateRequestSchema>
