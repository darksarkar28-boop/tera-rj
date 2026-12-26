import { z } from 'zod'

export const F30_STATE_TABLE = 'tera_rj_ocr_extraction_jobs_f30' as const
export const F30_CONTRACT = 'contracts.pdf.ops.http.v1' as const
export const F30_EVENT_TYPE = 'com.aether.r31.r34_neural_ocr_r43_attachment_ingestion.v1' as const

export const F30OcrEngineSchema = z.enum(['tesseract', 'surya', 'paddle', 'minicpm-v'])

export const F30CreateRequestSchema = z.object({
  attachment_name: z.string().min(1),
  mime_type: z.string().min(1).default('application/pdf'),
  page_count: z.number().int().min(1).max(500).default(1),
  raw_text_hint: z.string().min(1),
  confidence_score: z.number().min(0).max(1).default(0.94),
  extract_tables: z.boolean().default(true),
  simulate_ocr_degraded: z.boolean().default(false),
})

export const F30UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  engine_override: F30OcrEngineSchema.optional(),
  verified_markdown: z.string().optional(),
  status: z.enum(['PROCESSED', 'COMPLETED']).optional(),
})

export type F30OcrEngine = z.infer<typeof F30OcrEngineSchema>
export type F30CreateRequest = z.infer<typeof F30CreateRequestSchema>
export type F30UpdateRequest = z.infer<typeof F30UpdateRequestSchema>
