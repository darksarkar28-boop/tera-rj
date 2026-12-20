import { z } from 'zod'

export const F20_STATE_TABLE = 'tera_rj_billing_entitlements_f20' as const
export const F20_EVENT_TYPE = 'com.aether.r31.stripe_usage_metering_self_serve_billing.v1' as const
export const F20_CONTRACT = 'contracts.telemetry.otel.v1' as const

export const F20CreateRequestSchema = z.object({
  schema_version: z.literal('internal.core.v1'),
  plan_tier: z.enum(['free', 'pro', 'team', 'enterprise']),
  billing_window: z.string().regex(/^\d{4}-\d{2}$/),
  meter_name: z.enum(['api_calls', 'storage_gb_hours', 'egress_gb', 'ai_tokens']),
  usage_units: z.number().int().positive().max(1_000_000_000),
  stripe_customer_ref: z.string().regex(/^cus_[A-Za-z0-9]{6,64}$/).optional(),
  stripe_signature_hex: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  simulate_pool_degraded: z.boolean().default(false),
})

export const F20UpdateRequestSchema = z.object({
  expected_version: z.number().int().positive(),
  plan_tier: z.enum(['free', 'pro', 'team', 'enterprise']).optional(),
  additional_usage_units: z.number().int().min(0).max(1_000_000_000).optional(),
  status: z.enum(['PROCESSED', 'COMPLETED']).optional(),
})

export type F20CreateRequest = z.infer<typeof F20CreateRequestSchema>
export type F20UpdateRequest = z.infer<typeof F20UpdateRequestSchema>
