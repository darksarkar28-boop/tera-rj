import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { RegionalEdgeCacheService } from './smart_regional_edge_cache_service.ts'

let cachedService: RegionalEdgeCacheService | null = null

export function getRegionalEdgeCacheService(db?: DatabaseSync): RegionalEdgeCacheService {
  if (db) return new RegionalEdgeCacheService(db)
  if (!cachedService) {
    cachedService = new RegionalEdgeCacheService(getDatabase())
  }
  return cachedService
}
