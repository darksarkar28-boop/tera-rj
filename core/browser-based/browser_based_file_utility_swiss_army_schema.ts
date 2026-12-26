import { z } from 'zod'

export const F04_OPERATIONS = [
  'pdf_extract',
  'svg_optimize',
  'image_inspect',
  'json_transform',
  'hash_verify',
] as const

export const F04OperationSchema = z.enum(F04_OPERATIONS)

export type F04Operation = z.infer<typeof F04OperationSchema>

export const F04CreateRequestSchema = z.object({
  schema_version: z.literal('internal.core.v1'),
  operation: F04OperationSchema,
  filename: z.string().min(1).max(255),
  mime_type: z.string().min(3).max(128),
  content_sample: z.string().min(1).max(32768),
  webhook_url: z.string().url().max(2048).optional(),
  encrypt_output: z.boolean().default(true),
  simulate_pool_degraded: z.boolean().default(false),
})

export type F04CreateRequest = z.infer<typeof F04CreateRequestSchema>

export const F04UpdateRequestSchema = z.object({
  expected_version: z.number().int().positive(),
  content_sample: z.string().min(1).max(32768),
  operation: F04OperationSchema.optional(),
})

export type F04UpdateRequest = z.infer<typeof F04UpdateRequestSchema>

export interface SourceSpan {
  field: string
  start: number
  end: number
  sha256: string
}

export interface HeuristicExtractionOutput {
  operation: F04Operation
  filename: string
  mime_type: string
  byte_length: number
  line_count: number
  content_sha256: string
  extracted_fields: Record<string, unknown>
  confidence: number
  source_spans: SourceSpan[]
  degraded_fallback_used: boolean
  fallback_code?: 'OWN18_PROVIDER_UNAVAILABLE'
}

export interface StoredF04Payload {
  schema_version: 'internal.core.v1'
  operation: F04Operation
  filename: string
  mime_type: string
  webhook_url?: string
  encrypt_output: boolean
  confidence: number
  source_spans: SourceSpan[]
  output_sha256: string
  degraded_fallback_used: boolean
  fallback_code?: 'OWN18_PROVIDER_UNAVAILABLE'
  encryption: {
    algorithm: 'aes-256-gcm' | 'none'
    encrypted: boolean
  }
  encrypted_output?: string
  extracted_output?: HeuristicExtractionOutput
}
