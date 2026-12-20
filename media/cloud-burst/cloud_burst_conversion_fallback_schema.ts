import { z } from 'zod'

export const F49_CONTRACT = 'internal.core.v1' as const
export const F49_EVENT_TYPE = 'com.aether.r31.cloud_burst_conversion_fallback_over_2gb_media.v1' as const
export const F49_STATE_TABLE = 'tera_rj_cloud_burst_conversions_f49' as const

export const F49CreateRequestSchema = z.object({
  source_filename: z.string().min(1).max(255),
  source_size_bytes: z.number().int().positive(),
  source_codec: z.enum(['prores', 'dnxhd', 'h264', 'hevc', 'av1', 'raw-video']),
  output_codec: z.enum(['h264', 'hevc', 'av1', 'vp9']).default('h264'),
  duration_minutes: z.number().positive().max(1440),
  auto_delete_minutes: z.number().int().min(5).max(15).default(15),
  sandbox_runtime: z.enum(['firecracker', 'wasm-local']).default('firecracker'),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F49UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  progress_pct: z.number().min(0).max(100).optional(),
  status: z.enum(['PROCESSED', 'COMPLETED', 'DEGRADED_FALLBACK']).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F49CreateRequest = z.infer<typeof F49CreateRequestSchema>
export type F49UpdateRequest = z.infer<typeof F49UpdateRequestSchema>
