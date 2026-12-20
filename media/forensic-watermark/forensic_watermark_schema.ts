import { z } from 'zod'

export const F62_CONTRACT = 'internal.core.v1' as const
export const F62_EVENT_TYPE = 'com.aether.r31.dynamic_forensic_watermarking_streamed_previews.v1' as const
export const F62_STATE_TABLE = 'tera_rj_forensic_watermark_f62' as const

export const F62CreateRequestSchema = z.object({
  asset_id: z.string().min(2).max(128),
  recipient_email: z.string().email(),
  recipient_ip: z.string().min(7).max(64),
  visible_overlay: z.boolean().default(true),
  invisible_fingerprint: z.boolean().default(true),
  edge_cpu_overloaded: z.boolean().default(false),
  overlay_latency_ms: z.number().min(0).default(18),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F62UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  visible_overlay: z.boolean().optional(),
  status: z.enum(['PROCESSED', 'COMPLETED', 'DEGRADED_FALLBACK']).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F62CreateRequest = z.infer<typeof F62CreateRequestSchema>
export type F62UpdateRequest = z.infer<typeof F62UpdateRequestSchema>
