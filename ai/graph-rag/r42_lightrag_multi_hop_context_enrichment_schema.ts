import { z } from 'zod'

export const F28_STATE_TABLE = 'tera_rj_graph_sync_entities_f28' as const
export const F28_CONTRACT = 'contracts.rag.graph.http.v1' as const
export const F28_EVENT_TYPE = 'com.aether.r31.r42_lightrag_multi_hop_context_enrichment.v1' as const

export const F28EntitySchema = z.object({
  id: z.string().min(1).max(128),
  label: z.string().min(1).max(256),
  kind: z.string().min(1).max(64),
  weight: z.number().min(0).max(10).default(1),
})

export const F28EdgeSchema = z.object({
  id: z.string().min(1).max(128),
  source: z.string().min(1).max(128),
  target: z.string().min(1).max(128),
  relation: z.string().min(1).max(64),
})

export const F28CreateRequestSchema = z.object({
  corpus_id: z.string().min(1).max(128),
  query_text: z.string().min(1).max(2000),
  entities: z.array(F28EntitySchema).min(1).max(256),
  edges: z.array(F28EdgeSchema).max(512).default([]),
  max_hops: z.number().int().min(1).max(4).default(2),
  enforce_dag: z.boolean().default(true),
  simulate_graph_degraded: z.boolean().default(false),
})

export const F28UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  add_entities: z.array(F28EntitySchema).max(64).optional(),
  add_edges: z.array(F28EdgeSchema).max(128).optional(),
  query_text: z.string().min(1).max(2000).optional(),
  max_hops: z.number().int().min(1).max(4).optional(),
  status: z.enum(['RECEIVED', 'VALIDATED', 'PROCESSED', 'COMPLETED', 'DEGRADED_FALLBACK', 'FAILED']).optional(),
})

export type F28Entity = z.infer<typeof F28EntitySchema>
export type F28Edge = z.infer<typeof F28EdgeSchema>
export type F28CreateRequest = z.infer<typeof F28CreateRequestSchema>
export type F28UpdateRequest = z.infer<typeof F28UpdateRequestSchema>
