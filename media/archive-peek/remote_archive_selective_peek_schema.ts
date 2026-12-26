import { z } from 'zod'

export const F47_STATE_TABLE = 'tera_rj_remote_archive_peeks_f47' as const
export const F47_EVENT_TYPE = 'com.aether.r31.zero_upload_remote_zip_tar_7z_selective_archive_peek.v1' as const
export const F47_CONTRACT_VERSION = 'internal.core.v1' as const

export const F47ArchiveFormatSchema = z.enum(['zip', 'tar', 'tar.gz', '7z'])
export const F47UpdateStatusSchema = z.enum(['PROCESSED', 'COMPLETED', 'DEGRADED_FALLBACK'])

export const F47CreateRequestSchema = z.object({
  archive_url: z.string().url(),
  archive_format: F47ArchiveFormatSchema,
  total_archive_bytes: z.number().int().positive(),
  solid_archive: z.boolean().default(false),
  selected_paths: z.array(z.string().min(1).max(256)).max(500).default([]),
  central_dir_latency_ms: z.number().min(0).default(140),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F47UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  selected_paths: z.array(z.string().min(1).max(256)).max(500).optional(),
  status: F47UpdateStatusSchema.optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F47ArchiveFormat = z.infer<typeof F47ArchiveFormatSchema>
export type F47UpdateStatus = z.infer<typeof F47UpdateStatusSchema>
export type F47CreateRequest = z.infer<typeof F47CreateRequestSchema>
export type F47UpdateRequest = z.infer<typeof F47UpdateRequestSchema>
