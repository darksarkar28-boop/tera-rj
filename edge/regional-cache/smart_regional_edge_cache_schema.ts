import { z } from 'zod'

export const F54_CONTRACT = 'internal.core.v1' as const
export const F54_EVENT_TYPE = 'com.aether.r31.smart_regional_edge_caching_multi_cdn_prefetch.v1' as const
export const F54_STATE_TABLE = 'tera_rj_regional_edge_cache_f54' as const

export const F54TargetRegionSchema = z.enum(['apac', 'eu', 'us-east', 'us-west', 'latam'])

export const F54CreateRequestSchema = z.object({
  object_key: z.string().min(3).max(255),
  object_version: z.string().min(1).max(64).default('v1'),
  target_regions: z.array(F54TargetRegionSchema).min(1),
  ttl_seconds: z.number().int().min(60).max(2592000).default(3600),
  geo_fenced: z.boolean().default(true),
  estimated_ttfb_ms: z.number().min(1).default(28),
  cache_hit_ratio: z.number().min(0).max(1).default(0.94),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F54UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  object_version: z.string().min(1).max(64).optional(),
  ttl_seconds: z.number().int().min(60).max(2592000).optional(),
  status: z.enum(['PROCESSED', 'COMPLETED', 'DEGRADED_FALLBACK']).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F54TargetRegion = z.infer<typeof F54TargetRegionSchema>
export type F54CreateRequest = z.infer<typeof F54CreateRequestSchema>
export type F54UpdateRequest = z.infer<typeof F54UpdateRequestSchema>
