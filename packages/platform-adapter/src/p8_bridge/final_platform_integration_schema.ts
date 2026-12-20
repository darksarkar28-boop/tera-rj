import { z } from 'zod'

export const F40_CONTRACT = 'contracts.platform.sdk.p1_p8.v1' as const
export const F40_EVENT_TYPE = 'com.aether.r31.final_platform_integration_p8_aether_edge_geo_su.v1' as const
export const F40_STATE_TABLE = 'tera_rj_platform_integration_bindings_f40' as const

export const F40WorkflowNodeSchema = z.object({
  id: z.string().min(1).max(64),
  op: z.string().min(1).max(64),
  depends_on: z.array(z.string().min(1).max(64)).default([]),
  params: z.record(z.string(), z.unknown()).optional(),
})

export const F40CreateRequestSchema = z.object({
  platform_id: z.enum(['P8-AETHER-EDGE-GEO']).default('P8-AETHER-EDGE-GEO'),
  participating_repos: z.array(z.enum(['R03', 'R13', 'R25', 'R28', 'R31', 'R32'])).min(1).default(['R28', 'R25', 'R13', 'R31', 'R32', 'R03']),
  binding_status: z.enum(['ACTIVE', 'STAGED', 'STANDALONE_FALLBACK']).default('ACTIVE'),
  workflow_dag: z.array(F40WorkflowNodeSchema).min(1).max(32).default([
    { id: 'r28_egress', op: 'wireguard_egress', depends_on: [] },
    { id: 'r25_email', op: 'edge_email_otp', depends_on: ['r28_egress'] },
    { id: 'r13_acquire', op: 'media_acquisition', depends_on: ['r25_email'] },
    { id: 'r31_proxy_qa', op: 'hls_proxy_and_qa', depends_on: ['r13_acquire'] },
    { id: 'r32_geo', op: 'geospatial_4d', depends_on: ['r31_proxy_qa'] },
    { id: 'r03_alert', op: 'cloudevents_alert', depends_on: ['r32_geo'] },
  ]),
  oidc_subject: z.string().min(2).max(128),
  degraded_peers: z.array(z.string().min(2).max(32)).default([]),
  sdk_hop_overhead_ms: z.number().min(0).default(12),
  fallback_switch_ms: z.number().min(0).default(110),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F40UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  binding_status: z.enum(['ACTIVE', 'STAGED', 'STANDALONE_FALLBACK']).optional(),
  workflow_dag: z.array(F40WorkflowNodeSchema).min(1).max(32).optional(),
  degraded_peers: z.array(z.string().min(2).max(32)).optional(),
  sdk_hop_overhead_ms: z.number().min(0).optional(),
  fallback_switch_ms: z.number().min(0).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F40CreateRequest = z.infer<typeof F40CreateRequestSchema>
export type F40UpdateRequest = z.infer<typeof F40UpdateRequestSchema>
