import { z } from 'zod'

export const F58_CONTRACT = 'internal.core.v1' as const
export const F58_EVENT_TYPE = 'com.aether.r31.frame_accurate_video_audio_review_timestamp_comments.v1' as const
export const F58_STATE_TABLE = 'tera_rj_frame_review_comments_f58' as const

export const F58CreateRequestSchema = z.object({
  asset_id: z.string().min(2).max(128),
  fps: z.number().positive().max(240).default(24),
  timestamp_seconds: z.number().min(0),
  comment_text: z.string().min(1).max(2000),
  viewer_id: z.string().min(2).max(128),
  codec_supported: z.boolean().default(true),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F58UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  resolved: z.boolean().optional(),
  comment_text: z.string().min(1).max(2000).optional(),
  status: z.enum(['PROCESSED', 'COMPLETED', 'DEGRADED_FALLBACK']).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F58CreateRequest = z.infer<typeof F58CreateRequestSchema>
export type F58UpdateRequest = z.infer<typeof F58UpdateRequestSchema>
