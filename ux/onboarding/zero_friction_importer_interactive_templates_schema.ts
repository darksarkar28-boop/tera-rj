import { z } from 'zod'

export const F19_STATE_TABLE = 'tera_rj_onboarding_progress_f19' as const
export const F19_EVENT_TYPE = 'com.aether.r31.zero_friction_importer_interactive_templates.v1' as const
export const F19_CONTRACT = 'internal.core.v1' as const

export const F19OnboardingStageSchema = z.enum(['INIT', 'IMPORT_VALIDATED', 'TEMPLATE_BOUND', 'ACTIVATED'])

export const F19ImportItemSchema = z.object({
  label: z.string().min(1).max(128),
  value: z.string().min(1).max(2048),
})

export const F19CreateRequestSchema = z.object({
  schema_version: z.literal('internal.core.v1'),
  source_format: z.enum(['csv', 'json', 'opml', 'url_batch']),
  template_id: z.string().min(1).max(64),
  items: z.array(F19ImportItemSchema).min(1).max(200),
  onboarding_stage: F19OnboardingStageSchema.default('IMPORT_VALIDATED'),
  simulate_pool_degraded: z.boolean().default(false),
})

export const F19UpdateRequestSchema = z.object({
  expected_version: z.number().int().positive(),
  onboarding_stage: z.enum(['IMPORT_VALIDATED', 'TEMPLATE_BOUND', 'ACTIVATED']).optional(),
  template_id: z.string().min(1).max(64).optional(),
  status: z.enum(['PROCESSED', 'COMPLETED']).optional(),
})

export type F19OnboardingStage = z.infer<typeof F19OnboardingStageSchema>
export type F19ImportItem = z.infer<typeof F19ImportItemSchema>
export type F19CreateRequest = z.infer<typeof F19CreateRequestSchema>
export type F19UpdateRequest = z.infer<typeof F19UpdateRequestSchema>
