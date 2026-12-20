import { z } from 'zod'

export const F70_CONTRACT = 'internal.core.v1' as const
export const F70_EVENT_TYPE = 'com.aether.r31.high_throughput_rust_edge_transfer_utility_rest_api.v1' as const
export const F70_STATE_TABLE = 'tera_rj_edge_transfer_api_f70' as const

export const F70CreateRequestSchema = z.object({
  api_key_scope: z.enum(['transfer:write', 'transfer:read', 'utility:presign']).default('transfer:write'),
  object_key: z.string().min(3).max(255),
  requested_egress_gb: z.number().positive().max(10000),
  used_egress_gb: z.number().min(0).default(0),
  egress_cap_gb: z.number().positive().default(1000),
  presign_latency_ms: z.number().min(0).default(11),
  webhook_url: z.string().url().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F70UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  egress_cap_gb: z.number().positive().optional(),
  status: z.enum(['PROCESSED', 'COMPLETED', 'DEGRADED_FALLBACK']).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F70CreateRequest = z.infer<typeof F70CreateRequestSchema>
export type F70UpdateRequest = z.infer<typeof F70UpdateRequestSchema>
