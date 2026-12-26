import { z } from 'zod'

export const F67_CONTRACT = 'internal.core.v1' as const
export const F67_EVENT_TYPE = 'com.aether.r31.strict_anti_abuse_tos_domain_policy_drm_bypass_blocker.v1' as const
export const F67_STATE_TABLE = 'tera_rj_drm_tos_blocker_f67' as const

export const F67CreateRequestSchema = z.object({
  source_domain: z.string().min(3).max(253),
  drm_protected_detected: z.boolean().default(false),
  piracy_signature_detected: z.boolean().default(false),
  verified_domain_allowlisted: z.boolean().default(false),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F67UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  verified_domain_allowlisted: z.boolean().optional(),
  status: z.enum(['PROCESSED', 'COMPLETED', 'DEGRADED_FALLBACK']).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F67CreateRequest = z.infer<typeof F67CreateRequestSchema>
export type F67UpdateRequest = z.infer<typeof F67UpdateRequestSchema>
