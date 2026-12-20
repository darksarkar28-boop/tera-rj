import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { EphemeralBurnPolicyService } from './burn_after_n_downloads_policy_service.ts'

let cachedService: EphemeralBurnPolicyService | null = null

export function getEphemeralBurnPolicyService(db?: DatabaseSync): EphemeralBurnPolicyService {
  if (db) return new EphemeralBurnPolicyService(db)
  if (!cachedService) {
    cachedService = new EphemeralBurnPolicyService(getDatabase())
  }
  return cachedService
}
