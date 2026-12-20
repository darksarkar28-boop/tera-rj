import { z } from 'zod'

export const F80_STATE_TABLE = 'tera_rj_autonomous_nl_execution_f80' as const
export const F80_EVENT_TYPE = 'com.tera_rj.r31.f80.autonomous_nl_execution.v1' as const
export const F80_CONTRACT = 'R31-F80' as const

export const F80PlanStepSchema = z.object({
  id: z.string().min(1).max(64),
  op: z.enum([
    'batch_extract_hls_social',
    'run_remove_bg_pipeline',
    'inspect_design_tokens_ai',
    'initiate_pairdrop_p2p',
    'transcode_and_package_zip',
  ]),
  depends_on: z.array(z.string().min(1).max(64)).default([]),
})

export const F80CreateRequestSchema = z.object({
  prompt_intent: z.string().min(4).max(1000),
  batch_items: z.number().int().min(1).max(500).default(10),
  ephemeral_r2_ttl_hours: z.number().int().min(1).max(24).default(6),
  p2p_e2ee_required: z.boolean().default(true),
  hitl_approved: z.boolean().default(true),
  plan_steps: z.array(F80PlanStepSchema).min(1).max(20),
})

export const F80UpdateRequestSchema = z.object({
  id: z.string().min(4),
  expected_version: z.number().int().min(1),
  hitl_approved: z.boolean().optional(),
})
