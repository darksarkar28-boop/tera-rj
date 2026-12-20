import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { BrandedCustomDomainPortalService } from './branded_custom_domain_portal_service.ts'

let cachedService: BrandedCustomDomainPortalService | null = null

export function getBrandedCustomDomainPortalService(db?: DatabaseSync): BrandedCustomDomainPortalService {
  if (db) return new BrandedCustomDomainPortalService(db)
  if (!cachedService) {
    cachedService = new BrandedCustomDomainPortalService(getDatabase())
  }
  return cachedService
}
