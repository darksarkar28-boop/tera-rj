import { z } from 'zod'

export const F39_CONTRACT = 'contracts.desktop.shell.v1' as const
export const F39_EVENT_TYPE = 'com.aether.r31.standalone_desktop_application.v1' as const
export const F39_STATE_TABLE = 'tera_rj_desktop_sync_state_f39' as const

export const F39PendingOpSchema = z.object({
  op_id: z.string().min(1),
  kind: z.enum(['upsert', 'delete', 'media_matting', 'pairdrop_lan']),
  payload_hash: z.string().min(1),
})

export const F39CreateRequestSchema = z.object({
  device_id: z.string().min(3),
  platform: z.enum(['win11', 'macos14', 'ubuntu24']),
  last_seq: z.number().int().min(0),
  pending_ops: z.array(F39PendingOpSchema).max(200),
  air_gapped_mode: z.boolean().default(false),
  gpu_backend: z.enum(['cuda', 'metal', 'directml', 'cpu']).default('cpu'),
  keychain_token_ref: z.string().min(8),
  cold_launch_ms: z.number().min(0).default(850),
  idle_ram_mb: z.number().min(0).default(120),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const F39UpdateRequestSchema = z.object({
  expected_version: z.number().int().min(1),
  last_seq: z.number().int().min(0),
  pending_ops: z.array(F39PendingOpSchema).max(200).optional(),
  air_gapped_mode: z.boolean().optional(),
  cold_launch_ms: z.number().min(0).optional(),
  idle_ram_mb: z.number().min(0).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export type F39PendingOp = z.infer<typeof F39PendingOpSchema>
export type F39CreateRequest = z.infer<typeof F39CreateRequestSchema>
export type F39UpdateRequest = z.infer<typeof F39UpdateRequestSchema>
