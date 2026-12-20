import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { ZeroKnowledgeE2eeVaultService } from './r08_zero_knowledge_e2ee_sensitive_vault_mode_service.ts'

export function createZeroKnowledgeE2eeVaultService(db: DatabaseSync): ZeroKnowledgeE2eeVaultService {
  return new ZeroKnowledgeE2eeVaultService(db)
}

export function getZeroKnowledgeE2eeVaultService(): ZeroKnowledgeE2eeVaultService {
  return new ZeroKnowledgeE2eeVaultService(getDatabase())
}
