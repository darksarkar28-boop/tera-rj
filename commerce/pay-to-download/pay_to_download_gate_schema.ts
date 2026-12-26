import { z } from 'zod'

export const F59_CONTRACT = 'internal.core.v1' as const
export const F59_EVENT_TYPE = 'com.aether.r31.pay_to_download_digital_delivery_stripe_checkout_gate.v1' as const
export const F59_STATE_TABLE = 'tera_rj_pay_to_download_gates_f59' as const

export const F59CreateRequestSchema = z.object({
  asset_key: z.string().min(3).max(255),
  creator_stripe_account: z.string().min(5).max(128),
  price_cents: z.number().int().min(100).max(100_000_000),
  currency: z.enum(['usd', 'eur', 'gbp', 'inr']).default('usd'),
  platform_fee_bps: z.number().int().min(0).max(3000).default(500),
  preview_watermark_id: z.string().min(3).max(128),
  unlock_latency_ms: z.number().min(0).default(1100),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F59UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  action: z.enum(['mark_paid', 'request_unlock']),
  stripe_payment_intent_id: z.string().min(6).max(128).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F59CreateRequest = z.infer<typeof F59CreateRequestSchema>
export type F59UpdateRequest = z.infer<typeof F59UpdateRequestSchema>
