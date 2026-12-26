import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { R03EventTriggersService } from './r03_event_triggers_service.ts'

let cachedService: R03EventTriggersService | null = null

export function getR03EventTriggersService(db?: DatabaseSync): R03EventTriggersService {
  if (db) return new R03EventTriggersService(db)
  if (!cachedService) {
    cachedService = new R03EventTriggersService(getDatabase())
  }
  return cachedService
}
