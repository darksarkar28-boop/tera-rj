import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { EdgeTransferApiService } from './edge_transfer_api_service.ts'

let cachedService: EdgeTransferApiService | null = null

export function getEdgeTransferApiService(db?: DatabaseSync): EdgeTransferApiService {
  if (db) return new EdgeTransferApiService(db)
  if (!cachedService) {
    cachedService = new EdgeTransferApiService(getDatabase())
  }
  return cachedService
}
