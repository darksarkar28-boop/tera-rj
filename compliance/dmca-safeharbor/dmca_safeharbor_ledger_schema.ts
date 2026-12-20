import { z } from 'zod'

export const F65_CONTRACT = 'internal.core.v1' as const
export const F65_EVENT_TYPE = 'com.aether.r31.automated_dmca_safe_harbor_notice_takedown_repeat_offender_ledger.v1' as const
export const F65_STATE_TABLE = 'tera_rj_dmca_safeharbor_ledger_f65' as const

export const F65CreateRequestSchema = z.object({
  claimant_name: z.string().min(2).max(160),
  claimant_email: z.string().email(),
  uploader_account_id: z.string().min(2).max(128),
  content_sha256: z.string().regex(/^[a-f0-9]{64}$/i),
  prior_strikes: z.number().int().min(0).max(100).default(0),
  takedown_minutes: z.number().min(0).default(4),
  statute_reference: z.string().min(3).max(64).default('17 USC 512(c)'),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F65UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  fsm_action: z.enum(['execute_takedown', 'file_counter_notice', 'restore_content']),
  reason: z.string().min(3).max(500).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F65CreateRequest = z.infer<typeof F65CreateRequestSchema>
export type F65UpdateRequest = z.infer<typeof F65UpdateRequestSchema>
