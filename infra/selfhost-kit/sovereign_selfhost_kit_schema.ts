import { z } from 'zod'

export const F74_CONTRACT = 'internal.core.v1' as const
export const F74_EVENT_TYPE = 'com.aether.r31.one_click_docker_cf_workers_sovereign_self_host_kit.v1' as const
export const F74_STATE_TABLE = 'tera_rj_sovereign_selfhost_kit_f74' as const

export const F74CreateRequestSchema = z.object({
  deployment_name: z.string().min(2).max(128),
  target_preset: z.enum(['cloudflare-pages', 'docker', 'node-server']).default('cloudflare-pages'),
  r2_bucket_name: z.string().min(3).max(63),
  region: z.string().min(2).max(32).default('auto'),
  deploy_minutes: z.number().min(0).default(3),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F74UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  region: z.string().min(2).max(32).optional(),
  status: z.enum(['PROCESSED', 'COMPLETED', 'DEGRADED_FALLBACK']).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F74CreateRequest = z.infer<typeof F74CreateRequestSchema>
export type F74UpdateRequest = z.infer<typeof F74UpdateRequestSchema>
