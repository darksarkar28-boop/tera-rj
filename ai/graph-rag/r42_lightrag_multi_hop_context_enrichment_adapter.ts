import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { LightRagEnrichmentService } from './r42_lightrag_multi_hop_context_enrichment_service.ts'

let cachedService: LightRagEnrichmentService | null = null

export function getLightRagEnrichmentService(db?: DatabaseSync): LightRagEnrichmentService {
  if (db) return new LightRagEnrichmentService(db)
  if (!cachedService) {
    cachedService = new LightRagEnrichmentService(getDatabase())
  }
  return cachedService
}
