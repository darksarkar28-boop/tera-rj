import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { R22RebacIsolationService } from './r22_authzed_rebac_tenant_isolation_service.ts'

let singletonService: R22RebacIsolationService | null = null
let singletonDb: DatabaseSync | null = null

export function createR22RebacIsolationService(db: DatabaseSync): R22RebacIsolationService {
  return new R22RebacIsolationService(db)
}

export function getR22RebacIsolationService(): R22RebacIsolationService {
  const db = getDatabase()
  if (singletonService && singletonDb === db) return singletonService
  singletonService = createR22RebacIsolationService(db)
  singletonDb = db
  return singletonService
}
