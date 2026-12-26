import { z } from 'zod'

export const F37_CONTRACT = 'internal.core.v1' as const
export const F37_EVENT_TYPE = 'com.aether.r31.cross_org_federated_sharing_data_marketplace.v1' as const
export const F37_STATE_TABLE = 'tera_rj_ecosystem_federation_links_f37' as const

export const F37ListingTierSchema = z.enum(['free', 'partner', 'enterprise'])

export const F37CreateRequestSchema = z.object({
  source_org_id: z.string().min(2),
  target_org_id: z.string().min(2),
  offered_capabilities: z.array(z.string().min(1)).min(1),
  required_capabilities: z.array(z.string().min(1)).min(1),
  federation_grant_secret: z.string().min(8),
  negotiation_latency_ms: z.number().min(0).default(18),
  listing_tier: F37ListingTierSchema.default('partner'),
  simulate_peer_degraded: z.boolean().optional().default(false),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F37UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  offered_capabilities: z.array(z.string().min(1)).min(1).optional(),
  required_capabilities: z.array(z.string().min(1)).min(1).optional(),
  listing_tier: F37ListingTierSchema.optional(),
  negotiation_latency_ms: z.number().min(0).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F37ListingTier = z.infer<typeof F37ListingTierSchema>
export type F37CreateRequest = z.infer<typeof F37CreateRequestSchema>
export type F37UpdateRequest = z.infer<typeof F37UpdateRequestSchema>
