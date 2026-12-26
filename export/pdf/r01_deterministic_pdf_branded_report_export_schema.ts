import { z } from 'zod'

export const F24_STATE_TABLE = 'tera_rj_document_export_jobs_f24' as const
export const F24_EVENT_TYPE = 'com.aether.r31.r01_deterministic_pdf_branded_report_export.v1' as const
export const F24_CONTRACT = 'contracts.pdf.render.http.v1' as const

export const F24SectionSchema = z.object({
  heading: z.string().min(1).max(128),
  body: z.string().min(1).max(4096),
})

export const F24CreateRequestSchema = z.object({
  schema_version: z.literal('internal.core.v1'),
  template_id: z.string().regex(/^[a-z0-9_-]{3,64}$/),
  pdf_profile: z.enum(['PDF/A-1b', 'PDF/A-2b', 'PDF/X-4']).default('PDF/A-2b'),
  brand_title: z.string().min(1).max(128),
  sections: z.array(F24SectionSchema).min(1).max(50),
  page_size: z.enum(['A4', 'Letter']).default('A4'),
  simulate_pool_degraded: z.boolean().default(false),
})

export const F24UpdateRequestSchema = z.object({
  expected_version: z.number().int().positive(),
  brand_title: z.string().min(1).max(128).optional(),
  pdf_profile: z.enum(['PDF/A-1b', 'PDF/A-2b', 'PDF/X-4']).optional(),
  re_render: z.boolean().optional(),
  status: z.enum(['PROCESSED', 'COMPLETED']).optional(),
})

export type F24Section = z.infer<typeof F24SectionSchema>
export type F24CreateRequest = z.infer<typeof F24CreateRequestSchema>
export type F24UpdateRequest = z.infer<typeof F24UpdateRequestSchema>
