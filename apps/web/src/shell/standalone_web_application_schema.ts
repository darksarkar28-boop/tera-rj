import { z } from 'zod'

export const F38_CONTRACT = 'contracts.ui.webshell.npm.v1' as const
export const F38_EVENT_TYPE = 'com.aether.r31.standalone_web_application.v1' as const
export const F38_STATE_TABLE = 'tera_rj_web_workspace_sessions_f38' as const

export const F38WorkspaceRouteSchema = z.enum([
  '/player',
  '/downloader',
  '/pairdrop',
  '/remove-bg',
  '/slop-spector',
  '/skillspector',
])

export const F38CreateRequestSchema = z.object({
  user_id: z.string().min(2).max(128),
  workspace_route: F38WorkspaceRouteSchema.default('/player'),
  onboarding_steps_completed: z.array(z.string().min(1).max(64)).max(20).default([]),
  command_palette_shortcuts: z.array(z.string().min(1).max(64)).max(32).default(['Cmd+K']),
  wcag_high_contrast: z.boolean().default(false),
  sibling_services_offline: z.boolean().default(false),
  lcp_ms: z.number().min(0).default(780),
  cls: z.number().min(0).default(0.02),
  inp_ms: z.number().min(0).default(48),
  plan_tier: z.enum(['free', 'pro', 'team', 'enterprise']).default('pro'),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F38UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  workspace_route: F38WorkspaceRouteSchema.optional(),
  onboarding_steps_completed: z.array(z.string().min(1).max(64)).max(20).optional(),
  command_palette_shortcuts: z.array(z.string().min(1).max(64)).max(32).optional(),
  wcag_high_contrast: z.boolean().optional(),
  sibling_services_offline: z.boolean().optional(),
  lcp_ms: z.number().min(0).optional(),
  cls: z.number().min(0).optional(),
  inp_ms: z.number().min(0).optional(),
  plan_tier: z.enum(['free', 'pro', 'team', 'enterprise']).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F38CreateRequest = z.infer<typeof F38CreateRequestSchema>
export type F38UpdateRequest = z.infer<typeof F38UpdateRequestSchema>
