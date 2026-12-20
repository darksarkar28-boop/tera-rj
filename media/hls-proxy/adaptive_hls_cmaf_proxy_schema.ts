import { z } from 'zod'

export const F61_CONTRACT = 'internal.core.v1' as const
export const F61_EVENT_TYPE = 'com.aether.r31.adaptive_edge_hls_cmaf_instant_play_streaming_proxy.v1' as const
export const F61_STATE_TABLE = 'tera_rj_hls_cmaf_proxy_f61' as const

export const F61CreateRequestSchema = z.object({
  object_key: z.string().min(3).max(255),
  size_bytes: z.number().int().positive(),
  faststart_moov: z.boolean().default(true),
  segment_duration_sec: z.number().min(1).max(10).default(4),
  ttff_ms: z.number().min(0).default(780),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F61UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  segment_duration_sec: z.number().min(1).max(10).optional(),
  status: z.enum(['PROCESSED', 'COMPLETED', 'DEGRADED_FALLBACK']).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F61CreateRequest = z.infer<typeof F61CreateRequestSchema>
export type F61UpdateRequest = z.infer<typeof F61UpdateRequestSchema>
