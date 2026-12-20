import { z } from 'zod'

export const F03_STATE_TABLE = 'tera_rj_core_f03_state_f03' as const
export const F03_EVENT_TYPE = 'com.aether.r31.edge_media_transcoding_subtitle_mux.v1' as const

export const F03SubtitleTrackSchema = z.object({
  lang: z.string().min(2).max(12),
  format: z.enum(['webvtt', 'srt', 'ass']),
  track_url: z.string().url().max(4096),
})

export const F03CreateRequestSchema = z.object({
  schema_version: z.literal('internal.core.v1'),
  media_url: z.string().url().max(4096),
  target_codec: z.enum(['h264', 'hevc', 'av1', 'vp9']).default('h264'),
  subtitles: z.array(F03SubtitleTrackSchema).max(16).default([]),
  lamport_clock: z.number().int().min(0).default(1),
  vector_clock: z.record(z.string(), z.number().int().min(0)).default({}),
  simulate_pool_degraded: z.boolean().default(false),
})

export const F03DeltaUpdateSchema = z.object({
  expected_version: z.number().int().positive(),
  lamport_clock: z.number().int().positive(),
  vector_clock: z.record(z.string(), z.number().int().min(0)).default({}),
  subtitle_patch: z.array(F03SubtitleTrackSchema).max(16).optional(),
  compact_snapshot: z.boolean().default(false),
})

export type F03SubtitleTrack = z.infer<typeof F03SubtitleTrackSchema>
export type F03CreateRequest = z.infer<typeof F03CreateRequestSchema>
export type F03DeltaUpdate = z.infer<typeof F03DeltaUpdateSchema>
