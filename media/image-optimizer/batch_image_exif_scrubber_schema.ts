import { z } from 'zod'

export const F48_CONTRACT = 'internal.core.v1' as const
export const F48_EVENT_TYPE = 'com.aether.r31.batch_image_avif_webp_svg_optimizer_exif_scrubber.v1' as const
export const F48_STATE_TABLE = 'tera_rj_image_exif_scrub_jobs_f48' as const

export const F48FormatSchema = z.enum(['avif', 'webp', 'png', 'jpeg', 'svg', 'raw'])

export const F48CreateRequestSchema = z.object({
  filename: z.string().min(1).max(255),
  source_format: F48FormatSchema,
  target_format: z.enum(['avif', 'webp', 'png', 'jpeg', 'svg']),
  input_bytes: z.number().int().positive(),
  exif_fields_detected: z.array(z.string().min(1).max(64)).max(200).default([]),
  strip_gps: z.boolean().default(true),
  strip_iptc: z.boolean().default(true),
  scrub_latency_ms: z.number().min(0).default(48),
  raw_memory_cap_mb: z.number().int().min(64).max(2048).default(512),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F48UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  quality: z.number().int().min(1).max(100).optional(),
  strip_gps: z.boolean().optional(),
  strip_iptc: z.boolean().optional(),
  status: z.enum(['PROCESSED', 'COMPLETED', 'DEGRADED_FALLBACK']).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F48CreateRequest = z.infer<typeof F48CreateRequestSchema>
export type F48UpdateRequest = z.infer<typeof F48UpdateRequestSchema>
