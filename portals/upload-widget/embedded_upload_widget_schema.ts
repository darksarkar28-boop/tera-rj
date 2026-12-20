import { z } from 'zod'

export const F57_CONTRACT = 'internal.core.v1' as const
export const F57_EVENT_TYPE = 'com.aether.r31.embedded_client_upload_widget_r26_r21_ticket_attach.v1' as const
export const F57_STATE_TABLE = 'tera_rj_embedded_upload_widgets_f57' as const

export const F57CreateRequestSchema = z.object({
  ticket_id: z.string().min(2).max(128),
  ticket_system: z.enum(['r21', 'r26']).default('r26'),
  max_file_bytes: z.number().int().positive().max(5368709120).default(5368709120),
  upload_size_bytes: z.number().int().positive(),
  mime_type: z.string().min(3).max(128),
  allowed_mimes: z.array(z.string()).default(['video/mp4', 'application/zip', 'text/plain', 'application/pdf']),
  embed_bundle_kb: z.number().positive().default(38),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F57UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  attached: z.boolean().optional(),
  status: z.enum(['PROCESSED', 'COMPLETED', 'DEGRADED_FALLBACK']).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F57CreateRequest = z.infer<typeof F57CreateRequestSchema>
export type F57UpdateRequest = z.infer<typeof F57UpdateRequestSchema>
