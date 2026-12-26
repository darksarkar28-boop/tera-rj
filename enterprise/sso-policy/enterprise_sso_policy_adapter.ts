import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { EnterpriseSsoPolicyService } from './enterprise_sso_policy_service.ts'

let cachedService: EnterpriseSsoPolicyService | null = null

export function getEnterpriseSsoPolicyService(db?: DatabaseSync): EnterpriseSsoPolicyService {
  if (db) return new EnterpriseSsoPolicyService(db)
  if (!cachedService) {
    cachedService = new EnterpriseSsoPolicyService(getDatabase())
  }
  return cachedService
}
