import { z } from 'zod'

export const F27_STATE_TABLE = 'tera_rj_enterprise_scim_sync_f27' as const
export const F27_CONTRACT = 'contracts.auth.rebac.grpc.v1' as const
export const F27_EVENT_TYPE = 'com.aether.r31.sso_saml_oidc_scim_immutable_audit_log.v1' as const

export const F27CreateRequestSchema = z.object({
  protocol: z.enum(['saml2', 'oidc']).default('oidc'),
  idp_issuer: z.string().url(),
  external_subject: z.string().min(1).max(256),
  scim_groups: z.array(z.string().min(1).max(128)).min(1).max(64),
  role_mapping: z.record(z.string(), z.enum(['admin', 'writer', 'reader'])).default({}),
  assertion_nonce: z.string().min(8).max(128).optional(),
  simulate_idp_degraded: z.boolean().default(false),
})

export const F27UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  add_scim_groups: z.array(z.string().min(1).max(128)).max(32).optional(),
  remove_scim_groups: z.array(z.string().min(1).max(128)).max(32).optional(),
  rotate_assertion_signature: z.boolean().optional(),
  status: z.enum(['RECEIVED', 'VALIDATED', 'PROCESSED', 'COMPLETED', 'DEGRADED_FALLBACK', 'FAILED']).optional(),
})

export type F27CreateRequest = z.infer<typeof F27CreateRequestSchema>
export type F27UpdateRequest = z.infer<typeof F27UpdateRequestSchema>
