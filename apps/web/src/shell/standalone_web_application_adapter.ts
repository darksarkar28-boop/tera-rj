import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../../../server/utils/db.ts'
import { StandaloneWebAppService } from './standalone_web_application_service.ts'

let cachedService: StandaloneWebAppService | null = null

export function getStandaloneWebAppService(db?: DatabaseSync): StandaloneWebAppService {
  if (db) return new StandaloneWebAppService(db)
  if (!cachedService) {
    cachedService = new StandaloneWebAppService(getDatabase())
  }
  return cachedService
}
