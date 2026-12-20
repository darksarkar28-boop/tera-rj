import { z } from 'zod'

export const F15_STATE_TABLE = 'tera_rj_ci_quality_snapshots_f15' as const
export const F15_EVENT_TYPE = 'com.aether.r31.automated_contract_load_regression_ci_suite.v1' as const

export const F15CreateRequestSchema = z.object({
  schema_version: z.literal('internal.core.v1'),
  suite_name: z.string().min(1).max(128),
  git_sha: z.string().regex(/^[a-f0-9]{7,40}$/),
  openapi_spec_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  baseline_spec_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  idor_probe_count: z.number().int().min(1).max(500).default(25),
  idor_blocked_count: z.number().int().min(0).max(500).default(25),
  runtime_ms: z.number().int().min(1).max(1_800_000).default(4500),
  simulate_pool_degraded: z.boolean().default(false),
})

export const F15UpdateRequestSchema = z.object({
  expected_version: z.number().int().positive(),
  baseline_spec_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  status: z.enum(['PROCESSED', 'COMPLETED']).optional(),
})

export type F15CreateRequest = z.infer<typeof F15CreateRequestSchema>
export type F15UpdateRequest = z.infer<typeof F15UpdateRequestSchema>
