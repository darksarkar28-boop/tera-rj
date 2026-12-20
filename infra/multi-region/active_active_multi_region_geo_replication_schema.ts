import { z } from 'zod'

export const F36_CONTRACT = 'internal.core.v1' as const
export const F36_EVENT_TYPE = 'com.aether.r31.active_active_multi_region_geo_replication.v1' as const
export const F36_STATE_TABLE = 'tera_rj_regional_shard_directory_f36' as const

export const F36CreateRequestSchema = z.object({
  home_region: z.string().min(2).max(64),
  replica_regions: z.array(z.string().min(2).max(64)).min(1).max(12),
  quorum_size: z.number().int().min(1),
  replication_mode: z.enum(['active-active', 'active-passive']),
  edge_ttfb_ms: z.number().min(0).default(42),
  simulate_region_outage: z.boolean().optional().default(false),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F36UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  replica_regions: z.array(z.string().min(2).max(64)).min(1).max(12).optional(),
  quorum_size: z.number().int().min(1).optional(),
  replication_mode: z.enum(['active-active', 'active-passive']).optional(),
  edge_ttfb_ms: z.number().min(0).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F36CreateRequest = z.infer<typeof F36CreateRequestSchema>
export type F36UpdateRequest = z.infer<typeof F36UpdateRequestSchema>
