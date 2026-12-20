import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { PwaOfflineSuiteService } from './pwa_offline_suite_service.ts'

let cachedService: PwaOfflineSuiteService | null = null
let cachedDb: DatabaseSync | null = null

export function getPwaOfflineSuiteService(db: DatabaseSync = getDatabase()): PwaOfflineSuiteService {
  if (!cachedService || cachedDb !== db) {
    cachedService = new PwaOfflineSuiteService(db)
    cachedDb = db
  }
  return cachedService
}
