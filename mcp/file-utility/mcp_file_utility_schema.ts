import { z } from 'zod'

export const F71_CONTRACT = 'internal.core.v1' as const
export const F71_EVENT_TYPE = 'com.aether.r31.production_file_utility_mcp_server_p3_p8_agents.v1' as const
export const F71_STATE_TABLE = 'tera_rj_mcp_file_utility_f71' as const

export const F71CreateRequestSchema = z.object({
  agent_id: z.string().min(2).max(128),
  tool_name: z.enum(['ephemeral_share', 'convert_media', 'inspect_manifest']),
  object_uri: z.string().min(5).max(512),
  payload_bytes: z.number().int().min(0).default(1048576),
  link_ttl_sec: z.number().int().min(60).max(86400).default(3600),
  mcp_latency_ms: z.number().min(0).default(42),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F71UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  link_ttl_sec: z.number().int().min(60).max(86400).optional(),
  status: z.enum(['PROCESSED', 'COMPLETED', 'DEGRADED_FALLBACK']).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F71CreateRequest = z.infer<typeof F71CreateRequestSchema>
export type F71UpdateRequest = z.infer<typeof F71UpdateRequestSchema>
