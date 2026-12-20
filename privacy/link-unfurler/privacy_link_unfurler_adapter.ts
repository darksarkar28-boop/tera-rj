import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { PrivacyLinkUnfurlerService } from './privacy_link_unfurler_service.ts'

let cachedService: PrivacyLinkUnfurlerService | null = null

export function getPrivacyLinkUnfurlerService(db?: DatabaseSync): PrivacyLinkUnfurlerService {
  if (db) return new PrivacyLinkUnfurlerService(db)
  if (!cachedService) {
    cachedService = new PrivacyLinkUnfurlerService(getDatabase())
  }
  return cachedService
}
