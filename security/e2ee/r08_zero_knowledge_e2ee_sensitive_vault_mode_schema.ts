import { z } from 'zod'

export const F18_STATE_TABLE = 'tera_rj_security_audit_ledger_f18' as const
export const F18_EVENT_TYPE = 'com.aether.r31.r08_zero_knowledge_e2ee_sensitive_vault_mode.v1' as const
export const F18_CONTRACT = 'contracts.auth.rebac.grpc.v1' as const

export const F18CreateRequestSchema = z.object({
  schema_version: z.literal('internal.core.v1'),
  vault_namespace: z.string().regex(/^[a-z0-9_-]{3,64}$/),
  client_ciphertext_b64: z.string().min(16).max(65536),
  key_wrap_fingerprint_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  kdf_algorithm: z.enum(['argon2id', 'scrypt', 'pbkdf2-sha512']).default('argon2id'),
  rebac_subject: z.string().min(3).max(128),
  rebac_relation: z.enum(['owner', 'editor', 'auditor']),
  ttl_seconds: z.number().int().min(60).max(2_592_000).default(86_400),
  simulate_pool_degraded: z.boolean().default(false),
})

export const F18UpdateRequestSchema = z.object({
  expected_version: z.number().int().positive(),
  client_ciphertext_b64: z.string().min(16).max(65536).optional(),
  key_wrap_fingerprint_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  rebac_relation: z.enum(['owner', 'editor', 'auditor']).optional(),
  rotate_envelope: z.boolean().optional(),
  status: z.enum(['PROCESSED', 'COMPLETED']).optional(),
})

export type F18CreateRequest = z.infer<typeof F18CreateRequestSchema>
export type F18UpdateRequest = z.infer<typeof F18UpdateRequestSchema>
