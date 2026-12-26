import { z } from 'zod'

export const F50_TABLE_NAME = 'tera_rj_subtitle_stem_jobs_f50' as const
export const F50_EVENT_TYPE = 'com.aether.r31.browser_subtitle_waveform_audio_stem_utility.v1' as const
export const F50_CONTRACT_VERSION = 'internal.core.v1' as const

export const F50_SUBTITLE_FORMATS = ['srt', 'vtt', 'ass'] as const
export const F50SubtitleFormatSchema = z.enum(F50_SUBTITLE_FORMATS)
export type F50SubtitleFormat = z.infer<typeof F50SubtitleFormatSchema>

export const F50_STEM_MODES = ['full', 'vocals', 'instrumental', 'dialogue'] as const
export const F50StemModeSchema = z.enum(F50_STEM_MODES)
export type F50StemMode = z.infer<typeof F50StemModeSchema>

export const F50_UPDATABLE_STATUSES = ['PROCESSED', 'COMPLETED', 'DEGRADED_FALLBACK'] as const
export const F50UpdatableStatusSchema = z.enum(F50_UPDATABLE_STATUSES)
export type F50UpdatableStatus = z.infer<typeof F50UpdatableStatusSchema>

export const F50CreateRequestSchema = z.object({
  media_title: z.string().min(1).max(255),
  subtitle_format: F50SubtitleFormatSchema.default('srt'),
  language: z.string().min(2).max(16).default('en'),
  duration_seconds: z.number().positive().max(86400),
  trim_start_seconds: z.number().min(0).default(0),
  trim_end_seconds: z.number().positive().optional(),
  stem_mode: F50StemModeSchema.default('full'),
  r10_online: z.boolean().default(true),
  cue_count: z.number().int().min(0).max(50000).default(12),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F50CreateRequest = z.infer<typeof F50CreateRequestSchema>

export const F50UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  subtitle_format: F50SubtitleFormatSchema.optional(),
  time_offset_ms: z.number().int().min(-60000).max(60000).optional(),
  cue_count: z.number().int().min(0).max(50000).optional(),
  status: F50UpdatableStatusSchema.optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F50UpdateRequest = z.infer<typeof F50UpdateRequestSchema>

export interface F50StoredPayload {
  schema_version: typeof F50_CONTRACT_VERSION
  media_title: string
  subtitle_format: F50SubtitleFormat
  language: string
  duration_seconds: number
  trim_start_seconds: number
  trim_end_seconds?: number
  effective_duration_seconds: number
  stem_mode: F50StemMode
  r10_online: boolean
  editor_mode: 'ai-assisted-stem-editor' | 'manual-vtt-fallback'
  degraded_fallback_used: boolean
  cue_count: number
  time_offset_ms: number
  cue_digest: string
  cue_signature: string
  waveform_peaks: number[]
  metadata?: Record<string, unknown>
}
