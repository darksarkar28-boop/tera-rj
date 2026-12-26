import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../../../server/utils/db.ts'
import { StandaloneDesktopSyncService } from './standalone_desktop_application_service.ts'

let cachedService: StandaloneDesktopSyncService | null = null

export function getStandaloneDesktopSyncService(db?: DatabaseSync): StandaloneDesktopSyncService {
  if (db) return new StandaloneDesktopSyncService(db)
  if (!cachedService) {
    cachedService = new StandaloneDesktopSyncService(getDatabase())
  }
  return cachedService
}
