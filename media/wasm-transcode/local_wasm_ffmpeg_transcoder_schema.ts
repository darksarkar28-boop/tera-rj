import { z } from 'zod'

export const F46_CONTRACT = 'internal.core.v1' as const
export const F46_EVENT_TYPE = 'com.aether.r31.local_wasm_ffmpeg_video_audio_transcoder_compressor.v1' as const
export const F46_STATE_TABLE = 'tera_rj_wasm_transcode_jobs_f46' as const

export const F46InputCodecSchema = z.enum(['h264', 'hevc', 'vp9', 'av1', 'aac', 'opus', 'flac', 'wav'])
export const F46OutputCodecSchema = z.enum(['h264', 'hevc', 'vp9', 'av1', 'aac', 'opus', 'mp3'])
export const F46UpdateStatusSchema = z.enum(['PROCESSED', 'COMPLETED', 'DEGRADED_FALLBACK'])

export const F46CreateRequestSchema = z.object({
  input_filename: z.string().min(1).max(255),
  input_codec: F46InputCodecSchema,
  output_codec: F46OutputCodecSchema,
  duration_seconds: z.number().positive().max(86400),
  target_bitrate_kbps: z.number().int().min(32).max(50000).default(1800),
  webcodecs_gpu: z.boolean().default(true),
  coop_coep_isolated: z.boolean().default(true),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F46UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  progress_pct: z.number().min(0).max(100).optional(),
  status: F46UpdateStatusSchema.optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F46CreateRequest = z.infer<typeof F46CreateRequestSchema>
export type F46UpdateRequest = z.infer<typeof F46UpdateRequestSchema>
