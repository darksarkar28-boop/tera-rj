import { z } from 'zod'

export const F63_CONTRACT = 'internal.core.v1' as const
export const F63_EVENT_TYPE = 'com.aether.r31.live_archive_to_gallery_instant_browser_media_viewer.v1' as const
export const F63_STATE_TABLE = 'tera_rj_archive_gallery_viewer_f63' as const

export const F63CreateRequestSchema = z.object({
  archive_key: z.string().min(3).max(255),
  photo_count: z.number().int().min(1).max(50000),
  contains_raw_files: z.boolean().default(false),
  target_fps: z.number().min(15).max(120).default(60),
  e2ee_thumbnails: z.boolean().default(true),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F63UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  selected_indices: z.array(z.number().int().min(0)).optional(),
  status: z.enum(['PROCESSED', 'COMPLETED', 'DEGRADED_FALLBACK']).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F63CreateRequest = z.infer<typeof F63CreateRequestSchema>
export type F63UpdateRequest = z.infer<typeof F63UpdateRequestSchema>
