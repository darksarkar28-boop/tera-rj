import { z } from 'zod'

export const F68_CONTRACT = 'internal.core.v1' as const
export const F68_EVENT_TYPE = 'com.aether.r31.enterprise_saml_oidc_scim_r22_transfer_policies.v1' as const
export const F68_STATE_TABLE = 'tera_rj_enterprise_sso_policy_f68' as const

export const F68CreateRequestSchema = z.object({
  org_domain: z.string().min(3).max(253),
  auth_protocol: z.enum(['saml2', 'oidc', 'password']),
  sso_only_org_mode: z.boolean().default(true),
  scim_synced: z.boolean().default(true),
  allowed_recipient_domains: z.array(z.string()).min(1),
  recipient_domain: z.string().min(3).max(253),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F68UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  sso_only_org_mode: z.boolean().optional(),
  status: z.enum(['PROCESSED', 'COMPLETED', 'DEGRADED_FALLBACK']).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F68CreateRequest = z.infer<typeof F68CreateRequestSchema>
export type F68UpdateRequest = z.infer<typeof F68UpdateRequestSchema>
