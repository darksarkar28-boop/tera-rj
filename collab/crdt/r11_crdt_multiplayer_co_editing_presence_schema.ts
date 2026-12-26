import { z } from 'zod'

export const F22_STATE_TABLE = 'tera_rj_collab_crdt_snapshots_f22' as const
export const F22_EVENT_TYPE = 'com.aether.r31.r11_crdt_multiplayer_co_editing_presence.v1' as const
export const F22_CONTRACT = 'contracts.collab.yjs.ws.v1' as const

export const F22CreateRequestSchema = z.object({
  schema_version: z.literal('internal.core.v1'),
  document_id: z.string().regex(/^[a-z0-9_-]{3,64}$/),
  state_vector: z.record(z.string().min(1).max(64), z.number().int().min(0)),
  delta_ops: z.array(z.object({
    client_id: z.string().min(1).max(64),
    clock: z.number().int().min(1),
    path: z.string().min(1).max(128),
    value: z.string().max(4096),
  })).min(1).max(200),
  active_editors: z.number().int().min(1).max(250).default(1),
  simulate_pool_degraded: z.boolean().default(false),
})

export const F22UpdateRequestSchema = z.object({
  expected_version: z.number().int().positive(),
  delta_ops: z.array(z.object({
    client_id: z.string().min(1).max(64),
    clock: z.number().int().min(1),
    path: z.string().min(1).max(128),
    value: z.string().max(4096),
  })).min(1).max(200).optional(),
  active_editors: z.number().int().min(0).max(250).optional(),
  status: z.enum(['PROCESSED', 'COMPLETED']).optional(),
})

export type F22CreateRequest = z.infer<typeof F22CreateRequestSchema>
export type F22UpdateRequest = z.infer<typeof F22UpdateRequestSchema>
