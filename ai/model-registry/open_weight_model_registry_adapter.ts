import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { OpenWeightModelRegistryService } from './open_weight_model_registry_service.ts'

let cachedService: OpenWeightModelRegistryService | null = null
let cachedDb: DatabaseSync | null = null

export function getOpenWeightModelRegistryService(db: DatabaseSync = getDatabase()): OpenWeightModelRegistryService {
  if (!cachedService || cachedDb !== db) {
    cachedService = new OpenWeightModelRegistryService(db)
    cachedDb = db
  }
  return cachedService
}
