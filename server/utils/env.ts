import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { z } from 'zod'

const EnvSchema = z.object({
  TERA_RJ_AUTH_SIGNING_SECRET: z.string().trim().min(32, 'TERA_RJ_AUTH_SIGNING_SECRET must be >= 32 chars'),
  TERA_RJ_ENCRYPTION_KEY: z.string().trim().min(32, 'TERA_RJ_ENCRYPTION_KEY must be >= 32 chars'),
  TERA_RJ_DB_PATH: z.string().trim().min(1).default(':memory:'),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
})

export type ValidatedEnv = z.infer<typeof EnvSchema>

let cachedEnv: ValidatedEnv | null = null

export function getValidatedEnv(source: Record<string, string | undefined> = process.env): ValidatedEnv {
  if (source === process.env && cachedEnv) return cachedEnv
  const parsed = EnvSchema.safeParse({
    TERA_RJ_AUTH_SIGNING_SECRET: source.TERA_RJ_AUTH_SIGNING_SECRET,
    TERA_RJ_ENCRYPTION_KEY: source.TERA_RJ_ENCRYPTION_KEY,
    TERA_RJ_DB_PATH: source.TERA_RJ_DB_PATH || ':memory:',
    NODE_ENV: source.NODE_ENV || 'development',
  })
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
    throw new Error(`Invalid environment configuration: ${details}`)
  }
  if (parsed.data.TERA_RJ_AUTH_SIGNING_SECRET === parsed.data.TERA_RJ_ENCRYPTION_KEY) {
    throw new Error('Invalid environment configuration: use independent signing and encryption keys')
  }
  if (parsed.data.NODE_ENV === 'production' && !isAbsolute(parsed.data.TERA_RJ_DB_PATH)) {
    throw new Error('Invalid environment configuration: production requires a persistent absolute TERA_RJ_DB_PATH')
  }
  if (source === process.env) cachedEnv = parsed.data
  return parsed.data
}

export function resetValidatedEnvCache(): void {
  cachedEnv = null
}

export function deriveAes256Key(env: ValidatedEnv): Buffer {
  return createHash('sha256').update(env.TERA_RJ_ENCRYPTION_KEY, 'utf8').digest()
}
