import { z } from 'zod'

export const F52_TABLE_NAME = 'tera_rj_multicloud_s2s_copy_f52' as const
export const F52_EVENT_TYPE = 'com.aether.r31.multi_cloud_direct_server_to_server_copy_zero_local_bw.v1' as const
export const F52_CONTRACT_VERSION = 'internal.core.v1' as const
export const F52_EVENT_SOURCE = '/tera-rj/relay/s2s-copy/f52' as const

export const F52SourceProviderSchema = z.enum([
  'gdrive',
  'onedrive',
  'dropbox',
  'r2',
  's3',
  'b2',
])

export const F52DestProviderSchema = z.enum([
  'r2',
  's3',
  'b2',
  'minio',
  'gdrive',
])

export const F52CreateRequestSchema = z.object({
  source_provider: F52SourceProviderSchema,
  dest_provider: F52DestProviderSchema,
  source_url: z.string().url(),
  dest_url: z.string().url(),
  size_bytes: z.number().int().positive(),
  throughput_gbps: z.number().positive().default(2.4),
  token_expired: z.boolean().default(false),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F52UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  bytes_copied: z.number().int().min(0).optional(),
  status: z.enum(['PROCESSED', 'COMPLETED', 'DEGRADED_FALLBACK']).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F52SourceProvider = z.infer<typeof F52SourceProviderSchema>
export type F52DestProvider = z.infer<typeof F52DestProviderSchema>
export type F52CreateRequest = z.infer<typeof F52CreateRequestSchema>
export type F52UpdateRequest = z.infer<typeof F52UpdateRequestSchema>

export interface F52TransferPayload {
  contract_version: typeof F52_CONTRACT_VERSION
  source_provider: F52SourceProvider
  dest_provider: F52DestProvider
  source_url: string
  dest_url: string
  size_bytes: number
  bytes_copied: number
  throughput_gbps: number
  sla_over_2gbps: boolean
  zero_disk_persistence: true
  token_expired: boolean
  oauth_auto_refreshed: boolean
  degraded_fallback_used: boolean
  transfer_digest: string
  receipt_signature: string
  actor_id: string
  metadata: Record<string, unknown>
}
