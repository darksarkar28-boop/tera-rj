import { z } from 'zod'

export const F26_STATE_TABLE = 'tera_rj_comms_delivery_log_f26' as const
export const F26_CONTRACT = 'contracts.download.rpc.v1' as const
export const F26_EVENT_TYPE = 'com.aether.r31.r25_branded_email_edge_inbound_reply_pipe.v1' as const

export const F26CreateRequestSchema = z.object({
  from_domain: z.string().min(3).max(128),
  to_address: z.string().email(),
  subject: z.string().min(1).max(256),
  body_text: z.string().min(1).max(16384),
  dkim_selector: z.string().min(1).max(64).default('aether1'),
  mta_sts_mode: z.enum(['enforce', 'testing', 'none']).default('enforce'),
  reply_to_thread_id: z.string().min(1).max(128).optional(),
  simulate_relay_degraded: z.boolean().default(false),
})

export const F26UpdateRequestSchema = z.object({
  expected_version: z.number().int().positive(),
  delivery_state: z.enum(['QUEUED', 'DELIVERED', 'BOUNCED', 'REPLIED']).optional(),
  inbound_reply_text: z.string().max(16384).optional(),
  status: z.enum(['PROCESSED', 'COMPLETED']).optional(),
})

export type F26CreateRequest = z.infer<typeof F26CreateRequestSchema>
export type F26UpdateRequest = z.infer<typeof F26UpdateRequestSchema>
