import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { SiemGdprAutoPurgeService } from './siem_gdpr_autopurge_service.ts'

let cachedService: SiemGdprAutoPurgeService | null = null

export function getSiemGdprAutoPurgeService(db?: DatabaseSync): SiemGdprAutoPurgeService {
  if (db) return new SiemGdprAutoPurgeService(db)
  if (!cachedService) {
    cachedService = new SiemGdprAutoPurgeService(getDatabase())
  }
  return cachedService
}
