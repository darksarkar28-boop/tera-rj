import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../../../server/utils/db.ts'
import { FinalPlatformIntegrationService } from './final_platform_integration_service.ts'

let cachedService: FinalPlatformIntegrationService | null = null

export function getFinalPlatformIntegrationService(db?: DatabaseSync): FinalPlatformIntegrationService {
  if (db) return new FinalPlatformIntegrationService(db)
  if (!cachedService) {
    cachedService = new FinalPlatformIntegrationService(getDatabase())
  }
  return cachedService
}
