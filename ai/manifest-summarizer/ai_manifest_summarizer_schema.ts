import { z } from 'zod'

export const F73_CONTRACT = 'internal.core.v1' as const
export const F73_EVENT_TYPE = 'com.aether.r31.ai_smart_package_summarizer_manifest_generator.v1' as const
export const F73_STATE_TABLE = 'tera_rj_ai_manifest_summarizer_f73' as const

export const F73CreateRequestSchema = z.object({
  package_id: z.string().min(2).max(128),
  filenames: z.array(z.string().min(1)).min(1).max(500),
  e2ee_enabled: z.boolean().default(false),
  opt_in_ai_summary: z.boolean().default(true),
  summary_latency_ms: z.number().min(0).default(850),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F73UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  summary_note: z.string().max(500).optional(),
  status: z.enum(['PROCESSED', 'COMPLETED', 'DEGRADED_FALLBACK']).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F73CreateRequest = z.infer<typeof F73CreateRequestSchema>
export type F73UpdateRequest = z.infer<typeof F73UpdateRequestSchema>
