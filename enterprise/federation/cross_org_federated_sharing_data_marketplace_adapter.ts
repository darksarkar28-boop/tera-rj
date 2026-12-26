import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { CrossOrgFederationService } from './cross_org_federated_sharing_data_marketplace_service.ts'

let cachedService: CrossOrgFederationService | null = null

export function getCrossOrgFederationService(db?: DatabaseSync): CrossOrgFederationService {
  if (db) return new CrossOrgFederationService(db)
  if (!cachedService) {
    cachedService = new CrossOrgFederationService(getDatabase())
  }
  return cachedService
}
