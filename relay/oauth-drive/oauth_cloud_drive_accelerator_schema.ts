import { z } from 'zod'

export const F51_CONTRACT = 'internal.core.v1' as const
export const F51_EVENT_TYPE = 'com.aether.r31.authorized_oauth_cloud_drive_multi_stream_accelerator.v1' as const
export const F51_STATE_TABLE = 'tera_rj_oauth_drive_accel_f51' as const

export const F51CreateRequestSchema = z.object({
  provider: z.enum(['gdrive', 'onedrive', 'dropbox']),
  remote_file_id: z.string().min(3).max(255),
  oauth_token_verified: z.boolean(),
  oauth_refresh_token: z.string().min(12).max(1024),
  stream_concurrency: z.number().int().min(1).max(16).default(8),
  file_size_bytes: z.number().int().positive(),
  r2_edge_cache_enabled: z.boolean().default(true),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F51UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  stream_concurrency: z.number().int().min(1).max(16).optional(),
  r2_edge_cache_enabled: z.boolean().optional(),
  status: z.enum(['PROCESSED', 'COMPLETED', 'DEGRADED_FALLBACK']).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F51CreateRequest = z.infer<typeof F51CreateRequestSchema>
export type F51UpdateRequest = z.infer<typeof F51UpdateRequestSchema>
