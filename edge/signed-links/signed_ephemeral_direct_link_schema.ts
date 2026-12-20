import { z } from 'zod'

export const F53_CONTRACT = 'internal.core.v1' as const
export const F53_EVENT_TYPE = 'com.aether.r31.signed_ephemeral_direct_link_generator_bandwidth_cap.v1' as const
export const F53_STATE_TABLE = 'tera_rj_signed_ephemeral_links_f53' as const

export const F53CreateRequestSchema = z.object({
  object_key: z.string().min(3).max(255),
  bound_ip_cidr: z.string().min(7).max(64).default('0.0.0.0/0'),
  allowed_country_codes: z.array(z.string().length(2)).max(50).default(['US', 'IN', 'DE']),
  ttl_seconds: z.number().int().min(30).max(604800).default(3600),
  bandwidth_cap_bytes: z.number().int().positive(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F53UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  consume_bytes: z.number().int().min(0).default(0),
  revoke: z.boolean().default(false),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F53CreateRequest = z.infer<typeof F53CreateRequestSchema>
export type F53UpdateRequest = z.infer<typeof F53UpdateRequestSchema>
