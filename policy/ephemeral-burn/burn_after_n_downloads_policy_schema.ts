import { z } from 'zod'

export const F44_CONTRACT = 'internal.core.v1' as const
export const F44_EVENT_TYPE = 'com.aether.r31.burn_after_n_downloads_time_lock_policy_engine.v1' as const
export const F44_STATE_TABLE = 'tera_rj_ephemeral_burn_policies_f44' as const

export const F44CreateRequestSchema = z.object({
  resource_id: z.string().min(2).max(128),
  max_downloads: z.number().int().min(1).max(10000).default(1),
  downloads_used: z.number().int().min(0).default(0),
  unlock_at: z.string().datetime().optional(),
  expires_at: z.string().datetime(),
  auto_shred_on_burn: z.boolean().default(true),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F44UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  consume_download: z.boolean().default(true),
  max_downloads: z.number().int().min(1).max(10000).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F44CreateRequest = z.infer<typeof F44CreateRequestSchema>
export type F44UpdateRequest = z.infer<typeof F44UpdateRequestSchema>
