import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { ActiveActiveGeoReplicationService } from './active_active_multi_region_geo_replication_service.ts'

let cachedService: ActiveActiveGeoReplicationService | null = null

export function getActiveActiveGeoReplicationService(db?: DatabaseSync): ActiveActiveGeoReplicationService {
  if (db) return new ActiveActiveGeoReplicationService(db)
  if (!cachedService) {
    cachedService = new ActiveActiveGeoReplicationService(getDatabase())
  }
  return cachedService
}
