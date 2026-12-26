import { z } from 'zod'

export const F72_CONTRACT = 'internal.core.v1' as const
export const F72_EVENT_TYPE = 'com.aether.r31.r03_automated_transfer_to_pipeline_event_triggers.v1' as const
export const F72_STATE_TABLE = 'tera_rj_r03_event_triggers_f72' as const

export const F72CreateRequestSchema = z.object({
  pipeline_id: z.string().min(2).max(128),
  transfer_id: z.string().min(2).max(128),
  webhook_target: z.string().url(),
  trigger_latency_ms: z.number().min(0).default(180),
  retry_attempt: z.number().int().min(0).max(10).default(0),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F72UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  delivery_confirmed: z.boolean().optional(),
  status: z.enum(['PROCESSED', 'COMPLETED', 'DEGRADED_FALLBACK']).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F72CreateRequest = z.infer<typeof F72CreateRequestSchema>
export type F72UpdateRequest = z.infer<typeof F72UpdateRequestSchema>
