import { z } from 'zod'

export const F06_STATE_TABLE = 'tera_rj_core_f06_state_f06' as const
export const F06_EVENT_TYPE = 'com.aether.r31.expiring_encrypted_share_vaults_r08.v1' as const

export const F06VaultItemSchema = z.object({
  item_id: z.string().min(1).max(128),
  title: z.string().min(1).max(256),
  content: z.string().min(1).max(16384),
  tags: z.array(z.string().min(1).max(32)).max(16).default([]),
})

export const F06CreateRequestSchema = z.object({
  schema_version: z.literal('internal.core.v1'),
  vault_name: z.string().min(1).max(128),
  ttl_seconds: z.number().int().min(60).max(2_592_000).default(3600),
  encrypt_items: z.boolean().default(true),
  items: z.array(F06VaultItemSchema).min(1).max(50),
  query: z.string().max(256).optional(),
  simulate_pool_degraded: z.boolean().default(false),
})

export const F06UpdateRequestSchema = z.object({
  expected_version: z.number().int().positive(),
  ttl_seconds: z.number().int().min(60).max(2_592_000).optional(),
  query: z.string().max(256).optional(),
  revoke: z.boolean().default(false),
})

export type F06VaultItem = z.infer<typeof F06VaultItemSchema>
export type F06CreateRequest = z.infer<typeof F06CreateRequestSchema>
export type F06UpdateRequest = z.infer<typeof F06UpdateRequestSchema>
