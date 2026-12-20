import type { DatabaseSync } from 'node:sqlite'
import { getDatabase } from '../../server/utils/db.ts'
import { PayToDownloadGateService } from './pay_to_download_gate_service.ts'

let cachedService: PayToDownloadGateService | null = null

export function getPayToDownloadGateService(db?: DatabaseSync): PayToDownloadGateService {
  if (db) return new PayToDownloadGateService(db)
  if (!cachedService) {
    cachedService = new PayToDownloadGateService(getDatabase())
  }
  return cachedService
}
