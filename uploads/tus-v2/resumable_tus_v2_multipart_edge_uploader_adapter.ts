import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { TusV2EdgeUploaderService } from './resumable_tus_v2_multipart_edge_uploader_service.ts'

let cachedService: TusV2EdgeUploaderService | null = null

export function getTusV2EdgeUploaderService(db?: DatabaseSync): TusV2EdgeUploaderService {
  if (db) return new TusV2EdgeUploaderService(db)
  if (!cachedService) {
    cachedService = new TusV2EdgeUploaderService(getDatabase())
  }
  return cachedService
}
