import { z } from 'zod'

export const F60_CONTRACT = 'internal.core.v1' as const
export const F60_EVENT_TYPE = 'com.aether.r31.real_time_recipient_download_receipts_audit_heatmap.v1' as const
export const F60_STATE_TABLE = 'tera_rj_download_audit_receipts_f60' as const

export const F60CreateRequestSchema = z.object({
  transfer_id: z.string().min(2).max(128),
  recipient_email: z.string().email(),
  http_method: z.enum(['GET', 'HEAD']).default('GET'),
  client_ip: z.string().min(7).max(64),
  user_agent: z.string().min(2).max(256),
  file_sha256: z.string().length(64),
  region_code: z.string().min(2).max(16).default('IN'),
  receipt_latency_ms: z.number().min(0).default(450),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F60UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  notified_r25: z.boolean().optional(),
  status: z.enum(['PROCESSED', 'COMPLETED', 'DEGRADED_FALLBACK']).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F60CreateRequest = z.infer<typeof F60CreateRequestSchema>
export type F60UpdateRequest = z.infer<typeof F60UpdateRequestSchema>
