import { z } from 'zod'

export const F41_CONTRACT = 'internal.core.v1' as const
export const F41_EVENT_TYPE = 'com.aether.r31.rfc_8188_streaming_zero_knowledge_e2ee_transfer.v1' as const
export const F41_STATE_TABLE = 'tera_rj_e2ee_transfers_f41' as const

export const F41CreateRequestSchema = z.object({
  total_bytes: z.number().int().positive(),
  record_size_bytes: z.number().int().min(4096).max(16777216).default(65536),
  salt_hex: z.string().regex(/^[a-f0-9]{32}$/),
  key_commitment_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  enc_throughput_mbps: z.number().min(0).default(185),
  indexeddb_resume_cursor: z.number().int().min(0).default(0),
  r2_object_key: z.string().min(3),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F41UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  indexeddb_resume_cursor: z.number().int().min(0).optional(),
  status: z.enum(['PROCESSED', 'COMPLETED', 'DEGRADED_FALLBACK']).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F41CreateRequest = z.infer<typeof F41CreateRequestSchema>
export type F41UpdateRequest = z.infer<typeof F41UpdateRequestSchema>
