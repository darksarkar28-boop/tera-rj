import { z } from 'zod'

export const F55_CONTRACT = 'internal.core.v1' as const
export const F55_EVENT_TYPE = 'com.aether.r31.r13_desktop_companion_one_click_deep_link_handoff.v1' as const
export const F55_STATE_TABLE = 'tera_rj_r13_deeplink_handoff_f55' as const

export const F55CreateRequestSchema = z.object({
  bundle_name: z.string().min(1).max(255),
  file_count: z.number().int().min(1).max(100000),
  total_bytes: z.number().int().positive(),
  r13_installed: z.boolean().default(true),
  token_ttl_seconds: z.number().int().min(30).max(600).default(120),
  handoff_latency_ms: z.number().min(0).default(240),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F55UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  r13_installed: z.boolean().optional(),
  status: z.enum(['PROCESSED', 'COMPLETED', 'DEGRADED_FALLBACK']).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F55CreateRequest = z.infer<typeof F55CreateRequestSchema>
export type F55UpdateRequest = z.infer<typeof F55UpdateRequestSchema>
