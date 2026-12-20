import { z } from 'zod'

export const F16_STATE_TABLE = 'tera_rj_api_key_grants_f16' as const
export const F16_EVENT_TYPE = 'com.aether.r31.frozen_v1_0_openapi_grpc_typed_client_sdks.v1' as const
export const F16_CONTRACT = 'internal.core.v1' as const

export const F16CreateRequestSchema = z.object({
  schema_version: z.literal('internal.core.v1'),
  sdk_language: z.enum(['typescript', 'python', 'go']),
  spec_version: z.string().regex(/^1\.\d+\.\d+$/),
  spec_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  transport: z.enum(['openapi_http', 'grpc_proto']).default('openapi_http'),
  scopes: z.array(z.string().min(1).max(64)).min(1).max(20),
  grant_label: z.string().min(1).max(128),
  simulate_pool_degraded: z.boolean().default(false),
})

export const F16UpdateRequestSchema = z.object({
  expected_version: z.number().int().positive(),
  spec_version: z.string().regex(/^1\.\d+\.\d+$/).optional(),
  spec_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  revoke_grant: z.boolean().optional(),
  status: z.enum(['PROCESSED', 'COMPLETED']).optional(),
})

export type F16CreateRequest = z.infer<typeof F16CreateRequestSchema>
export type F16UpdateRequest = z.infer<typeof F16UpdateRequestSchema>
