import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { R43R01HandoffService } from './r43_r01_handoff_service.ts'

let cachedService: R43R01HandoffService | null = null
let cachedDb: DatabaseSync | null = null

export function getR43R01HandoffService(db: DatabaseSync = getDatabase()): R43R01HandoffService {
  if (!cachedService || cachedDb !== db) {
    cachedService = new R43R01HandoffService(db)
    cachedDb = db
  }
  return cachedService
}
