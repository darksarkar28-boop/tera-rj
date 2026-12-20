import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { R13DeeplinkHandoffService } from './r13_deeplink_handoff_service.ts'

let cachedService: R13DeeplinkHandoffService | null = null

export function getR13DeeplinkHandoffService(db?: DatabaseSync): R13DeeplinkHandoffService {
  if (db) return new R13DeeplinkHandoffService(db)
  if (!cachedService) {
    cachedService = new R13DeeplinkHandoffService(getDatabase())
  }
  return cachedService
}
