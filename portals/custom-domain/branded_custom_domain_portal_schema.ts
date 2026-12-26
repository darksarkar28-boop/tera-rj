import { z } from 'zod'

export const F56_CONTRACT = 'internal.core.v1' as const
export const F56_EVENT_TYPE = 'com.aether.r31.branded_custom_domain_send_receive_drop_off_portals.v1' as const
export const F56_STATE_TABLE = 'tera_rj_branded_portals_f56' as const

export const F56CreateRequestSchema = z.object({
  custom_domain: z.string().min(4).max(253),
  brand_name: z.string().min(2).max(120),
  theme_id: z.string().min(1).max(64).default('r05-minimal'),
  dns_verified: z.boolean(),
  kyc_verified: z.boolean(),
  auto_ssl_enabled: z.boolean().default(true),
  branded_email_from: z.string().email(),
  provisioning_seconds: z.number().min(0).default(28),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F56UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  theme_id: z.string().min(1).max(64).optional(),
  auto_ssl_enabled: z.boolean().optional(),
  status: z.enum(['PROCESSED', 'COMPLETED', 'DEGRADED_FALLBACK']).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F56CreateRequest = z.infer<typeof F56CreateRequestSchema>
export type F56UpdateRequest = z.infer<typeof F56UpdateRequestSchema>
