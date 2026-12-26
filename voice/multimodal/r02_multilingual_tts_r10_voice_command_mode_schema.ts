import { z } from 'zod'

export const F29_STATE_TABLE = 'tera_rj_audio_media_sessions_f29' as const
export const F29_CONTRACT = 'contracts.audio.tts.http.v1' as const
export const F29_EVENT_TYPE = 'com.aether.r31.r02_multilingual_tts_r10_voice_command_mode.v1' as const

export const F29CreateRequestSchema = z.object({
  schema_version: z.literal('internal.core.v1').default('internal.core.v1'),
  locale: z.string().min(2).max(32).default('en-US'),
  voice_id: z.string().min(1).max(128),
  text_prompt: z.string().min(1).max(4000),
  codec: z.enum(['opus', 'pcm16']).default('opus'),
  sample_rate_hz: z.number().int().positive().default(24000),
  vad_threshold: z.number().min(0).max(1).default(0.5),
  voice_command_transcript: z.string().max(1000).optional(),
  simulate_tts_degraded: z.boolean().default(false),
})

export const F29UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  vad_endpoint_ms: z.number().int().min(0).optional(),
  command_intent: z.string().min(1).max(64).optional(),
  status: z.enum(['PROCESSED', 'COMPLETED', 'DEGRADED_FALLBACK']).optional(),
})

export type F29CreateRequest = z.infer<typeof F29CreateRequestSchema>
export type F29UpdateRequest = z.infer<typeof F29UpdateRequestSchema>
