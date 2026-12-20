import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { AirgappedLanDropService } from './airgapped_lan_drop_service.ts'

let cachedService: AirgappedLanDropService | null = null
let cachedDb: DatabaseSync | null = null

export function getAirgappedLanDropService(db: DatabaseSync = getDatabase()): AirgappedLanDropService {
  if (!cachedService || cachedDb !== db) {
    cachedService = new AirgappedLanDropService(db)
    cachedDb = db
  }
  return cachedService
}
