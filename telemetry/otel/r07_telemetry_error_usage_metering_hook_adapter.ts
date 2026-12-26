import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { R07TelemetryMeteringService } from './r07_telemetry_error_usage_metering_hook_service.ts'

let cachedDb: DatabaseSync | null = null
let cachedService: R07TelemetryMeteringService | null = null

export function createR07TelemetryMeteringService(db: DatabaseSync): R07TelemetryMeteringService {
  return new R07TelemetryMeteringService(db)
}

export function getR07TelemetryMeteringService(): R07TelemetryMeteringService {
  const db = getDatabase()
  if (cachedService && cachedDb === db) {
    return cachedService
  }
  cachedDb = db
  cachedService = createR07TelemetryMeteringService(db)
  return cachedService
}
