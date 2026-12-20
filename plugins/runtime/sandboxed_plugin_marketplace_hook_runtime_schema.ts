import { z } from 'zod'

export const F32_STATE_TABLE = 'tera_rj_installed_extensions_f32' as const
export const F32_CONTRACT = 'internal.core.v1' as const
export const F32_EVENT_TYPE = 'com.aether.r31.sandboxed_plugin_marketplace_hook_runtime.v1' as const

export const F32CreateRequestSchema = z.object({
  plugin_id: z.string().min(1).max(128),
  version: z.string().min(1).max(64),
  hook_event: z.enum(['pre_resolve', 'post_resolve', 'pre_export', 'post_export', 'on_audit']).default('post_resolve'),
  requested_capabilities: z.array(z.string().min(1).max(64)).min(1).max(32),
  allowed_capabilities: z.array(z.string().min(1).max(64)).min(1).max(32),
  entrypoint_digest: z.string().min(8).max(128),
  memory_limit_mb: z.number().int().min(16).max(512).default(64),
  simulate_sandbox_degraded: z.boolean().default(false),
})

export const F32UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  enabled: z.boolean().optional(),
  allowed_capabilities: z.array(z.string().min(1).max(64)).max(32).optional(),
  rotate_manifest_signature: z.boolean().optional(),
  status: z.enum(['RECEIVED', 'VALIDATED', 'PROCESSED', 'COMPLETED', 'DEGRADED_FALLBACK', 'FAILED']).optional(),
})

export type F32CreateRequest = z.infer<typeof F32CreateRequestSchema>
export type F32UpdateRequest = z.infer<typeof F32UpdateRequestSchema>
