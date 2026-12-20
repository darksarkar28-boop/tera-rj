import { z } from 'zod'
import { SCHEMA_VERSION } from '../shared/r31_prod_kernel.ts'

export const F01_ENTITY = 'tera_rj_core_f01_state_f01' as const
export const F01_EVENT_TYPE = 'com.aether.r31.unified_cloud_link_resolver_preview.v1' as const

export const F01DagNodeSchema = z.object({
  id: z.string().min(1).max(64),
  op: z.enum(['sanitize', 'resolve', 'preview', 'proxy_sign', 'fallback']),
  depends_on: z.array(z.string().min(1).max(64)).default([]),
  params: z.record(z.string(), z.unknown()).optional(),
})

export const F01CreateRequestSchema = z.object({
  schema_version: z.literal(SCHEMA_VERSION),
  url: z.string().url().max(4096),
  password: z.string().max(16).optional(),
  refresh: z.boolean().default(false),
  official_only: z.boolean().default(false),
  mode: z.enum(['sync', 'media_pdf', 'preview_only']).default('sync'),
  dag: z.array(F01DagNodeSchema).max(32).optional(),
  metadata: z.record(z.string(), z.string()).optional(),
  simulate_pool_degraded: z.boolean().default(false),
})

export const F01UpdateRequestSchema = z.object({
  expected_version: z.number().int().positive(),
  mode: z.enum(['sync', 'media_pdf', 'preview_only']).optional(),
  refresh: z.boolean().optional(),
  metadata: z.record(z.string(), z.string()).optional(),
})

export type F01CreateRequest = z.infer<typeof F01CreateRequestSchema>
export type F01UpdateRequest = z.infer<typeof F01UpdateRequestSchema>

export const DEFAULT_F01_DAG = [
  { id: 'sanitize', op: 'sanitize' as const, depends_on: [] },
  { id: 'resolve', op: 'resolve' as const, depends_on: ['sanitize'] },
  { id: 'preview', op: 'preview' as const, depends_on: ['resolve'] },
  { id: 'proxy_sign', op: 'proxy_sign' as const, depends_on: ['preview'] },
]
