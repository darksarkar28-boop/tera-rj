import { z } from 'zod'
import { SCHEMA_VERSION } from '../shared/r31_prod_kernel.ts'

export const F07QualityTierSchema = z.enum(['360p', '480p', '720p', '1080p', 'auto'])

export const F07CreateRequestSchema = z.object({
  schema_version: z.literal(SCHEMA_VERSION),
  stream_url: z.string().url().max(4096),
  target_id: z.string().min(1).max(128).default('edge-pwa-default'),
  quality_ladder: z.array(F07QualityTierSchema).min(1).max(5).default(['auto', '720p']),
  offline_cache_enabled: z.boolean().default(true),
  webhook_url: z.string().url().max(2048).optional(),
  max_retries: z.number().int().min(0).max(10).default(3),
  simulate_pool_degraded: z.boolean().default(false),
})

export const F07UpdateRequestSchema = z.object({
  expected_version: z.number().int().positive(),
  playback_position_sec: z.number().min(0).max(86400).optional(),
  status: z.enum(['PROCESSED', 'COMPLETED']).optional(),
  retry_attempt: z.number().int().min(0).max(10).optional(),
})

export type F07QualityTier = z.infer<typeof F07QualityTierSchema>
export type F07CreateRequest = z.infer<typeof F07CreateRequestSchema>
export type F07UpdateRequest = z.infer<typeof F07UpdateRequestSchema>

export interface F07RetrySlot {
  attempt: number
  base_delay_ms: number
  jitter_ms: number
  delay_ms: number
}

export interface F07StreamPayload {
  schema_version: typeof SCHEMA_VERSION
  stream_url: string
  target_id: string
  quality_ladder: F07QualityTier[]
  active_quality: F07QualityTier
  offline_cache_enabled: boolean
  webhook_url?: string
  max_retries: number
  retry_attempt: number
  retry_schedule: F07RetrySlot[]
  playback_position_sec: number
  pwa_manifest_checksum: string
  circuit_state: 'CLOSED' | 'OPEN' | 'HALF_OPEN'
  degraded_fallback_used: boolean
  fallback_code?: 'OWN18_PROVIDER_UNAVAILABLE'
  fallback_mode?: 'offline_manifest_cache'
  actor_id: string
  updated_by?: string
}
