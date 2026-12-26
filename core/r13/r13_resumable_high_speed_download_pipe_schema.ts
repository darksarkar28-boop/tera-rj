import { z } from 'zod'

export const F02CreateRequestSchema = z.object({
  schema_version: z.literal('internal.core.v1'),
  source_url: z.string().url().max(4096),
  total_bytes: z.number().int().positive().max(10_000_000_000),
  chunk_size_bytes: z.number().int().min(65536).max(67108864).default(1048576),
  max_concurrency: z.number().int().min(1).max(16).default(4),
  resume_offset_bytes: z.number().int().min(0).default(0),
  simulate_pool_degraded: z.boolean().default(false),
})

export const F02UpdateRequestSchema = z.object({
  expected_version: z.number().int().positive(),
  resume_offset_bytes: z.number().int().min(0),
  chunk_digest_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  status: z.enum(['PROCESSED', 'COMPLETED']).optional(),
})

export type F02CreateRequest = z.infer<typeof F02CreateRequestSchema>
export type F02UpdateRequest = z.infer<typeof F02UpdateRequestSchema>

export interface F02ChunkRange {
  index: number
  start_byte: number
  end_byte: number
  length_bytes: number
  range_header: string
}

export interface F02BackpressureWindow {
  effective_concurrency: number
  high_water_mark_bytes: number
  low_water_mark_bytes: number
  strategy: 'ADAPTIVE_AIMD' | 'SERIAL_FALLBACK'
}

export interface F02PayloadState {
  schema_version: 'internal.core.v1'
  source_url: string
  total_bytes: number
  chunk_size_bytes: number
  max_concurrency: number
  resume_offset_bytes: number
  remaining_bytes: number
  chunk_count: number
  completed_chunks: number
  active_window_ranges: F02ChunkRange[]
  backpressure: F02BackpressureWindow
  stream_plan_digest_sha256: string
  verified_chunk_digests: string[]
  last_checkpoint_digest_sha256: string | null
  degraded_fallback_used: boolean
  fallback_code: string | null
  actor_id: string
  correlation_id: string
}
