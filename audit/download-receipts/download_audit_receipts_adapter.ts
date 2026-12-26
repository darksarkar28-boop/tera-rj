import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { DownloadAuditReceiptsService } from './download_audit_receipts_service.ts'

let cachedService: DownloadAuditReceiptsService | null = null

export function getDownloadAuditReceiptsService(db?: DatabaseSync): DownloadAuditReceiptsService {
  if (db) return new DownloadAuditReceiptsService(db)
  if (!cachedService) {
    cachedService = new DownloadAuditReceiptsService(getDatabase())
  }
  return cachedService
}
