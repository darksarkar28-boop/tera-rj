import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import type { ValidatedEnv } from '../../server/utils/env.ts'
import { BrowserFileUtilityService } from './browser_based_file_utility_swiss_army_service.ts'

let cachedDb: DatabaseSync | null = null
let cachedService: BrowserFileUtilityService | null = null

export function createBrowserFileUtilityService(
  db: DatabaseSync,
  env?: ValidatedEnv,
): BrowserFileUtilityService {
  return new BrowserFileUtilityService(db, env)
}

export function getBrowserFileUtilityService(): BrowserFileUtilityService {
  const db = getDatabase()
  if (!cachedService || cachedDb !== db) {
    cachedDb = db
    cachedService = createBrowserFileUtilityService(db)
  }
  return cachedService
}

export function resetBrowserFileUtilityService(): void {
  cachedDb = null
  cachedService = null
}
