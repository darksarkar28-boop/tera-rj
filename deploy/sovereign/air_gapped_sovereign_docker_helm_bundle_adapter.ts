import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { SovereignHelmBundleService } from './air_gapped_sovereign_docker_helm_bundle_service.ts'

let cachedService: SovereignHelmBundleService | null = null

export function getSovereignHelmBundleService(db?: DatabaseSync): SovereignHelmBundleService {
  if (db) return new SovereignHelmBundleService(db)
  if (!cachedService) {
    cachedService = new SovereignHelmBundleService(getDatabase())
  }
  return cachedService
}
