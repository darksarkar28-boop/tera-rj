import { z } from 'zod'

export const F77_STATE_TABLE = 'tera_rj_r43_r01_handoff_f77' as const
export const F77_EVENT_TYPE = 'com.tera_rj.r31.f77.r43_r01_handoff.v1' as const
export const F77_CONTRACT = 'R31-F77' as const

export const F77CreateRequestSchema = z.object({
  target_service: z.enum(['R43', 'R01']),
  source_object_uri: z.string().min(4).max(512),
  mime_type: z.string().min(3).max(128),
  ephemeral_ttl_sec: z.number().int().min(30).max(900).default(300),
  target_online: z.boolean().default(true),
  handoff_latency_ms: z.number().int().min(1).max(15_000).default(190),
})

export const F77UpdateRequestSchema = z.object({
  id: z.string().min(4),
  expected_version: z.number().int().min(1),
  target_online: z.boolean().optional(),
  handoff_latency_ms: z.number().int().min(1).max(15_000).optional(),
})
