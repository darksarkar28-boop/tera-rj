import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { AutonomousNlExecutionService } from './autonomous_nl_execution_service.ts'

let cachedService: AutonomousNlExecutionService | null = null
let cachedDb: DatabaseSync | null = null

export function getAutonomousNlExecutionService(db: DatabaseSync = getDatabase()): AutonomousNlExecutionService {
  if (!cachedService || cachedDb !== db) {
    cachedService = new AutonomousNlExecutionService(db)
    cachedDb = db
  }
  return cachedService
}
