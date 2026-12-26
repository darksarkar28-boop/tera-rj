import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { BrandedEmailEdgeService } from './r25_branded_email_edge_inbound_reply_pipe_service.ts'

export function createBrandedEmailEdgeService(db: DatabaseSync): BrandedEmailEdgeService {
  return new BrandedEmailEdgeService(db)
}

export function getBrandedEmailEdgeService(db?: DatabaseSync): BrandedEmailEdgeService {
  return new BrandedEmailEdgeService(db ?? getDatabase())
}
