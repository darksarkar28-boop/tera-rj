import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { BatchLinkVerificationService } from './batch_link_verification_metadata_ui_service.ts'

let cachedDb: DatabaseSync | null = null
let cachedService: BatchLinkVerificationService | null = null

export function createBatchLinkVerificationService(db: DatabaseSync): BatchLinkVerificationService {
  return new BatchLinkVerificationService(db)
}

export function getBatchLinkVerificationService(): BatchLinkVerificationService {
  const db = getDatabase()
  if (cachedService && cachedDb === db) return cachedService
  cachedDb = db
  cachedService = new BatchLinkVerificationService(db)
  return cachedService
}
