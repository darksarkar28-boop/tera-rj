import { z } from 'zod'

export const F42_CONTRACT = 'internal.core.v1' as const
export const F42_EVENT_TYPE = 'com.aether.r31.hybrid_webrtc_p2p_r2_overflow_relay.v1' as const
export const F42_STATE_TABLE = 'tera_rj_webrtc_overflow_relays_f42' as const

export const F42RelayModeSchema = z.enum(['p2p-direct', 'turn-r27', 'r2-overflow'])
export type F42RelayMode = z.infer<typeof F42RelayModeSchema>

export const F42NatTypeSchema = z.enum(['open', 'cone', 'symmetric'])
export type F42NatType = z.infer<typeof F42NatTypeSchema>

export const F42CreateRequestSchema = z.object({
  room_id: z.string().min(3),
  dtls_fingerprint_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  relay_mode: F42RelayModeSchema.default('p2p-direct'),
  failover_latency_ms: z.number().min(0).default(180),
  nat_type: F42NatTypeSchema.default('cone'),
  simulate_peer_disconnect: z.boolean().default(false),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F42CreateRequest = z.infer<typeof F42CreateRequestSchema>

export const F42UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  relay_mode: F42RelayModeSchema.optional(),
  failover_latency_ms: z.number().min(0).optional(),
  simulate_peer_disconnect: z.boolean().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F42UpdateRequest = z.infer<typeof F42UpdateRequestSchema>

export interface F42RelayPayload {
  contract: typeof F42_CONTRACT
  room_id: string
  dtls_fingerprint_sha256: string
  requested_relay_mode: F42RelayMode
  relay_mode: F42RelayMode
  failover_latency_ms: number
  sla_failover_under_500ms: boolean
  nat_type: F42NatType
  simulate_peer_disconnect: boolean
  degraded_fallback_used: boolean
  fallback_reason: string | null
  metadata: Record<string, unknown>
}
