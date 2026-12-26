import { z } from 'zod'

export const F11_CONTRACT = 'contracts.telemetry.otel.v1' as const
export const F11_EVENT_TYPE = 'com.aether.r31.r07_telemetry_error_usage_metering_hook.v1' as const
export const F11_TABLE = 'tera_rj_telemetry_slo_windows_f11' as const

export const F11CreateRequestSchema = z.object({
  schema_version: z.literal('internal.core.v1'),
  contract: z.literal('contracts.telemetry.otel.v1').default('contracts.telemetry.otel.v1'),
  service_name: z.string().min(1).max(128),
  operation: z.string().min(1).max(128),
  latency_ms: z.number().min(0).max(300000),
  error_flag: z.boolean().default(false),
  cost_units: z.number().min(0).max(1_000_000).default(1),
  base_sample_rate: z.number().min(0).max(1).default(0.1),
  simulate_pool_degraded: z.boolean().default(false),
})

export const F11UpdateRequestSchema = z.object({
  expected_version: z.number().int().positive(),
  slo_budget_remaining_pct: z.number().min(0).max(100).optional(),
  status: z.enum(['PROCESSED', 'COMPLETED']).optional(),
})

export type F11CreateRequest = z.infer<typeof F11CreateRequestSchema>
export type F11UpdateRequest = z.infer<typeof F11UpdateRequestSchema>

export type F11SamplingReason =
  | 'TAIL_ERROR'
  | 'TAIL_HIGH_LATENCY'
  | 'TAIL_COST_ANOMALY'
  | 'HEAD_SAMPLED'
  | 'HEAD_DROPPED'

export interface F11TelemetryPayload {
  schema_version: 'internal.core.v1'
  contract: 'contracts.telemetry.otel.v1'
  service_name: string
  operation: string
  latency_ms: number
  error_flag: boolean
  cost_units: number
  base_sample_rate: number
  sampled: boolean
  sampling_reason: F11SamplingReason
  slo_budget_remaining_pct: number
  degraded_fallback_used: boolean
  fallback_code?: string
  actor_id: string
  correlation_id: string
}
