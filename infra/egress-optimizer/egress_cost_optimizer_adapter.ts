import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { EgressCostOptimizerService } from './egress_cost_optimizer_service.ts'

let cachedService: EgressCostOptimizerService | null = null

export function getEgressCostOptimizerService(db?: DatabaseSync): EgressCostOptimizerService {
  if (db) return new EgressCostOptimizerService(db)
  if (!cachedService) {
    cachedService = new EgressCostOptimizerService(getDatabase())
  }
  return cachedService
}
