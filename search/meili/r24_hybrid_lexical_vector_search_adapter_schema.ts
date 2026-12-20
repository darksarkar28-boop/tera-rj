import { z } from 'zod'

export const F14DocSchema = z.object({
  doc_id: z.string().min(1).max(128),
  title: z.string().min(1).max(256),
  body: z.string().min(1).max(16384),
  embedding: z.array(z.number()).min(2).max(64),
})

export const F14CreateRequestSchema = z.object({
  schema_version: z.literal('internal.core.v1'),
  contract: z.literal('contracts.search.hybrid.http.v1').default('contracts.search.hybrid.http.v1'),
  index_name: z.string().min(1).max(128),
  query: z.string().min(1).max(512),
  query_embedding: z.array(z.number()).min(2).max(64),
  documents: z.array(F14DocSchema).min(1).max(50),
  top_k: z.number().int().min(1).max(20).default(5),
  simulate_pool_degraded: z.boolean().default(false),
})

export const F14UpdateRequestSchema = z.object({
  expected_version: z.number().int().positive(),
  checkpoint_cursor: z.string().min(1).max(128).optional(),
  status: z.enum(['PROCESSED', 'COMPLETED']).optional(),
})

export type F14Doc = z.infer<typeof F14DocSchema>
export type F14CreateRequest = z.infer<typeof F14CreateRequestSchema>
export type F14UpdateRequest = z.infer<typeof F14UpdateRequestSchema>

export interface F14SearchHit {
  doc_id: string
  title: string
  bm25_score: number
  vector_score: number
  rrf_score: number
}

export interface F14Payload {
  schema_version: 'internal.core.v1'
  contract: 'contracts.search.hybrid.http.v1'
  index_name: string
  query: string
  top_k: number
  total_documents: number
  hits: F14SearchHit[]
  search_latency_ms: number
  degraded_fallback_used: boolean
  fallback_code?: 'OWN18_PROVIDER_UNAVAILABLE'
  checkpoint_cursor: string
}
