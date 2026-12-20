import { z } from 'zod'

export const F13_TABLE = 'tera_rj_cloudevents_outbox_f13' as const
export const F13_EVENT_TYPE = 'com.aether.r31.r03_cloudevents_durable_workflow_bridge.v1' as const
export const F13_CONTRACT = 'contracts.workflow.cloudevents.v1' as const

export type F13DeliveryState = 'QUEUED' | 'DISPATCHED' | 'DEAD_LETTER'

export const F13CreateRequestSchema = z.object({
  schema_version: z.literal('internal.core.v1'),
  contract: z.literal('contracts.workflow.cloudevents.v1').default('contracts.workflow.cloudevents.v1'),
  workflow_id: z.string().min(1).max(128),
  event_type: z.string().min(3).max(160),
  target_webhook_url: z.string().url().max(2048),
  event_data: z.record(z.string(), z.unknown()).default({}),
  simulate_pool_degraded: z.boolean().default(false),
})

export const F13UpdateRequestSchema = z.object({
  expected_version: z.number().int().positive(),
  delivery_state: z.enum(['QUEUED', 'DISPATCHED', 'DEAD_LETTER']).optional(),
  poll_batch_size: z.number().int().min(1).max(100).optional(),
})

export type F13CreateRequest = z.infer<typeof F13CreateRequestSchema>
export type F13UpdateRequest = z.infer<typeof F13UpdateRequestSchema>
