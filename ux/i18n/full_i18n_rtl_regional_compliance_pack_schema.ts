import { z } from 'zod'

export const F33_STATE_TABLE = 'tera_rj_i18n_override_bundles_f33' as const
export const F33_CONTRACT = 'internal.core.v1' as const
export const F33_EVENT_TYPE = 'com.aether.r31.full_i18n_rtl_regional_compliance_pack.v1' as const

export const ComplianceFrameworkSchema = z.enum(['GDPR', 'DPDP', 'CCPA', 'LGPD', 'PIPEDA'])

export const F33CreateRequestSchema = z.object({
  locale: z.string().min(2).max(16),
  messages: z.record(z.string(), z.string()),
  compliance_frameworks: z.array(ComplianceFrameworkSchema).default(['GDPR']),
  data_residency_region: z.string().min(1).max(64).default('eu-central-1'),
  simulate_i18n_degraded: z.boolean().default(false),
})

export const F33UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  merge_messages: z.record(z.string(), z.string()).optional(),
  compliance_frameworks: z.array(ComplianceFrameworkSchema).optional(),
  status: z.enum(['RECEIVED', 'VALIDATED', 'PROCESSED', 'COMPLETED', 'DEGRADED_FALLBACK', 'FAILED']).optional(),
})

export type F33CreateRequest = z.infer<typeof F33CreateRequestSchema>
export type F33UpdateRequest = z.infer<typeof F33UpdateRequestSchema>
