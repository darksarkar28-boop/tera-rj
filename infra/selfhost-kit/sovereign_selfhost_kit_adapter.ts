import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { SovereignSelfHostKitService } from './sovereign_selfhost_kit_service.ts'

let cachedService: SovereignSelfHostKitService | null = null

export function getSovereignSelfHostKitService(db?: DatabaseSync): SovereignSelfHostKitService {
  if (db) return new SovereignSelfHostKitService(db)
  if (!cachedService) {
    cachedService = new SovereignSelfHostKitService(getDatabase())
  }
  return cachedService
}
