import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { OfflinePwaSyncService } from './offline_first_responsive_pwa_push_alerts_service.ts'

let cachedService: OfflinePwaSyncService | null = null

export function getOfflinePwaSyncService(db?: DatabaseSync): OfflinePwaSyncService {
  if (db) return new OfflinePwaSyncService(db)
  if (!cachedService) {
    cachedService = new OfflinePwaSyncService(getDatabase())
  }
  return cachedService
}
