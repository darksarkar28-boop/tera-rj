import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { CloudBurstConversionService } from './cloud_burst_conversion_fallback_service.ts'

let cachedService: CloudBurstConversionService | null = null

export function getCloudBurstConversionService(db?: DatabaseSync): CloudBurstConversionService {
  if (db) return new CloudBurstConversionService(db)
  if (!cachedService) {
    cachedService = new CloudBurstConversionService(getDatabase())
  }
  return cachedService
}
