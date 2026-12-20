import { z } from 'zod'

export const F17_STATE_TABLE = 'tera_rj_storage_partition_catalog_f17' as const
export const F17_EVENT_TYPE = 'com.aether.r31.postgres_object_store_partitioning_backup.v1' as const
export const F17_CONTRACT = 'internal.core.v1' as const

export const F17CreateRequestSchema = z.object({
  schema_version: z.literal('internal.core.v1'),
  table_name: z.string().regex(/^[a-z0-9_]{3,64}$/),
  shard_count: z.number().int().min(2).max(256).default(16),
  time_granularity: z.enum(['daily', 'weekly', 'monthly']).default('monthly'),
  retention_days: z.number().int().min(7).max(3650).default(90),
  object_store_tier: z.enum(['standard', 'infrequent', 'glacier']).default('standard'),
  estimated_rows: z.number().int().min(0).max(500_000_000).default(100_000),
  simulate_pool_degraded: z.boolean().default(false),
})

export const F17UpdateRequestSchema = z.object({
  expected_version: z.number().int().positive(),
  retention_days: z.number().int().min(7).max(3650).optional(),
  object_store_tier: z.enum(['standard', 'infrequent', 'glacier']).optional(),
  trigger_pitr_snapshot: z.boolean().optional(),
  status: z.enum(['PROCESSED', 'COMPLETED']).optional(),
})

export type F17CreateRequest = z.infer<typeof F17CreateRequestSchema>
export type F17UpdateRequest = z.infer<typeof F17UpdateRequestSchema>
