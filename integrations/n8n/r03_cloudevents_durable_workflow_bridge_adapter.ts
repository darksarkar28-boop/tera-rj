import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { R03CloudEventsBridgeService } from './r03_cloudevents_durable_workflow_bridge_service.ts'

let cachedDb: DatabaseSync | null = null
let cachedService: R03CloudEventsBridgeService | null = null

export function createR03CloudEventsBridgeService(db: DatabaseSync): R03CloudEventsBridgeService {
  return new R03CloudEventsBridgeService(db)
}

export function getR03CloudEventsBridgeService(): R03CloudEventsBridgeService {
  const db = getDatabase()
  if (cachedService && cachedDb === db) return cachedService
  cachedDb = db
  cachedService = createR03CloudEventsBridgeService(db)
  return cachedService
}
