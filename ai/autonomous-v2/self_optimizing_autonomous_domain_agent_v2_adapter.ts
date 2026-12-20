import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { AutonomousDomainAgentService } from './self_optimizing_autonomous_domain_agent_v2_service.ts'

let cachedService: AutonomousDomainAgentService | null = null

export function getAutonomousDomainAgentService(db?: DatabaseSync): AutonomousDomainAgentService {
  if (db) return new AutonomousDomainAgentService(db)
  if (!cachedService) {
    cachedService = new AutonomousDomainAgentService(getDatabase())
  }
  return cachedService
}
