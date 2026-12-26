import { z } from 'zod'

export const F79_STATE_TABLE = 'tera_rj_open_weight_model_registry_f79' as const
export const F79_EVENT_TYPE = 'com.tera_rj.r31.f79.open_weight_model_registry.v1' as const
export const F79_CONTRACT = 'R31-F79' as const

export const F79CreateRequestSchema = z.object({
  model_id: z.string().min(2).max(128),
  weight_license: z.string().min(2).max(64),
  deployment_combo: z.enum(['budget-cpu-onnx', 'balanced-l4', 'enterprise-a40']).default('balanced-l4'),
  files_processed: z.number().int().min(1).max(10_000_000).default(1000),
  vmaf_score: z.number().min(0).max(100).default(95),
})

export const F79UpdateRequestSchema = z.object({
  id: z.string().min(4),
  expected_version: z.number().int().min(1),
  deployment_combo: z.enum(['budget-cpu-onnx', 'balanced-l4', 'enterprise-a40']).optional(),
  vmaf_score: z.number().min(0).max(100).optional(),
})
