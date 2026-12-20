import { z } from 'zod'

export const F69_CONTRACT = 'internal.core.v1' as const
export const F69_EVENT_TYPE = 'com.aether.r31.immutable_siem_audit_stream_gdpr_dpdp_auto_purge.v1' as const
export const F69_STATE_TABLE = 'tera_rj_siem_gdpr_autopurge_f69' as const

export const F69CreateRequestSchema = z.object({
  transfer_id: z.string().min(2).max(128),
  regime: z.enum(['GDPR', 'DPDP', 'HIPAA', 'SOC2']).default('GDPR'),
  ttl_hours: z.number().int().min(1).max(8760).default(72),
  object_sha256: z.string().regex(/^[a-f0-9]{64}$/i),
  r2_delete_lag_detected: z.boolean().default(false),
  siem_sink: z.string().min(3).max(128).default('r07-worm-siem'),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F69UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  purge_verified: z.boolean().optional(),
  status: z.enum(['PROCESSED', 'COMPLETED', 'DEGRADED_FALLBACK']).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F69CreateRequest = z.infer<typeof F69CreateRequestSchema>
export type F69UpdateRequest = z.infer<typeof F69UpdateRequestSchema>
