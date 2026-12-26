import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { ByoBucketService } from './bring_your_own_bucket_service.ts'

let defaultService: ByoBucketService | null = null
let defaultDb: DatabaseSync | null = null

export function getByoBucketService(db?: DatabaseSync): ByoBucketService {
  if (db) return new ByoBucketService(db)
  const currentDb = getDatabase()
  if (defaultService && defaultDb === currentDb) return defaultService
  defaultDb = currentDb
  defaultService = new ByoBucketService(currentDb)
  return defaultService
}
