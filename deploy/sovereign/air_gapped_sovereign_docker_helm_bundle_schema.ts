import { z } from 'zod'

export const F31_STATE_TABLE = 'tera_rj_deployment_release_meta_f31' as const
export const F31_CONTRACT = 'internal.core.v1' as const
export const F31_EVENT_TYPE = 'com.aether.r31.air_gapped_sovereign_docker_helm_bundle.v1' as const

export const F31CreateRequestSchema = z.object({
  release_name: z.string().min(1).max(256),
  helm_chart_version: z.string().min(1).max(64),
  oci_images: z.array(z.string().min(1).max(512)).min(1).max(128),
  air_gapped_mode: z.boolean().default(true),
  gitops_revision: z.string().min(1).max(128),
  cold_boot_target_seconds: z.number().int().min(1).max(3600).default(90),
  simulate_registry_degraded: z.boolean().default(false),
})

export const F31UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  gitops_revision: z.string().min(1).max(128).optional(),
  reconcile_now: z.boolean().optional(),
  status: z.enum(['RECEIVED', 'VALIDATED', 'PROCESSED', 'COMPLETED', 'DEGRADED_FALLBACK', 'FAILED']).optional(),
})

export type F31CreateRequest = z.infer<typeof F31CreateRequestSchema>
export type F31UpdateRequest = z.infer<typeof F31UpdateRequestSchema>
