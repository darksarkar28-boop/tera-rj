import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { AdaptiveHlsCmafProxyService } from './adaptive_hls_cmaf_proxy_service.ts'

let cachedService: AdaptiveHlsCmafProxyService | null = null

export function getAdaptiveHlsCmafProxyService(db?: DatabaseSync): AdaptiveHlsCmafProxyService {
  if (db) return new AdaptiveHlsCmafProxyService(db)
  if (!cachedService) {
    cachedService = new AdaptiveHlsCmafProxyService(getDatabase())
  }
  return cachedService
}
