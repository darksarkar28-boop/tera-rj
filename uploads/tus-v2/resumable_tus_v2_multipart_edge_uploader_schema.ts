import { z } from 'zod'

export const F43_CONTRACT = 'internal.core.v1' as const
export const F43_EVENT_TYPE = 'com.aether.r31.resumable_tus_v2_multipart_edge_uploader.v1' as const
export const F43_STATE_TABLE = 'tera_rj_tus_v2_uploads_f43' as const

export const F43PartSchema = z.object({
  part_number: z.number().int().min(1).max(10000),
  byte_length: z.number().int().positive(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
})

export const F43CreateRequestSchema = z.object({
  upload_length: z.number().int().positive().max(500_000_000_000),
  upload_offset: z.number().int().min(0).default(0),
  filename: z.string().min(1).max(255),
  content_type: z.string().min(3).max(128).default('application/octet-stream'),
  parts: z.array(F43PartSchema).max(1000).default([]),
  orphan_ttl_hours: z.number().int().min(1).max(168).default(24),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F43UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  upload_offset: z.number().int().min(0),
  part: F43PartSchema.optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F43CreateRequest = z.infer<typeof F43CreateRequestSchema>
export type F43UpdateRequest = z.infer<typeof F43UpdateRequestSchema>
