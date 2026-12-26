import { z } from 'zod'

export const F64_CONTRACT = 'internal.core.v1' as const
export const F64_EVENT_TYPE = 'com.aether.r31.privacy_safe_proxy_link_unfurler_zero_tracker_strip.v1' as const
export const F64_STATE_TABLE = 'tera_rj_privacy_link_unfurler_f64' as const

export const F64CreateRequestSchema = z.object({
  target_url: z.string().url().max(2048),
  strip_referrer: z.boolean().default(true),
  mask_client_ip: z.boolean().default(true),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F64UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  strip_referrer: z.boolean().optional(),
  status: z.enum(['PROCESSED', 'COMPLETED', 'DEGRADED_FALLBACK']).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F64CreateRequest = z.infer<typeof F64CreateRequestSchema>
export type F64UpdateRequest = z.infer<typeof F64UpdateRequestSchema>
