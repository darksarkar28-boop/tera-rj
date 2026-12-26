import { z } from 'zod'

export const F23_STATE_TABLE = 'tera_rj_report_schedules_f23' as const
export const F23_EVENT_TYPE = 'com.aether.r31.r37_embedded_analytics_executive_dashboards.v1' as const
export const F23_CONTRACT = 'contracts.bi.embed.jwt.v1' as const

export const F23CreateRequestSchema = z.object({
  schema_version: z.literal('internal.core.v1'),
  dashboard_id: z.string().regex(/^[a-z0-9_-]{3,64}$/),
  widget_ids: z.array(z.string().min(1).max(64)).min(1).max(32),
  embed_ttl_seconds: z.number().int().min(60).max(3600).default(900),
  schedule_cron: z.string().min(5).max(64).default('0 9 * * 1'),
  row_level_filters: z.record(z.string().min(1).max(64), z.string().max(128)).default({}),
  simulate_pool_degraded: z.boolean().default(false),
})

export const F23UpdateRequestSchema = z.object({
  expected_version: z.number().int().positive(),
  embed_ttl_seconds: z.number().int().min(60).max(3600).optional(),
  schedule_cron: z.string().min(5).max(64).optional(),
  rotate_embed_token: z.boolean().optional(),
  status: z.enum(['PROCESSED', 'COMPLETED']).optional(),
})

export type F23CreateRequest = z.infer<typeof F23CreateRequestSchema>
export type F23UpdateRequest = z.infer<typeof F23UpdateRequestSchema>
