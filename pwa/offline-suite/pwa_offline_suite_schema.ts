import { z } from 'zod'

export const F76_STATE_TABLE = 'tera_rj_pwa_offline_suite_f76' as const
export const F76_EVENT_TYPE = 'com.tera_rj.r31.f76.pwa_offline_suite.v1' as const
export const F76_CONTRACT = 'R31-F76' as const

export const F76CreateRequestSchema = z.object({
  sw_cache_version: z.string().min(2).max(64),
  enabled_tools: z.array(z.enum(['exif-scrub', 'archive-peek', 'format-convert', 'hash-verify', 'qr-gen'])).min(1).max(10),
  wasm_cache_mb: z.number().min(0).max(512),
  network_bytes_used: z.number().int().min(0).max(10_000_000).default(0),
  boot_latency_ms: z.number().int().min(1).max(30_000).default(320),
})

export const F76UpdateRequestSchema = z.object({
  id: z.string().min(4),
  expected_version: z.number().int().min(1),
  sw_cache_version: z.string().min(2).max(64).optional(),
  wasm_cache_mb: z.number().min(0).max(512).optional(),
  boot_latency_ms: z.number().int().min(1).max(30_000).optional(),
})
