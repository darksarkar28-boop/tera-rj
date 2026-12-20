import { z } from 'zod'

export const F12_STATE_TABLE = 'tera_rj_mcp_tool_invocations_f12' as const
export const F12_EVENT_TYPE = 'com.aether.r31.typed_mcp_server_tool_schema_contract.v1' as const
export const F12_CONTRACT = 'contracts.mcp.gateway.v1' as const

export const F12ToolParamRuleSchema = z.object({
  name: z.string().min(1).max(64),
  type: z.enum(['string', 'number', 'boolean']),
  required: z.boolean().default(true),
})

export const F12CreateRequestSchema = z.object({
  schema_version: z.literal('internal.core.v1'),
  contract: z.literal(F12_CONTRACT).default(F12_CONTRACT),
  tool_name: z.string().min(1).max(128),
  capability_scope: z.string().min(1).max(128),
  requires_hitl_approval: z.boolean().default(false),
  param_schema: z.array(F12ToolParamRuleSchema).max(32).default([]),
  arguments: z.record(z.string(), z.unknown()).default({}),
  simulate_pool_degraded: z.boolean().default(false),
})

export const F12UpdateRequestSchema = z.object({
  expected_version: z.number().int().positive(),
  approval_decision: z.enum(['APPROVED', 'REJECTED']),
  reviewer_note: z.string().max(256).optional(),
})

export type F12ToolParamRule = z.infer<typeof F12ToolParamRuleSchema>
export type F12CreateRequest = z.infer<typeof F12CreateRequestSchema>
export type F12UpdateRequest = z.infer<typeof F12UpdateRequestSchema>
