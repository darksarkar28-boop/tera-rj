import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import type { ValidatedEnv } from '../../server/utils/env.ts'
import { QuotaAbuseRateGuardedApiService } from './quota_abuse_rate_guarded_public_api_service.ts'

let singleton: QuotaAbuseRateGuardedApiService | null = null

export function createQuotaAbuseRateGuardedApiService(db: DatabaseSync, env?: ValidatedEnv): QuotaAbuseRateGuardedApiService {
  return new QuotaAbuseRateGuardedApiService(db, { env })
}

export function getQuotaAbuseRateGuardedApiService(): QuotaAbuseRateGuardedApiService {
  if (!singleton) {
    singleton = new QuotaAbuseRateGuardedApiService(getDatabase())
  }
  return singleton
}

export function resetQuotaAbuseRateGuardedApiService(): void {
  singleton = null
}
