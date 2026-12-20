import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import {
  R24HybridSearchAdapterService,
  type F14ServiceOptions,
} from './r24_hybrid_lexical_vector_search_adapter_service.ts'

let cachedDb: DatabaseSync | null = null
let cachedService: R24HybridSearchAdapterService | null = null

export function createR24HybridSearchAdapterService(
  db: DatabaseSync,
  options?: F14ServiceOptions,
): R24HybridSearchAdapterService {
  return new R24HybridSearchAdapterService(db, options)
}

export function getR24HybridSearchAdapterService(): R24HybridSearchAdapterService {
  const db = getDatabase()
  if (cachedService && cachedDb === db) return cachedService
  cachedDb = db
  cachedService = new R24HybridSearchAdapterService(db)
  return cachedService
}
