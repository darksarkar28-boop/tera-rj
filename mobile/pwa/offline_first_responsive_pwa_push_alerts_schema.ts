import { z } from 'zod'

export const F34_STATE_TABLE = 'tera_rj_mobile_sync_cursors_f34' as const
export const F34_CONTRACT = 'internal.core.v1' as const
export const F34_EVENT_TYPE = 'com.aether.r31.offline_first_responsive_pwa_push_alerts.v1' as const

export const F34MutationSchema = z.object({
  client_op_id: z.string().min(1),
  entity_type: z.string().min(1),
  op: z.enum(['upsert', 'delete']),
  lamport_ts: z.number().int().min(1),
})

export const F34CreateRequestSchema = z.object({
  device_id: z.string().min(1),
  storage_engine: z.enum(['indexeddb', 'opfs']).default('opfs'),
  last_sync_cursor: z.number().int().min(0).default(0),
  pending_mutations: z.array(F34MutationSchema).default([]),
  push_subscription_endpoint: z.string().url().optional(),
  lighthouse_pwa_score: z.number().min(0).max(100).default(97),
  simulate_push_degraded: z.boolean().default(false),
})

export const F34UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  ack_cursor: z.number().int().min(0).optional(),
  append_mutations: z.array(F34MutationSchema).optional(),
  status: z.enum(['RECEIVED', 'VALIDATED', 'PROCESSED', 'COMPLETED', 'DEGRADED_FALLBACK', 'FAILED']).optional(),
})

export type F34Mutation = z.infer<typeof F34MutationSchema>
export type F34CreateRequest = z.infer<typeof F34CreateRequestSchema>
export type F34UpdateRequest = z.infer<typeof F34UpdateRequestSchema>
